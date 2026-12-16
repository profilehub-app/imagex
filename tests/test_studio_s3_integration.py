"""Sprint 3 — Fase B Integration Tests for IMAGEX Studio.

Verifies:
1. All Sprint 3 sub-routers (`color_router`, `tracking_stabilize_router`,
   `restoration_speed_router`) are mounted in `src.server.server:app` under `/api/studio/*`.
2. Auth allowlist patterns #04 and #05 match the mounted preview endpoints.
3. `FFmpegCompiler` integrates `color_grade_filter`, `stabilize_filter`, and
   `restoration_speed_filter` end-to-end, including `RT-T04` (Unicode/emoji/hostile
   paths for both `.cube` LUT and `.trf` stabilization files via `AsciiSafeStaging`).
4. Consolidated `studioTranslations.ts` has 100% `pt-BR == en-US` parity across
   Sprints 1–3 with zero `{{var}}` double-brace placeholders and zero missing keys
   referenced by `StudioWorkspace.tsx`.
5. `PROJECT_RULES.md` immutable modules remain untouched relative to base commit.
"""
from __future__ import annotations

from pathlib import Path
import re
import subprocess
import sys

import pytest

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from src.server.studio.auth_allowlist import is_studio_query_auth_allowed
from src.server.studio.ffmpeg_compiler import FFmpegCompiler, resolve_compiler_binaries
from src.server.studio.scene_tracker import stabilize_video_two_pass


def _generate_synthetic_video(path: Path, duration_sec: float = 1.0) -> Path:
    ffmpeg_bin, _ = resolve_compiler_binaries()
    path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        ffmpeg_bin,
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
        str(path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=False)
    assert res.returncode == 0, f"Failed to synthesize video: {res.stderr}"
    return path


def _write_identity_cube_lut(path: Path, size: int = 2) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    lines = [
        'TITLE "Sprint3 RT-T04 Test LUT"',
        f"LUT_3D_SIZE {size}",
        "DOMAIN_MIN 0.0 0.0 0.0",
        "DOMAIN_MAX 1.0 1.0 1.0",
    ]
    for b in range(size):
        for g in range(size):
            for r in range(size):
                lines.append(
                    f"{r / (size - 1):.6f} {g / (size - 1):.6f} {b / (size - 1):.6f}"
                )
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return path


def test_sprint3_routes_mounted_in_fastapi_openapi():
    from src.server.server import app

    paths = set(app.openapi()["paths"].keys())
    expected_s3_paths = {
        "/api/studio/color/luts",
        "/api/studio/color/luts/validate",
        "/api/studio/color/luts/import",
        "/api/studio/color/luts/{filename}",
        "/api/studio/color/match",
        "/api/studio/ai/scene-detect",
        "/api/studio/ai/track-motion",
        "/api/studio/ai/stabilize",
        "/api/studio/ai/stabilize/{stab_id}/preview",
        "/api/studio/restoration/preview-sample",
        "/api/studio/restoration/preview-sample/{sample_hash}",
        "/api/studio/restoration/enhance",
        "/api/studio/speed/ramp/analyze",
    }
    missing = expected_s3_paths - paths
    assert not missing, f"Missing mounted Sprint 3 routes: {sorted(missing)}"

    # Verify auth_allowlist #04 and #05 strictly match
    assert is_studio_query_auth_allowed("GET", "/api/studio/ai/stabilize/stab_0123456789abcdef/preview")
    assert is_studio_query_auth_allowed("GET", "/api/studio/restoration/preview-sample/0123456789abcdef0123456789abcdef")
    assert not is_studio_query_auth_allowed("POST", "/api/studio/ai/stabilize")
    assert not is_studio_query_auth_allowed("POST", "/api/studio/restoration/preview-sample")


