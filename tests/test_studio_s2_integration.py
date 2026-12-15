"""Sprint 2 integration & contract tests for IMAGEX Studio."""
from __future__ import annotations

from pathlib import Path
import re
import subprocess

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from src.server.studio.codec_probe import resolve_ffmpeg_binaries
from src.server.studio.job_runner import StudioJobRunner
from src.server.studio.routes import studio_router
from src.server.studio.studio_db import init_studio_db, open_studio_connection

REPO_ROOT = Path(__file__).resolve().parents[1]


def _make_studio_app(tmp_path: Path) -> FastAPI:
    db_path = tmp_path / "studio_s2_test.db"
    init_studio_db(db_path)
    app = FastAPI()
    app.state.studio_db_path = db_path
    app.state.studio_base_dir = tmp_path / "studio_data"
    app.state.studio_job_runner = StudioJobRunner()
    app.include_router(studio_router)
    return app


def _generate_sample_mp4(dst: Path, duration_sec: float = 1.0) -> Path:
    ffmpeg_bin = resolve_ffmpeg_binaries().ffmpeg_path
    if not ffmpeg_bin:
        pytest.skip("ffmpeg binary not available in test environment")
    cmd = [
        str(ffmpeg_bin),
        "-y",
        "-f",
        "lavfi",
        "-i",
        f"testsrc2=size=320x180:rate=24:duration={duration_sec}",
        "-f",
        "lavfi",
        "-i",
        f"sine=frequency=440:sample_rate=48000:duration={duration_sec}",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-shortest",
        str(dst),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if res.returncode != 0:
        pytest.skip(f"ffmpeg sample generation unavailable: {res.stderr[:200]}")
    return dst


def test_all_28_studio_routes_mounted_in_main_server_app() -> None:
    """Verify Sprint 0 (3) + Sprint 1 (16) + Sprint 2 (9) = 28 routes mounted on main app."""
    from src.server.server import app as main_app

    studio_paths = sorted(
        p for p in main_app.openapi()["paths"].keys() if p.startswith("/api/studio")
    )
    expected_s2 = {
        "/api/studio/projects",
        "/api/studio/projects/{project_id}",
        "/api/studio/projects/{project_id}/render",
        "/api/studio/render-jobs/{job_id}",
        "/api/studio/render-jobs/{job_id}/cancel",
        "/api/studio/render-jobs/{job_id}/download",
    }
    assert expected_s2.issubset(set(studio_paths)), f"Missing S2 routes: {expected_s2 - set(studio_paths)}"

    # Count total (method, path) operations across /api/studio/*
    ops = []
    for path, methods in main_app.openapi()["paths"].items():
        if path.startswith("/api/studio"):
            for m in methods:
                if m.lower() in {"get", "post", "put", "patch", "delete"}:
                    ops.append((m.upper(), path))
    assert len(ops) >= 28, f"Expected 28 /api/studio/* route operations, got {len(ops)}: {ops}"


def test_projects_crud_and_optimistic_locking(tmp_path: Path) -> None:
    app = _make_studio_app(tmp_path)
    client = TestClient(app)

    create_payload = {
        "id": "proj_demo_s2",
        "title": "Demo Studio Sprint 2",
        "width": 1920,
        "height": 1080,
        "fpsNum": 30,
        "fpsDen": 1,
        "aspectRatio": "16:9",
        "durationUs": 5_000_000,
        "projectJson": {
            "id": "proj_demo_s2",
            "specRevision": "1.8",
            "name": "Demo Studio Sprint 2",
            "sequences": [],
        },
    }
    r_create = client.post("/api/studio/projects", json=create_payload)
    assert r_create.status_code == 201, r_create.text
    proj = r_create.json()["project"]
    assert proj["id"] == "proj_demo_s2"
    assert proj["revision"] == 1

    # GET single project
    r_get = client.get("/api/studio/projects/proj_demo_s2")
    assert r_get.status_code == 200
    assert r_get.json()["project"]["title"] == "Demo Studio Sprint 2"

    # PUT with matching baseRevision -> revision 2
    r_upd = client.put(
        "/api/studio/projects/proj_demo_s2",
        json={"title": "Updated Title", "baseRevision": 1},
    )
    assert r_upd.status_code == 200
    assert r_upd.json()["project"]["revision"] == 2
    assert r_upd.json()["project"]["title"] == "Updated Title"

    # PUT with stale baseRevision -> 409 REVISION_CONFLICT
    r_conflict = client.put(
        "/api/studio/projects/proj_demo_s2",
        json={"title": "Stale Edit", "baseRevision": 1},
    )
    assert r_conflict.status_code == 409
    assert r_conflict.json()["detail"]["errorCode"] == "REVISION_CONFLICT"

    # List projects
    r_list = client.get("/api/studio/projects")
    assert r_list.status_code == 200
    assert r_list.json()["total"] == 1

    # Soft delete -> 404 on subsequent GET
    r_del = client.delete("/api/studio/projects/proj_demo_s2")
    assert r_del.status_code == 200
    r_missing = client.get("/api/studio/projects/proj_demo_s2")
    assert r_missing.status_code == 404


def test_projects_and_render_reject_invalid_ids_and_filenames(tmp_path: Path) -> None:
    app = _make_studio_app(tmp_path)
    client = TestClient(app)

    r_bad_id = client.post(
        "/api/studio/projects",
        json={"id": "../escape", "title": "Bad ID"},
    )
    assert r_bad_id.status_code == 400

    r_ok = client.post(
        "/api/studio/projects",
        json={"id": "proj_safe_1", "title": "Safe Project"},
    )
    assert r_ok.status_code == 201

    r_bad_file = client.post(
        "/api/studio/projects/proj_safe_1/render",
        json={"preset": {}, "outputFilename": "../../evil.mp4"},
    )
    assert r_bad_file.status_code == 400
    assert r_bad_file.json()["detail"]["errorCode"] == "INVALID_OUTPUT_FILENAME"


def test_end_to_end_render_and_range_206_download(tmp_path: Path) -> None:
    app = _make_studio_app(tmp_path)
    client = TestClient(app)

    sample_mp4 = _generate_sample_mp4(tmp_path / "clip1.mp4", duration_sec=1.0)
    db_path = app.state.studio_db_path

    # Create project with a real video track referencing asset_1
    project_spec = {
        "id": "proj_render_e2e",
        "specRevision": "1.8",
        "name": "E2E Render Test",
        "activeSequenceId": "seq_main",
        "sequences": [
            {
                "id": "seq_main",
                "name": "Main",
                "width": 320,
                "height": 180,
                "fps": 24,
                "tracks": [
                    {
                        "id": "trk_v1",
                        "kind": "video",
                        "clips": [
                            {
                                "id": "clip_1",
                                "clipKind": "media",
                                "assetId": "asset_1",
                                "timelineStartUs": 0,
                                "durationUs": 1_000_000,
                                "sourceInUs": 0,
                                "sourceOutUs": 1_000_000,
                                "speed": 1.0,
                                "volume": 1.0,
                            }
                        ],
                    }
                ],
            }
        ],
    }

    r_create = client.post(
        "/api/studio/projects",
        json={
            "id": "proj_render_e2e",
            "title": "E2E Render Test",
            "width": 320,
            "height": 180,
            "fpsNum": 24,
            "fpsDen": 1,
            "aspectRatio": "16:9",
            "durationUs": 1_000_000,
            "projectJson": project_spec,
        },
    )
    assert r_create.status_code == 201

    # Register asset_1 in studio_assets
    conn = open_studio_connection(db_path)
    try:
        conn.execute(
            """
            INSERT INTO studio_assets (id, project_id, source_kind, source_ref, media_type, original_path, duration_us, width, height, created_at, updated_at)
            VALUES (?, ?, 'local_upload', 'clip1.mp4', 'video', ?, 1000000, 320, 180, '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z')
            """,
            ("asset_1", "proj_render_e2e", str(sample_mp4)),
        )
        conn.commit()
    finally:
        conn.close()

    # Run synchronous render
    r_render = client.post(
        "/api/studio/projects/proj_render_e2e/render",
        json={
            "preset": {"width": 320, "height": 180, "fps": 24, "codec": "h264"},
            "sync": True,
        },
    )
    assert r_render.status_code == 200, r_render.text
    job = r_render.json()["job"]
    assert job["status"] == "completed", job
    assert job["outputSizeBytes"] > 0
    job_id = job["id"]

    # Fetch job status
    r_status = client.get(f"/api/studio/render-jobs/{job_id}")
    assert r_status.status_code == 200
    assert r_status.json()["job"]["status"] == "completed"

    # Full download (200)
    r_full = client.get(f"/api/studio/render-jobs/{job_id}/download")
    assert r_full.status_code == 200
    assert r_full.headers["accept-ranges"] == "bytes"
    assert len(r_full.content) == job["outputSizeBytes"]

    # Range 206 download
    r_range = client.get(
        f"/api/studio/render-jobs/{job_id}/download",
        headers={"Range": "bytes=0-1023"},
    )
    assert r_range.status_code == 206
    assert r_range.headers["content-range"].startswith("bytes 0-1023/")
    assert len(r_range.content) == 1024


def test_studio_i18n_parity_and_no_double_braces() -> None:
    """Verify 100% pt-BR == en-US key parity, zero collisions across fragments, and zero {{var}}."""
    fragments_dir = REPO_ROOT / "frontend-mobile-preview/src/i18n/studio_fragments"
    fragment_files = [
        fragments_dir / "s1_mediabin_codecs.ts",
        fragments_dir / "s2_timeline_workspace.ts",
        fragments_dir / "s2_webgl_audio.ts",
    ]
    entry_re = re.compile(r"^\s*'([^']+)'\s*:\s*(?:'((?:\\'|[^'])*)'|\"((?:\\\"|[^\"])*)\")", re.MULTILINE)
    all_pt_keys: list[str] = []

    for fpath in fragment_files:
        text = fpath.read_text(encoding="utf-8")
        en_marker = re.search(r"export const \w+_EN_US\b", text)
        assert en_marker is not None, f"Missing EN_US export in {fpath.name}"
        pt_part = text[: en_marker.start()]
        en_part = text[en_marker.start() :]
        pt_entries = entry_re.findall(pt_part)
        en_entries = entry_re.findall(en_part)
        pt_keys = [k for k, _, _ in pt_entries]
        en_keys = [k for k, _, _ in en_entries]
        for k, v1, v2 in pt_entries + en_entries:
            val = v1 or v2
            assert "{{" not in val and "}}" not in val, f"Double-brace interpolation in {fpath.name}:{k} -> {val}"
        assert set(pt_keys) == set(en_keys), (
            f"i18n parity mismatch in {fpath.name}: "
            f"only_pt={set(pt_keys) - set(en_keys)} only_en={set(en_keys) - set(pt_keys)}"
        )
        assert len(pt_keys) == len(set(pt_keys)), f"Duplicate keys inside {fpath.name}"
        all_pt_keys.extend(pt_keys)

    # Zero collisions across all fragments
    assert len(all_pt_keys) == len(set(all_pt_keys)), "Cross-fragment i18n key collision detected!"
    assert len(all_pt_keys) == 436, f"Expected 181+152+103=436 keys, got {len(all_pt_keys)}"


def test_render_preset_honors_fps_sequence_id_and_in_out_range(tmp_path: Path) -> None:
    """Regression test: preset.fps, preset.sequenceId, and preset.inOutRange must affect rendered output."""
    app = _make_studio_app(tmp_path)
    client = TestClient(app)

    sample_mp4 = _generate_sample_mp4(tmp_path / "clip_long.mp4", duration_sec=2.0)
    db_path = app.state.studio_db_path

    project_spec = {
        "id": "proj_preset_reg",
        "specRevision": "1.8",
        "name": "Preset Override Test",
        "activeSequenceId": "seq_empty",
        "sequences": [
            {"id": "seq_empty", "name": "Empty", "width": 320, "height": 180, "fps": 30, "tracks": []},
            {
                "id": "seq_target",
                "name": "Target",
                "width": 320,
                "height": 180,
                "fps": 30,
                "tracks": [
                    {
                        "id": "trk_v1",
                        "kind": "video",
                        "clips": [
                            {
                                "id": "clip_1",
                                "clipKind": "media",
                                "assetId": "asset_long",
                                "timelineStartUs": 0,
                                "durationUs": 2_000_000,
                                "sourceInUs": 0,
                                "sourceOutUs": 2_000_000,
                                "speed": 1.0,
                                "volume": 1.0,
                            }
                        ],
                    }
                ],
            },
        ],
    }

    assert (
        client.post(
            "/api/studio/projects",
            json={
                "id": "proj_preset_reg",
                "title": "Preset Override Test",
                "width": 320,
                "height": 180,
                "fpsNum": 30,
                "fpsDen": 1,
                "projectJson": project_spec,
            },
        ).status_code
        == 201
    )

    conn = open_studio_connection(db_path)
    try:
        conn.execute(
            """
            INSERT INTO studio_assets (id, project_id, source_kind, source_ref, media_type, original_path, duration_us, width, height, created_at, updated_at)
            VALUES (?, ?, 'local_upload', 'clip_long.mp4', 'video', ?, 2000000, 320, 180, '2026-12-15T00:00:00Z', '2026-12-15T00:00:00Z')
            """,
            ("asset_long", "proj_preset_reg", str(sample_mp4)),
        )
        conn.commit()
    finally:
        conn.close()

    r_render = client.post(
        "/api/studio/projects/proj_preset_reg/render",
        json={
            "preset": {
                "sequenceId": "seq_target",
                "width": 320,
                "height": 180,
                "fps": 24,
                "codec": "h264",
                "inOutRange": {"enabled": True, "inUs": 500_000, "outUs": 1_500_000},
            },
            "sync": True,
        },
    )
    assert r_render.status_code == 200, r_render.text
    job = r_render.json()["job"]
    assert job["status"] == "completed", job
    assert job["outputSizeBytes"] > 0

    # Verify rendered duration via ffprobe (~1.0s instead of 2.0s)
    ffprobe_bin = resolve_ffmpeg_binaries().ffprobe_path
    if ffprobe_bin:
        probe = subprocess.run(
            [
                str(ffprobe_bin),
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
                str(job["outputPath"]),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        assert probe.returncode == 0
        dur = float(probe.stdout.strip())
        assert 0.7 <= dur <= 1.3, f"Expected ~1.0s trimmed In/Out duration, got {dur}s"


def test_download_render_job_rejects_path_outside_exports(tmp_path: Path) -> None:
    """Defensive regression test: download must reject any outputPath escaping exports dir."""
    app = _make_studio_app(tmp_path)
    client = TestClient(app)

    assert (
        client.post(
            "/api/studio/projects",
            json={"id": "proj_dl_guard", "title": "DL Guard"},
        ).status_code
        == 201
    )

    outside_file = tmp_path / "secret.mp4"
    outside_file.write_bytes(b"secret")

    conn = open_studio_connection(app.state.studio_db_path)
    try:
        conn.execute(
            """
            INSERT INTO studio_render_jobs (
                id, project_id, status, preset_json, project_revision, progress,
                output_path, output_size_bytes, created_at
            )
            VALUES (?, ?, 'completed', '{}', 1, 1.0, ?, 6, '2026-12-15T00:00:00Z')
            """,
            ("rjob_escape_1", "proj_dl_guard", str(outside_file)),
        )
        conn.commit()
    finally:
        conn.close()

    resp = client.get("/api/studio/render-jobs/rjob_escape_1/download")
    assert resp.status_code == 403
    assert resp.json()["detail"]["errorCode"] == "INVALID_OUTPUT_PATH"
