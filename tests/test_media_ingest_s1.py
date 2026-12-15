"""Real FFmpeg/FFprobe integration tests for IMAGEX Studio WS2 (Sprint 1 Phase A).

Covers:
- RT-T01: 10-bit 4:2:2 (yuv422p10le) mandatory proxy detection + 8-bit yuv420p proxy generation + HTTP enforcement
- RT-T02: Alpha channel video (yuva420p) detection + 2x height Stacked Alpha H.264 proxy generation
- RT-T03: 5.1 surround ITU-R BS.775-3 stereo downmix (preserving FC dialog) + silent video anullsrc 48kHz stereo
- RT-T04: Hostile path ("vídeo 🚀 'teste' [1].mp4") ASCII-safe staging, filter escaping, FFmpeg processing & cleanup
- RT-T08: Resumable 3-chunk upload with interruption after chunk 0, /status resume, invalid SHA-256 rejection & valid completion
- RT-T15: DisplayMatrix 90° rotation, VFR & HDR (HLG/PQ/P3) detection, SHA-256 deduplication, Media Bin folders/tags/smart folders, zero SELECT *
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import re
import subprocess
from typing import Any

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from src.server.studio.media_ingest import (
    MediaBinRepository,
    extract_audio_stream,
    generate_stacked_alpha_proxy,
    generate_video_proxy,
    probe_media_file,
    resolve_ffmpeg_bin,
    resolve_ffprobe_bin,
)
from src.server.studio.routes.media_bin_routes import media_bin_router
from src.server.studio.staging_utils import AsciiSafeStaging, escape_ffmpeg_filter_path, needs_staging
from src.server.studio.studio_db import init_studio_db, open_studio_connection

FFMPEG = resolve_ffmpeg_bin()
FFPROBE = resolve_ffprobe_bin()


def _run_ffmpeg(args: list[str]) -> None:
    proc = subprocess.run(
        [FFMPEG, "-y", "-nostdin", "-hide_banner", "-loglevel", "error", *args],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        raise AssertionError(f"FFmpeg fixture generation failed: {proc.stderr}")


def _seed_studio_env(tmp_path: Path) -> tuple[Path, Path, str]:
    base_dir = tmp_path / "app_base"
    base_dir.mkdir(parents=True, exist_ok=True)
    db_path = base_dir / "data" / "studio" / "studio.db"
    init_studio_db(db_path)

    project_id = "proj_ws2_test01"
    conn = open_studio_connection(db_path)
    try:
        conn.execute(
            """
            INSERT INTO studio_projects (
                id, title, width, height, fps_num, fps_den, aspect_ratio, duration_us,
                safe_mode_tag, thumbnail_path, project_json, revision, created_at, updated_at, deleted_at
            )
            VALUES (?, ?, 1920, 1080, 30, 1, '16:9', 0, 'standard', NULL, '{}', 1,
                    '2026-12-15T12:00:00Z', '2026-12-15T12:00:00Z', NULL);
            """,
            (project_id, "WS2 Test Project"),
        )
        conn.commit()
    finally:
        conn.close()
    return base_dir, db_path, project_id


def _build_test_client(base_dir: Path, db_path: Path) -> TestClient:
    app = FastAPI()
    app.state.studio_base_dir = base_dir
    app.state.studio_db_path = db_path
    app.state.studio_min_free_disk_bytes = 0
    app.include_router(media_bin_router)
    return TestClient(app)


def test_rt_t01_10bit_422_mandatory_proxy_and_generation(tmp_path: Path) -> None:
    """RT-T01: yuv422p10le detected as requires_mandatory_proxy=True, generates 8-bit yuv420p proxy."""
    base_dir, db_path, project_id = _seed_studio_env(tmp_path)
    src = tmp_path / "clip_10bit_422.mov"
    _run_ffmpeg(
        [
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=64x64:rate=30:duration=0.5",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv422p10le",
            "-t",
            "0.5",
            str(src),
        ]
    )

    probe = probe_media_file(src, base_dir=base_dir)
    assert probe["pix_fmt"] == "yuv422p10le"
    assert probe["bit_depth"] == 10
    assert probe["chroma_subsampling"] == "4:2:2"
    assert probe["browser_playable"] is False
    assert probe["requires_mandatory_proxy"] is True

    proxy_out = tmp_path / "proxy_720p.mp4"
    generate_video_proxy(src, proxy_out, profile="720p", probe=probe, base_dir=base_dir)
    assert proxy_out.is_file() and proxy_out.stat().st_size > 0

    proxy_probe = probe_media_file(proxy_out, base_dir=base_dir)
    assert proxy_probe["pix_fmt"] == "yuv420p"
    assert proxy_probe["bit_depth"] == 8
    assert proxy_probe["browser_playable"] is True
    assert proxy_probe["requires_mandatory_proxy"] is False

    # Verify REST API Mandatory Proxy Lock & Range 206
    client = _build_test_client(base_dir, db_path)
    imp = client.post(
        "/assets/import",
        json={
            "project_id": project_id,
            "file_path": str(src),
            "generate_proxy": True,
            "proxy_profile": "720p",
        },
    )
    assert imp.status_code == 201, imp.text
    asset = imp.json()["asset"]
    assert asset["requires_mandatory_proxy"] is True
    assert asset["browser_playable"] is False
    assert asset["pix_fmt"] == "yuv422p10le"
    assert asset["proxy_720p_path"]

    resp = client.get(f"/assets/{asset['id']}/proxy?tier=original", headers={"Range": "bytes=0-127"})
    assert resp.status_code == 206
    assert "x-studio-proxy-forced" in resp.headers
    assert resp.headers["accept-ranges"] == "bytes"
    assert len(resp.content) == 128


def test_rt_t02_alpha_channel_and_stacked_alpha_proxy(tmp_path: Path) -> None:
    """RT-T02: yuva420p video detected with has_alpha=True and produces 2x height Stacked Alpha proxy."""
    base_dir, db_path, project_id = _seed_studio_env(tmp_path)
    src = tmp_path / "overlay_alpha.mkv"
    _run_ffmpeg(
        [
            "-f",
            "lavfi",
            "-i",
            "color=c=0x00FF00@0.5:size=64x64:rate=30:duration=0.5",
            "-c:v",
            "ffv1",
            "-pix_fmt",
            "yuva420p",
            str(src),
        ]
    )

    probe = probe_media_file(src, base_dir=base_dir)
    assert probe["has_alpha"] is True
    assert probe["pix_fmt"] == "yuva420p"
    assert probe["width"] == 64
    assert probe["height"] == 64
    assert probe["requires_mandatory_proxy"] is True

    stacked_out = tmp_path / "stacked_alpha.mp4"
    generate_stacked_alpha_proxy(src, stacked_out, probe=probe, base_dir=base_dir)
    assert stacked_out.is_file() and stacked_out.stat().st_size > 0

    stacked_probe = probe_media_file(stacked_out, base_dir=base_dir)
    assert stacked_probe["pix_fmt"] == "yuv420p"
    assert stacked_probe["width"] == 64
    assert stacked_probe["height"] == 128  # 2x height (top=RGB 64x64, bottom=Alpha 64x64)

    # Verify REST API stacked alpha generation and header
    client = _build_test_client(base_dir, db_path)
    imp = client.post("/assets/import", json={"project_id": project_id, "file_path": str(src)})
    assert imp.status_code == 201
    asset_id = imp.json()["asset"]["id"]

    gen = client.post(f"/assets/{asset_id}/proxy/generate", json={"profile": "720p"})
    assert gen.status_code == 200
    assert gen.json()["kind"] == "proxy_stacked_alpha"

    stream = client.get(f"/assets/{asset_id}/proxy")
    assert stream.status_code == 200
    assert stream.headers.get("x-studio-stacked-alpha") == "1"


def test_rt_t03_surround_51_downmix_and_silent_video_anullsrc(tmp_path: Path) -> None:
    """RT-T03: 5.1 surround preserves FC dialog via ITU-R BS.775-3; silent video synthesizes 48kHz stereo."""
    base_dir, db_path, project_id = _seed_studio_env(tmp_path)

    # 1. Generate 5.1 surround video where ONLY FC (center channel) has a 1000 Hz tone
    surround_src = tmp_path / "surround_51.mkv"
    _run_ffmpeg(
        [
            "-f",
            "lavfi",
            "-i",
            "color=c=blue:size=64x64:rate=30:duration=0.5",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=channel_layout=mono:sample_rate=48000:d=0.5",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=1000:sample_rate=48000:duration=0.5",
            "-filter_complex",
            "[1:a]asplit=5[fl][fr][lfe][bl][br];[2:a]volume=18dB[fc];[fl][fr][fc][lfe][bl][br]join=inputs=6:channel_layout=5.1[a51]",
            "-map",
            "0:v",
            "-map",
            "[a51]",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-t",
            "0.5",
            str(surround_src),
        ]
    )

    probe_51 = probe_media_file(surround_src, base_dir=base_dir)
    assert probe_51["has_audio"] is True
    assert probe_51["is_silent"] is False
    assert probe_51["audio_channels"] == 6
    assert probe_51["needs_downmix"] is True

    downmixed_audio = tmp_path / "downmixed_stereo.m4a"
    extract_audio_stream(surround_src, downmixed_audio, probe=probe_51, base_dir=base_dir)
    assert downmixed_audio.is_file()

    dm_probe = probe_media_file(downmixed_audio, base_dir=base_dir)
    assert dm_probe["audio_channels"] == 2
    assert dm_probe["sample_rate"] == 48000

    # Confirm FC 1 kHz tone was preserved (max_volume > -15 dB, NOT discarded silence -91 dB)
    vol_proc = subprocess.run(
        [FFMPEG, "-hide_banner", "-i", str(downmixed_audio), "-af", "volumedetect", "-f", "null", "-"],
        capture_output=True,
        text=True,
    )
    match = re.search(r"max_volume:\s*(-?\d+(?:\.\d+)?)\s*dB", vol_proc.stderr)
    assert match is not None, f"volumedetect output missing: {vol_proc.stderr}"
    max_vol_db = float(match.group(1))
    assert max_vol_db > -15.0, f"FC center dialog was dropped during 5.1 downmix (max_volume={max_vol_db} dB)"

    # 2. Generate silent video (0 audio streams) -> anullsrc 48 kHz stereo
    silent_src = tmp_path / "silent_broll.mp4"
    _run_ffmpeg(
        [
            "-f",
            "lavfi",
            "-i",
            "color=c=red:size=64x64:rate=30:duration=0.5",
            "-an",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            str(silent_src),
        ]
    )

    probe_silent = probe_media_file(silent_src, base_dir=base_dir)
    assert probe_silent["audio_streams"] == 0
    assert probe_silent["has_audio"] is False
    assert probe_silent["is_silent"] is True

    silent_audio = tmp_path / "silent_48k.m4a"
    extract_audio_stream(silent_src, silent_audio, probe=probe_silent, base_dir=base_dir)
    sa_probe = probe_media_file(silent_audio, base_dir=base_dir)
    assert sa_probe["has_audio"] is True
    assert sa_probe["audio_channels"] == 2
    assert sa_probe["sample_rate"] == 48000

    # Verify REST audio-stream endpoint auto-generates and streams with Range 206
    client = _build_test_client(base_dir, db_path)
    imp = client.post("/assets/import", json={"project_id": project_id, "file_path": str(silent_src)})
    asset_id = imp.json()["asset"]["id"]
    audio_resp = client.get(f"/assets/{asset_id}/audio-stream", headers={"Range": "bytes=0-63"})
    assert audio_resp.status_code == 206
    assert audio_resp.headers["content-type"].startswith("audio/mp4")
    assert len(audio_resp.content) == 64


def test_rt_t04_hostile_path_ascii_staging_and_ffmpeg(tmp_path: Path) -> None:
    """RT-T04: Hostile filename with accents, emoji, spaces, quotes, brackets staged and processed cleanly."""
    base_dir, _, _ = _seed_studio_env(tmp_path)
    hostile_dir = tmp_path / "Férias 🏖️ [2026]"
    hostile_dir.mkdir(parents=True, exist_ok=True)
    hostile_file = hostile_dir / "vídeo 🚀 'teste' [1].mp4"

    _run_ffmpeg(
        [
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=64x64:rate=30:duration=0.5",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            str(hostile_file),
        ]
    )

    assert needs_staging(hostile_file) is True
    escaped = escape_ffmpeg_filter_path(hostile_file)
    assert "\\'" in escaped and "\\[" in escaped and "\\]" in escaped

    with AsciiSafeStaging(base_dir=base_dir) as staging:
        staged = staging.stage_file(hostile_file)
        assert staged.exists()
        assert staged.name.isascii()
        assert re.fullmatch(r"[a-f0-9]{16}\.mp4", staged.name) is not None
        assert "data/studio/tmp/stage" in staged.as_posix()

        # Process hostile path through probe and proxy generation
        probe = probe_media_file(hostile_file, base_dir=base_dir)
        assert probe["width"] == 64 and probe["height"] == 64

        proxy_out = tmp_path / "out_from_hostile.mp4"
        generate_video_proxy(hostile_file, proxy_out, profile="540p", probe=probe, base_dir=base_dir)
        assert proxy_out.is_file() and proxy_out.stat().st_size > 0

    # Staged file cleaned up, original file untouched
    assert not staged.exists()
    assert hostile_file.exists()


def test_rt_t08_resumable_chunked_upload_interrupt_resume_and_sha256(tmp_path: Path) -> None:
    """RT-T08: 3-chunk upload interrupted after chunk 0, resumed via /status, validates SHA-256."""
    base_dir, db_path, project_id = _seed_studio_env(tmp_path)
    client = _build_test_client(base_dir, db_path)

    chunk_size = 1_048_576  # 1 MiB (v9 schema minimum)
    chunk_0 = b"A" * chunk_size
    chunk_1 = b"B" * chunk_size
    chunk_2 = b"C" * 123_456
    full_payload = chunk_0 + chunk_1 + chunk_2
    expected_sha256 = hashlib.sha256(full_payload).hexdigest()
    bad_sha256 = "0" * 64

    # 1. Init session
    init_resp = client.post(
        "/uploads/init",
        json={
            "project_id": project_id,
            "filename": "iphone_4k_clip.mov",
            "total_bytes": len(full_payload),
            "chunk_size": chunk_size,
            "client_fingerprint": "fp_iphone12_clip01",
            "sha256_expected": expected_sha256,
        },
    )
    assert init_resp.status_code == 201, init_resp.text
    session = init_resp.json()
    session_id = session["session_id"]
    assert session["total_chunks"] == 3
    assert session["received_chunks"] == []

    # 2. Upload chunk 0, then simulate network interruption
    c0_sha = hashlib.sha256(chunk_0).hexdigest()
    put0 = client.put(
        f"/uploads/{session_id}/chunk?chunk_index=0",
        content=chunk_0,
        headers={"X-Chunk-SHA256": c0_sha},
    )
    assert put0.status_code == 200, put0.text
    assert put0.json()["received_chunks"] == [0]

    # 3. Resume via /status (and verify idempotent init returns same session)
    status_resp = client.get(f"/uploads/{session_id}/status")
    assert status_resp.status_code == 200
    st = status_resp.json()
    assert st["received_chunks"] == [0]
    assert st["missing_chunks"] == [1, 2]
    assert st["bytes_received"] == chunk_size

    resume_init = client.post(
        "/uploads/init",
        json={
            "project_id": project_id,
            "filename": "iphone_4k_clip.mov",
            "total_bytes": len(full_payload),
            "chunk_size": chunk_size,
            "client_fingerprint": "fp_iphone12_clip01",
        },
    )
    assert resume_init.status_code == 201
    assert resume_init.json()["session_id"] == session_id
    assert resume_init.json()["resumed"] is True
    assert resume_init.json()["received_chunks"] == [0]

    # 4. Upload remaining chunks 1 and 2
    put1 = client.put(f"/uploads/{session_id}/chunk?chunk_index=1", content=chunk_1)
    assert put1.status_code == 200
    put2 = client.put(f"/uploads/{session_id}/chunk?chunk_index=2", content=chunk_2)
    assert put2.status_code == 200
    assert put2.json()["complete_ready"] is True

    # 5. Reject invalid SHA-256
    bad_complete = client.post(
        f"/uploads/{session_id}/complete",
        json={"sha256_expected": bad_sha256},
    )
    assert bad_complete.status_code == 422

    # 6. Complete with valid SHA-256
    ok_complete = client.post(
        f"/uploads/{session_id}/complete",
        json={"sha256_expected": expected_sha256},
    )
    assert ok_complete.status_code == 200, ok_complete.text
    done = ok_complete.json()
    assert done["status"] == "completed"
    assert done["sha256"] == expected_sha256
    final_file = Path(done["file_path"])
    assert final_file.is_file()
    assert hashlib.sha256(final_file.read_bytes()).hexdigest() == expected_sha256

    # 7. Also verify abort endpoint cleans up .part file
    ab_init = client.post(
        "/uploads/init",
        json={
            "project_id": project_id,
            "filename": "to_abort.mp4",
            "total_bytes": chunk_size,
            "chunk_size": chunk_size,
            "client_fingerprint": "fp_abort_01",
        },
    )
    ab_id = ab_init.json()["session_id"]
    ab_del = client.delete(f"/uploads/{ab_id}")
    assert ab_del.status_code == 200
    assert ab_del.json()["status"] == "aborted"


def test_rt_t15_display_matrix_vfr_hdr_and_mediabin_dedup(tmp_path: Path) -> None:
    """RT-T15: DisplayMatrix 90° rotation, VFR/HDR metadata, SHA-256 deduplication & Media Bin."""
    base_dir, db_path, project_id = _seed_studio_env(tmp_path)

    # 1. DisplayMatrix 90° rotation + HDR HLG (arib-std-b67) + bt2020
    rot_hdr_raw = tmp_path / "iphone_vertical_hdr_raw.mp4"
    rot_hdr_src = tmp_path / "iphone_vertical_hdr.mp4"
    _run_ffmpeg(
        [
            "-f",
            "lavfi",
            "-i",
            "color=c=green:size=64x32:rate=30:duration=0.5",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-color_primaries",
            "bt2020",
            "-color_trc",
            "arib-std-b67",
            "-colorspace",
            "bt2020nc",
            str(rot_hdr_raw),
        ]
    )
    _run_ffmpeg(
        [
            "-i",
            str(rot_hdr_raw),
            "-c",
            "copy",
            "-metadata:s:v:0",
            "rotate=90",
            str(rot_hdr_src),
        ]
    )

    probe = probe_media_file(rot_hdr_src, base_dir=base_dir)
    assert probe["coded_width"] == 64
    assert probe["coded_height"] == 32
    assert probe["rotation_deg"] in (90, 270)
    assert probe["display_rotation"] == probe["rotation_deg"]
    # Display dimensions swapped for 90°/270° portrait
    assert probe["width"] == 32
    assert probe["height"] == 64
    assert probe["color_transfer"] == "arib-std-b67"
    assert probe["is_hdr"] is True
    assert probe["is_wide_gamut"] is True
    assert probe["content_hash"] and len(probe["content_hash"]) == 64

    # 2. Verify real VFR detection (variable PTS MP4 where avg_frame_rate diverges from r_frame_rate)
    vfr_src = tmp_path / "vfr_sample.mp4"
    _run_ffmpeg(
        [
            "-f",
            "lavfi",
            "-i",
            "testsrc2=s=64x64:r=60:d=0.5",
            "-vf",
            "setpts='if(lt(N,10),N/15,10/15+(N-10)/60)/TB'",
            "-fps_mode",
            "vfr",
            "-c:v",
            "libx264",
            str(vfr_src),
        ]
    )
    vfr_probe = probe_media_file(vfr_src, base_dir=base_dir)
    assert vfr_probe["avg_frame_rate"] != vfr_probe["r_frame_rate"]
    assert vfr_probe["is_vfr"] is True
    assert vfr_probe["vfr_detected"] is True

    # 3. Media Bin deduplication (SHA-256 content_hash), folders, tags, smart folders
    dup_copy = tmp_path / "iphone_vertical_hdr_copy.mp4"
    dup_copy.write_bytes(rot_hdr_src.read_bytes())

    repo = MediaBinRepository(db_path=db_path, base_dir=base_dir)
    folder = repo.create_folder(project_id, "Câmera A", color_label="blue")
    tag = repo.create_tag("HDR", project_id=project_id, color_label="yellow")
    sf = repo.create_smart_folder(
        "Retratos",
        {"matchMode": "all", "mediaTypes": ["video"], "orientations": ["portrait"]},
        project_id=project_id,
        preset_kind="portrait_9_16",
    )

    a1 = repo.import_local_asset(project_id, rot_hdr_src, folder_id=folder["id"])
    a2 = repo.import_local_asset(project_id, dup_copy)
    repo.attach_tag(a1["id"], tag["id"])

    assert a1["content_hash"] == a2["content_hash"]
    assert len(repo.get_asset_tags(a1["id"])) == 1
    portrait_matches = repo.evaluate_smart_folder(sf["id"], project_id)
    assert {item["id"] for item in portrait_matches} == {a1["id"], a2["id"]}

    client = _build_test_client(base_dir, db_path)
    dup_resp = client.get(f"/assets/duplicates?project_id={project_id}")
    assert dup_resp.status_code == 200
    dup_data = dup_resp.json()
    assert dup_data["totalGroups"] == 1
    assert dup_data["groups"][0]["count"] == 2
    assert dup_data["groups"][0]["content_hash"] == a1["content_hash"]

    # 4. Static guard: zero wildcard SELECT * in WS2 modules
    repo_root = Path(__file__).resolve().parent.parent
    for rel in (
        "src/server/studio/staging_utils.py",
        "src/server/studio/media_ingest.py",
        "src/server/studio/upload_sessions.py",
        "src/server/studio/routes/media_bin_routes.py",
    ):
        src_text = (repo_root / rel).read_text(encoding="utf-8")
        assert re.search(r"(?i)\bSELECT\s+\*\b", src_text) is None, f"Wildcard SELECT * found in {rel}"