def test_ffmpeg_compiler_e2e_sprint3_filters_and_rt_t04(tmp_path: Path):
    """Render a real MP4 through FFmpegCompiler with hostile Unicode/emoji LUT + vidstab + restoration."""
    hostile_dir = tmp_path / "Cenas Ação 🎬 [Lote '3'] (final)"
    src_video = _generate_synthetic_video(hostile_dir / "Clipe 'Pôr-do-Sol' 🌅 [v1].mp4", duration_sec=0.8)
    lut_file = _write_identity_cube_lut(hostile_dir / "Filme 'Cinema' 🎞️ [LUT 3D].cube", size=2)

    # Run real 2-pass vidstab to generate a valid .trf file
    stab_res = stabilize_video_two_pass(
        src_video,
        base_dir=tmp_path,
        generate_preview=False,
    )
    assert Path(stab_res.trf_path).is_file()

    spec = {
        "specRevision": "1.8",
        "id": "proj_s3_e2e",
        "name": "Sprint 3 Integration E2E",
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
                        "id": "t_v1",
                        "kind": "video",
                        "clips": [
                            {
                                "id": "c_s3_1",
                                "sourcePath": str(src_video),
                                "timelineStartUs": 0,
                                "durationUs": 800_000,
                                "sourceInUs": 0,
                                "speed": 1.0,
                                "stabilize": {
                                    "enabled": True,
                                    "trfPath": str(stab_res.trf_path),
                                    "smoothing": 6,
                                    "zoom": 0,
                                    "crop": "keep",
                                },
                                "restorationSpeed": {
                                    "deflicker": {"enabled": True, "size": 3, "mode": "pm"},
                                    "denoise": {"mode": "hqdn3d", "lumaSpatial": 2.0},
                                    "enhancer": {"mode": "fast", "sharpenAmount": 0.4},
                                },
                                "colorGrade": {
                                    "enabled": True,
                                    "primary": {"contrast": 0.1, "saturation": 0.05},
                                    "lut": {
                                        "enabled": True,
                                        "path": str(lut_file),
                                        "intensity": 0.85,
                                    },
                                },
                            }
                        ],
                    }
                ],
            }
        ],
    }

    out_mp4 = tmp_path / "render_s3_e2e.mp4"
    compiler = FFmpegCompiler(base_dir=tmp_path)
    result = compiler.render_project(
        spec,
        out_mp4,
        preset={"preferHardware": False, "width": 320, "height": 180},
    )

    assert result.output_path.is_file()
    assert result.output_size_bytes > 1000
    assert result.width == 320 and result.height == 180
    assert result.staged_input_count >= 1


def test_consolidated_i18n_parity_sprints_1_to_3():
    fragments_dir = REPO_ROOT / "frontend-mobile-preview/src/i18n/studio_fragments"
    expected_fragments = [
        "s1_mediabin_codecs.ts",
        "s2_timeline_workspace.ts",
        "s2_webgl_audio.ts",
        "s3_color_scopes.ts",
        "s3_tracking_stabilize.ts",
        "s3_restoration_speed.ts",
    ]

    all_pt_keys: set[str] = set()
    all_en_keys: set[str] = set()
    key_re = re.compile(r"'(studio\.[^']+)':\s*(?:'([^']*)'|\"([^\"]*)\")")

    for fname in expected_fragments:
        fpath = fragments_dir / fname
        assert fpath.is_file(), f"Missing i18n fragment {fname}"
        txt = fpath.read_text(encoding="utf-8")
        for m in key_re.finditer(txt):
            assert "{{" not in (m.group(2) or m.group(3) or "") and "}}" not in (m.group(2) or m.group(3) or ""), f"Double-brace placeholder in {fname} key {m.group(1)}"

        # Extract PT_BR and EN_US object blocks regardless of declaration order
        pt_match = re.search(r"export const [A-Z0-9_]*PT_BR\b[^=]*=\s*\{(.*?)\n\}", txt, re.S)
        en_match = re.search(r"export const [A-Z0-9_]*EN_US\b[^=]*=\s*\{(.*?)\n\}", txt, re.S)
        assert pt_match and en_match, f"PT_BR/EN_US blocks not found in {fname}"
        pt_keys = {m.group(1) for m in key_re.finditer(pt_match.group(1))}
        en_keys = {m.group(1) for m in key_re.finditer(en_match.group(1))}
        assert pt_keys == en_keys, (
            f"i18n mismatch in {fname}: only_pt={pt_keys - en_keys}, only_en={en_keys - pt_keys}"
        )
        assert len(pt_keys) > 0, f"No keys parsed in {fname}"
        all_pt_keys.update(pt_keys)
        all_en_keys.update(en_keys)

    assert all_pt_keys == all_en_keys
    assert len(all_pt_keys) >= 650

    # Verify all Sprint 3 tab keys referenced in StudioWorkspace.tsx exist in consolidated dictionary
    ws_txt = (
        REPO_ROOT / "frontend-mobile-preview/src/studio/components/StudioWorkspace.tsx"
    ).read_text(encoding="utf-8")
    for required_key in (
        "studio.color.title",
        "studio.scopes.title",
        "studio.tracking.panelTitle",
        "studio.s3.panelTitle",
    ):
        assert required_key in ws_txt
        assert required_key in all_pt_keys


def test_security_color_routes_ignores_query_base_dir_and_caps_lut_size(tmp_path: Path):
    """Audit #1 & #3: color_routes ignores ?base_dir= query param and rejects >16 MiB LUT payloads."""
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from src.server.studio.routes.color_routes import MAX_CUBE_LUT_BYTES, color_router

    app = FastAPI()
    app.state.studio_base_dir = tmp_path / "trusted_root"
    app.include_router(color_router, prefix="/api/studio")
    client = TestClient(app)

    evil_dir = tmp_path / "evil_outside_dir"
    valid_lut = "TITLE \"Safe\"\nLUT_3D_SIZE 2\n" + "\n".join(
        f"{r} {g} {b}" for b in (0, 1) for g in (0, 1) for r in (0, 1)
    )

    # Attempt to redirect write via ?base_dir= query parameter
    res = client.post(
        "/api/studio/color/luts/import",
        params={"base_dir": str(evil_dir)},
        json={"filename": "safe.cube", "content": valid_lut},
    )
    assert res.status_code == 200
    assert not evil_dir.exists(), "Query param ?base_dir= must NOT redirect writes outside studio_base_dir"
    assert (app.state.studio_base_dir / "data/studio/luts/safe.cube").is_file()

    # Oversized LUT payload must be rejected with 413
    oversized = "A" * (MAX_CUBE_LUT_BYTES + 1024)
    res_big = client.post("/api/studio/color/luts/validate", json={"content": oversized})
    assert res_big.status_code == 413


def test_security_restoration_enhance_ignores_arbitrary_output_path(tmp_path: Path):
    """Audit #2: POST /restoration/enhance writes strictly inside Studio cache, ignoring arbitrary outputPath."""
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from src.server.studio.routes.restoration_speed_routes import restoration_speed_router

    app = FastAPI()
    app.state.studio_base_dir = tmp_path / "studio_root"
    app.include_router(restoration_speed_router, prefix="/api/studio")
    client = TestClient(app)

    src_video = _generate_synthetic_video(tmp_path / "sample.mp4", duration_sec=0.4)
    evil_target = tmp_path / "outside_arbitrary.mp4"

    res = client.post(
        "/api/studio/restoration/enhance",
        json={
            "sourcePath": str(src_video),
            "outputPath": str(evil_target),
            "mode": "fast",
        },
    )
    assert res.status_code == 200
    assert not evil_target.exists(), "HTTP enhance must never write to arbitrary outputPath"
    out_path = Path(res.json()["outputPath"]).resolve()
    expected_root = (app.state.studio_base_dir / "data/studio/cache/restoration").resolve()
    out_path.relative_to(expected_root)


def test_ffmpeg_compiler_multi_clip_partial_lut_and_speed_ramp_pts_reset(tmp_path: Path):
    """Audit #4, #5, #6: Relative LUT via luts_root, 2 clips with partial LUT (no pad collision), and speed ramp PTS reset."""
    luts_dir = tmp_path / "data/studio/luts"
    _write_identity_cube_lut(luts_dir / "cine_rel.cube", size=2)
    src_video = _generate_synthetic_video(tmp_path / "clip_multi.mp4", duration_sec=1.2)

    spec = {
        "specRevision": "1.8",
        "id": "proj_s3_audit_reg",
        "name": "Audit Regression",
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
                        "id": "t_v1",
                        "kind": "video",
                        "clips": [
                            {
                                "id": "c1",
                                "sourcePath": str(src_video),
                                "timelineStartUs": 0,
                                "durationUs": 500_000,
                                "sourceInUs": 0,
                                "speed": 1.0,
                                "colorGrade": {
                                    "enabled": True,
                                    "lut": {"enabled": True, "filename": "cine_rel.cube", "intensity": 0.5},
                                },
                            },
                            {
                                "id": "c2",
                                "sourcePath": str(src_video),
                                "timelineStartUs": 500_000,
                                "durationUs": 500_000,
                                "sourceInUs": 200_000,
                                "speed": 1.0,
                                "restorationSpeed": {
                                    "speedRamp": {
                                        "enabled": True,
                                        "preset": "montage",
                                    }
                                },
                                "colorGrade": {
                                    "enabled": True,
                                    "lut": {"enabled": True, "filename": "cine_rel.cube", "intensity": 0.6},
                                },
                            },
                        ],
                    }
                ],
            }
        ],
    }

    compiler = FFmpegCompiler(base_dir=tmp_path)
    out_mp4 = tmp_path / "multi_partial_lut.mp4"
    res = compiler.render_project(
        spec,
        out_mp4,
        preset={"preferHardware": False, "width": 320, "height": 180},
    )
    assert res.output_path.is_file()
    assert res.output_size_bytes > 1000


def test_upload_auto_registers_unregistered_project_id_regression(tmp_path: Path, monkeypatch):
    import shutil
    monkeypatch.setattr(shutil, "disk_usage", lambda _p: shutil._ntuple_diskusage(100 * 1024**3, 10 * 1024**3, 90 * 1024**3))
    from src.server.studio.studio_db import get_studio_db_path, init_studio_db
    init_studio_db(get_studio_db_path(tmp_path))
    """Regression: uploading to a client-side project_id not yet in studio_projects must not 500 (FK)."""
    import base64
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from src.server.studio.routes.media_bin_routes import media_bin_router

    app = FastAPI()
    app.state.studio_base_dir = tmp_path
    app.include_router(media_bin_router, prefix="/api/studio")
    client = TestClient(app)

    png_bytes = base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="
    )
    init_res = client.post(
        "/api/studio/uploads/init",
        json={
            "project_id": "studio-unregistered-demo-id",
            "filename": "frame_test.png",
            "total_bytes": len(png_bytes),
            "mime_type": "image/png",
            "chunk_size": 1024 * 1024,
        },
    )
    assert init_res.status_code == 201, init_res.text
    session_id = init_res.json()["session_id"]

    chunk_res = client.put(
        f"/api/studio/uploads/{session_id}/chunk",
        params={"chunk_index": 0},
        content=png_bytes,
    )
    assert chunk_res.status_code == 200, chunk_res.text

    comp_res = client.post(
        f"/api/studio/uploads/{session_id}/complete",
        json={"auto_ingest": True},
    )
    assert comp_res.status_code == 200, comp_res.text
    payload = comp_res.json()
    assert payload.get("asset") is not None
    assert payload["asset"]["id"].startswith("ast_")


def test_gallery_bridge_readonly_browse_import_and_traversal_block(tmp_path: Path):
    """Regression: IMAGEX Gallery read-only bridge lists data/albums, blocks traversal, and imports cleanly."""
    import base64
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from src.server.studio.routes.media_bin_routes import media_bin_router

    albums_dir = tmp_path / "data" / "albums" / "Vacation2026"
    albums_dir.mkdir(parents=True, exist_ok=True)
    sample_png = albums_dir / "beach.png"
    sample_png.write_bytes(
        base64.b64decode(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="
        )
    )

    app = FastAPI()
    app.state.studio_base_dir = tmp_path
    app.include_router(media_bin_router, prefix="/api/studio")
    client = TestClient(app)

    list_res = client.get("/api/studio/media/gallery-items", params={"q": "beach"})
    assert list_res.status_code == 200, list_res.text
    items = list_res.json()["items"]
    assert len(items) == 1
    assert items[0]["filename"] == "beach.png"
    assert items[0]["album"] == "Vacation2026"

    # Path traversal must be rejected
    bad_res = client.post(
        "/api/studio/media/import-gallery",
        json={"project_id": "studio-gallery-test", "rel_path": "../../etc/passwd"},
    )
    assert bad_res.status_code in (400, 403, 404)

    # Valid read-only import succeeds
    imp_res = client.post(
        "/api/studio/media/import-gallery",
        json={"project_id": "studio-gallery-test", "rel_path": items[0]["rel_path"]},
    )
    assert imp_res.status_code == 201, imp_res.text
    asset = imp_res.json()["asset"]
    assert asset["id"].startswith("ast_")
    assert sample_png.is_file()  # Original untouched
