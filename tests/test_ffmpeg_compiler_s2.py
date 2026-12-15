"""Real FFmpeg/FFprobe integration and unit tests for IMAGEX Studio WS3 (Sprint 2 Phase A).

Covers:
- ProjectStore CRUD, optimistic concurrency (409 REVISION_CONFLICT), strict project_id validation, zero SELECT *
- RT-16: Odd input/canvas dimensions (321x241 -> 320x240 even) + mixed audio (22050Hz mono + 48000Hz stereo + silent)
- RT-12: SegmentedRenderPlanner multi-segment split + concat demuxer + ffprobe duration verification
- RT-07: WindowsWakeLock acquire/release on normal exit & exception + Linux safe no-op
- HeadlessChromiumPool: Singleton identity, configurable max_pages, delegation to browser_runtime.py, clean shutdown
- RT-T04: Real export with Unicode/emoji hostile filename via AsciiSafeStaging
- HW encoder runtime fallback to libx264
- FastAPI TestClient end-to-end tests on projects_render_router (CRUD, 409, sync render, Range 206 download, cancel, SSE)
"""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
import re
import subprocess
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from src.server.studio.ffmpeg_compiler import (
    ES_CONTINUOUS,
    ES_SYSTEM_REQUIRED,
    FFmpegCompiler,
    HeadlessChromiumPool,
    SegmentedRenderPlanner,
    WindowsWakeLock,
    ensure_even_dimensions,
    resolve_compiler_binaries,
)
from src.server.studio.job_runner import StudioJobRunner
from src.server.studio.project_store import (
    InvalidIdentifierError,
    ProjectNotFoundError,
    RevisionConflictError,
    StudioProjectStore,
)
from src.server.studio.routes.projects_render_routes import projects_render_router
from src.server.studio.routes.system_routes import studio_router
from src.server.studio.studio_db import init_studio_db

FFMPEG, FFPROBE = resolve_compiler_binaries()


def _run_ffmpeg(args: list[str]) -> None:
    proc = subprocess.run(
        [FFMPEG, "-y", "-nostdin", "-hide_banner", "-loglevel", "error", *args],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise AssertionError(f"FFmpeg fixture creation failed: {proc.stderr}")


def _probe_json(path: Path) -> dict[str, Any]:
    proc = subprocess.run(
        [
            FFPROBE,
            "-v",
            "error",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
            str(path),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, f"ffprobe failed: {proc.stderr}"
    return json.loads(proc.stdout)


def _make_video_clip(
    dst: Path,
    *,
    width: int = 320,
    height: int = 240,
    duration: float = 1.0,
    color: str = "blue",
    audio_rate: int | None = 48000,
    audio_channels: int = 2,
    freq: int = 440,
) -> Path:
    dst.parent.mkdir(parents=True, exist_ok=True)
    args = [
        "-f",
        "lavfi",
        "-i",
        f"color=c={color}:s={width}x{height}:r=25:d={duration}",
    ]
    if audio_rate is not None:
        cl = "mono" if audio_channels == 1 else "stereo"
        args.extend(
            [
                "-f",
                "lavfi",
                "-i",
                f"sine=frequency={freq}:sample_rate={audio_rate}:duration={duration}",
                "-c:v",
                "libx264",
                "-preset",
                "ultrafast",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-ar",
                str(audio_rate),
                "-ac",
                str(audio_channels),
                "-shortest",
                str(dst),
            ]
        )
    else:
        args.extend(
            [
                "-an",
                "-c:v",
                "libx264",
                "-preset",
                "ultrafast",
                "-pix_fmt",
                "yuv420p",
                str(dst),
            ]
        )
    _run_ffmpeg(args)
    return dst


def _make_odd_yuv444_video(dst: Path, *, width: int = 321, height: int = 241, duration: float = 1.0) -> Path:
    """Create a real odd-dimension video (yuv444p supports odd dimensions in H.264)."""
    dst.parent.mkdir(parents=True, exist_ok=True)
    _run_ffmpeg(
        [
            "-f",
            "lavfi",
            "-i",
            f"testsrc2=size={width}x{height}:rate=25:duration={duration}",
            "-f",
            "lavfi",
            "-i",
            f"sine=frequency=520:sample_rate=44100:duration={duration}",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv444p",
            "-c:a",
            "aac",
            "-ar",
            "44100",
            "-ac",
            "1",
            "-shortest",
            str(dst),
        ]
    )
    return dst


def _build_client(tmp_path: Path) -> tuple[TestClient, Path, Path, StudioJobRunner]:
    base_dir = tmp_path / "app_base"
    base_dir.mkdir(parents=True, exist_ok=True)
    db_path = base_dir / "data" / "studio" / "studio.db"
    init_studio_db(db_path)

    runner = StudioJobRunner()
    app = FastAPI()
    app.state.studio_base_dir = base_dir
    app.state.studio_db_path = db_path
    app.state.studio_job_runner = runner
    app.include_router(projects_render_router, prefix="/api/studio")
    app.include_router(studio_router)
    return TestClient(app), base_dir, db_path, runner


# ---------------------------------------------------------------------------
# 1. ProjectStore CRUD, Optimistic Concurrency & Zero SELECT *
# ---------------------------------------------------------------------------


def test_project_store_crud_revision_conflict_and_strict_id(tmp_path: Path) -> None:
    db_path = tmp_path / "studio.db"
    store = StudioProjectStore(db_path=db_path)

    # Reject invalid project_id values
    for bad_id in ("", "../escape", "bad id!", "a" * 65, "proj/sub", "proj;DROP"):
        with pytest.raises(InvalidIdentifierError):
            store.create_project(title="Invalid", project_id=bad_id)
        with pytest.raises(InvalidIdentifierError):
            store.get_project(bad_id)

    # Create
    created = store.create_project(
        project_id="proj_s2_alpha",
        title="Sprint 2 Demo",
        width=1080,
        height=1920,
        fps_num=30,
        fps_den=1,
    )
    assert created["id"] == "proj_s2_alpha"
    assert created["revision"] == 1
    assert created["projectJson"]["specRevision"] == "1.8"

    # List & Get
    listed = store.list_projects()
    assert len(listed) == 1
    assert listed[0]["id"] == "proj_s2_alpha"
    fetched = store.get_project("proj_s2_alpha")
    assert fetched["title"] == "Sprint 2 Demo"

    # Update with matching base_revision -> increments revision to 2
    updated = store.update_project(
        "proj_s2_alpha",
        title="Sprint 2 Updated",
        base_revision=1,
    )
    assert updated["revision"] == 2
    assert updated["title"] == "Sprint 2 Updated"

    # Update with stale base_revision -> 409 REVISION_CONFLICT
    with pytest.raises(RevisionConflictError) as exc_info:
        store.update_project("proj_s2_alpha", title="Stale Write", base_revision=1)
    assert exc_info.value.status_code == 409
    assert exc_info.value.error_code == "REVISION_CONFLICT"
    assert exc_info.value.current_revision == 2

    # Snapshots
    snap = store.create_snapshot("proj_s2_alpha", label="Before render", trigger_kind="manual")
    assert snap["baseRevision"] == 2
    snaps = store.list_snapshots("proj_s2_alpha")
    assert len(snaps) == 1
    assert store.get_snapshot(snap["id"])["label"] == "Before render"

    # Render job lifecycle
    rjob = store.create_render_job(
        project_id="proj_s2_alpha",
        preset_json={"codec": "h264"},
        idempotency_key="idem_key_001",
    )
    assert rjob["status"] == "queued"
    # Idempotency returns same job
    rjob_dup = store.create_render_job(
        project_id="proj_s2_alpha",
        preset_json={"codec": "h264"},
        idempotency_key="idem_key_001",
    )
    assert rjob_dup["id"] == rjob["id"]

    rjob_upd = store.update_render_job(
        rjob["id"],
        status="rendering",
        progress=0.5,
        current_stage="rendering",
        diagnostic_json={"segmentCount": 2},
    )
    assert rjob_upd["status"] == "rendering"
    assert rjob_upd["diagnostic"]["segmentCount"] == 2

    rjob_cancel = store.cancel_render_job(rjob["id"])
    assert rjob_cancel["status"] == "cancelled"

    # Soft delete
    del_res = store.delete_project("proj_s2_alpha")
    assert del_res["deleted"] is True
    with pytest.raises(ProjectNotFoundError):
        store.get_project("proj_s2_alpha")
    assert store.list_projects() == []


def test_zero_select_star_in_ws3_modules() -> None:
    repo_root = Path(__file__).resolve().parent.parent
    files = [
        repo_root / "src/server/studio/project_store.py",
        repo_root / "src/server/studio/routes/projects_render_routes.py",
    ]
    pattern = re.compile(r"\bSELECT\s+\*", re.IGNORECASE)
    for fpath in files:
        content = fpath.read_text(encoding="utf-8")
        assert pattern.search(content) is None, f"Forbidden SELECT * found in {fpath}"


# ---------------------------------------------------------------------------
# 2. RT-16: Odd Dimensions & Mixed Audio Sample Rates / Silent Clip
# ---------------------------------------------------------------------------


def test_rt16_odd_dimensions_and_mixed_audio_export(tmp_path: Path) -> None:
    base_dir = tmp_path / "studio_base"
    # Clip 1: Odd dimensions 321x241, 44100Hz mono (will be normalized)
    clip_odd = _make_odd_yuv444_video(tmp_path / "odd_321x241.mp4", width=321, height=241, duration=1.0)
    # Clip 2: 22050Hz mono
    clip_22k = _make_video_clip(
        tmp_path / "clip_22k_mono.mp4",
        width=320,
        height=240,
        duration=1.0,
        color="green",
        audio_rate=22050,
        audio_channels=1,
        freq=330,
    )
    # Clip 3: 48000Hz stereo
    clip_48k = _make_video_clip(
        tmp_path / "clip_48k_stereo.mp4",
        width=320,
        height=240,
        duration=1.0,
        color="red",
        audio_rate=48000,
        audio_channels=2,
        freq=660,
    )
    # Clip 4: Silent video (no audio stream at all)
    clip_silent = _make_video_clip(
        tmp_path / "clip_silent.mp4",
        width=320,
        height=240,
        duration=1.0,
        color="yellow",
        audio_rate=None,
    )

    assert ensure_even_dimensions(321, 241) == (320, 240)

    spec = {
        "specRevision": "1.8",
        "id": "proj_rt16",
        "canvas": {"width": 321, "height": 241, "fpsNum": 25, "fpsDen": 1},
        "tracks": [
            {
                "type": "video",
                "clips": [
                    {"id": "c1", "sourcePath": str(clip_odd), "durationUs": 1_000_000},
                    {"id": "c2", "sourcePath": str(clip_22k), "durationUs": 1_000_000},
                    {"id": "c3", "sourcePath": str(clip_48k), "durationUs": 1_000_000},
                    {"id": "c4", "sourcePath": str(clip_silent), "durationUs": 1_000_000},
                ],
            }
        ],
    }

    compiler = FFmpegCompiler(base_dir=base_dir, capabilities={"hwEncoders": {}, "swEncoders": {"libx264": True}})
    out_file = tmp_path / "out_rt16.mp4"
    result = compiler.render_project(spec, out_file)

    assert out_file.is_file()
    info = _probe_json(out_file)
    vstream = next(s for s in info["streams"] if s["codec_type"] == "video")
    astream = next(s for s in info["streams"] if s["codec_type"] == "audio")

    assert int(vstream["width"]) % 2 == 0
    assert int(vstream["height"]) % 2 == 0
    assert (int(vstream["width"]), int(vstream["height"])) == (320, 240)
    assert int(astream["sample_rate"]) == 48000
    assert int(astream["channels"]) == 2
    assert 3.7 <= result.duration_sec <= 4.3


# ---------------------------------------------------------------------------
# 3. RT-12: SegmentedRenderPlanner + Concat Demuxer
# ---------------------------------------------------------------------------


def test_rt12_segmented_render_planner_and_concat_demuxer(tmp_path: Path) -> None:
    base_dir = tmp_path / "studio_base"
    c1 = _make_video_clip(tmp_path / "seg1.mp4", duration=1.0, color="navy", audio_rate=48000, freq=400)
    c2 = _make_video_clip(tmp_path / "seg2.mp4", duration=1.0, color="teal", audio_rate=22050, audio_channels=1, freq=500)
    c3 = _make_video_clip(tmp_path / "seg3.mp4", duration=1.0, color="maroon", audio_rate=None)

    spec = {
        "specRevision": "1.8",
        "id": "proj_rt12",
        "canvas": {"width": 320, "height": 240, "fpsNum": 25, "fpsDen": 1},
        "tracks": [
            {
                "type": "video",
                "clips": [
                    {"id": "s1", "sourcePath": str(c1), "durationUs": 1_000_000},
                    {"id": "s2", "sourcePath": str(c2), "durationUs": 1_000_000},
                    {"id": "s3", "sourcePath": str(c3), "durationUs": 1_000_000},
                ],
            }
        ],
    }

    planner = SegmentedRenderPlanner(max_clips_per_segment=1)
    plan = planner.plan(spec, ffprobe_bin=FFPROBE)
    assert plan.is_segmented is True
    assert len(plan.segments) == 3

    compiler = FFmpegCompiler(
        base_dir=base_dir,
        max_clips_per_segment=1,
        capabilities={"hwEncoders": {}, "swEncoders": {"libx264": True}},
    )
    out_file = tmp_path / "out_rt12_concat.mp4"
    result = compiler.render_project(spec, out_file)

    assert result.segment_count == 3
    assert result.used_concat_demuxer is True
    assert out_file.is_file()

    info = _probe_json(out_file)
    dur = float(info["format"]["duration"])
    assert 2.75 <= dur <= 3.25


# ---------------------------------------------------------------------------
# 4. RT-07: WindowsWakeLock Unit Tests
# ---------------------------------------------------------------------------


def test_rt07_windows_wake_lock_acquire_release_and_exception() -> None:
    mock_k32 = MagicMock()
    mock_k32.SetThreadExecutionState.return_value = ES_CONTINUOUS

    # Normal flow
    with WindowsWakeLock(kernel32=mock_k32, platform_name="win32") as lock:
        assert lock.is_acquired is True
        mock_k32.SetThreadExecutionState.assert_called_once_with(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)

    assert lock.is_acquired is False
    assert mock_k32.SetThreadExecutionState.call_count == 2
    assert mock_k32.SetThreadExecutionState.call_args_list[1].args == (ES_CONTINUOUS,)

    # Exception flow must still release wake-lock
    mock_k32.reset_mock()
    with pytest.raises(RuntimeError, match="boom"):
        with WindowsWakeLock(kernel32=mock_k32, platform_name="win32"):
            raise RuntimeError("boom")

    assert mock_k32.SetThreadExecutionState.call_count == 2
    assert mock_k32.SetThreadExecutionState.call_args_list[0].args == (ES_CONTINUOUS | ES_SYSTEM_REQUIRED,)
    assert mock_k32.SetThreadExecutionState.call_args_list[1].args == (ES_CONTINUOUS,)

    # Safe no-op on Linux
    with WindowsWakeLock(platform_name="linux") as linux_lock:
        assert linux_lock.is_acquired is False


# ---------------------------------------------------------------------------
# 5. HeadlessChromiumPool Singleton & Delegation to browser_runtime.py
# ---------------------------------------------------------------------------


def test_headless_chromium_pool_singleton_and_delegation() -> None:
    HeadlessChromiumPool.reset_instance()
    try:
        pool_a = HeadlessChromiumPool.get_instance(max_pages=3)
        pool_b = HeadlessChromiumPool.get_instance()
        assert pool_a is pool_b
        assert pool_a.max_pages == 3

        fake_status = {
            "managed": True,
            "phase": "ready",
            "browsers_path": "/opt/pw",
            "nodejs_path": "/opt/node",
        }
        with (
            patch("src.server.studio.browser_runtime.get_studio_browser_status", return_value=fake_status) as m_status,
            patch("src.server.studio.browser_runtime.configure_studio_browser_env", return_value=fake_status) as m_cfg,
            patch(
                "src.server.studio.browser_runtime.ensure_studio_headless_browser",
                new=AsyncMock(return_value=fake_status),
            ) as m_ensure,
        ):
            assert pool_a.get_browser_status() == fake_status
            m_status.assert_called_once()

            assert pool_a.configure_browser_env() == fake_status
            m_cfg.assert_called_once()

            async def _exercise_pool() -> None:
                res = await pool_a.ensure_ready(wait=True)
                assert res == fake_status
                async with pool_a.acquire_page_slot() as slot:
                    assert slot["activePages"] == 1
                    assert slot["maxPages"] == 3
                assert pool_a.active_pages == 0

            asyncio.run(_exercise_pool())
            m_ensure.assert_awaited_once_with(wait=True)

        pool_a.shutdown()
        assert pool_a.is_closed is True
    finally:
        HeadlessChromiumPool.reset_instance()


# ---------------------------------------------------------------------------
# 6. RT-T04: Unicode / Emoji Hostile Filename Export + HW Fallback
# ---------------------------------------------------------------------------


def test_rt_t04_unicode_emoji_input_export_and_hw_fallback(tmp_path: Path) -> None:
    base_dir = tmp_path / "studio_base"
    hostile_dir = tmp_path / "pasta_ação_🚀"
    hostile_clip = _make_video_clip(
        hostile_dir / "vídeo 🎬 café 'teste' [1].mp4",
        width=320,
        height=240,
        duration=1.0,
        color="purple",
        audio_rate=48000,
    )

    spec = {
        "specRevision": "1.8",
        "id": "proj_rt_t04",
        "canvas": {"width": 320, "height": 240, "fpsNum": 25, "fpsDen": 1},
        "tracks": [
            {
                "type": "video",
                "clips": [{"id": "u1", "sourcePath": str(hostile_clip), "durationUs": 1_000_000}],
            }
        ],
    }

    # Simulate codec_probe claiming h264_nvenc is available on a CPU-only VM -> must fallback to libx264
    fake_caps = {
        "hwEncoders": {"h264_nvenc": {"available": True}},
        "swEncoders": {"libx264": True},
    }
    compiler = FFmpegCompiler(base_dir=base_dir, capabilities=fake_caps)
    out_file = tmp_path / "saída_final_🎬.mp4"
    result = compiler.render_project(spec, out_file)

    assert out_file.is_file()
    assert hostile_clip.is_file()  # Original untouched
    assert result.staged_input_count >= 1
    assert result.encoder_used == "libx264"
    assert result.fallback_used is True

    info = _probe_json(out_file)
    vstream = next(s for s in info["streams"] if s["codec_type"] == "video")
    assert int(vstream["width"]) == 320
    assert int(vstream["height"]) == 240


# ---------------------------------------------------------------------------
# 7. FastAPI TestClient Endpoints (projects_render_router)
# ---------------------------------------------------------------------------


def test_projects_render_router_api_end_to_end(tmp_path: Path) -> None:
    client, base_dir, _, runner = _build_client(tmp_path)
    clip_path = _make_video_clip(tmp_path / "api_clip.mp4", width=320, height=240, duration=1.0, color="orange")

    # Reject invalid project_id
    r_bad = client.post("/api/studio/projects", json={"id": "bad id!", "title": "Nope"})
    assert r_bad.status_code == 400
    assert r_bad.json()["detail"]["errorCode"] == "INVALID_PROJECT_ID"

    # Create project with real StudioProjectSpec 1.8
    spec = {
        "specRevision": "1.8",
        "id": "proj_api_01",
        "canvas": {"width": 321, "height": 241, "fpsNum": 25, "fpsDen": 1},
        "tracks": [
            {
                "type": "video",
                "clips": [{"id": "c1", "sourcePath": str(clip_path), "durationUs": 1_000_000}],
            }
        ],
    }
    r_create = client.post(
        "/api/studio/projects",
        json={
            "id": "proj_api_01",
            "title": "API Project",
            "width": 321,
            "height": 241,
            "fpsNum": 25,
            "fpsDen": 1,
            "projectJson": spec,
        },
    )
    assert r_create.status_code == 201
    proj = r_create.json()["project"]
    assert proj["revision"] == 1

    # List & Get
    r_list = client.get("/api/studio/projects")
    assert r_list.status_code == 200
    assert r_list.json()["total"] == 1

    r_get = client.get("/api/studio/projects/proj_api_01")
    assert r_get.status_code == 200
    assert r_get.json()["project"]["title"] == "API Project"

    # Update success + 409 REVISION_CONFLICT
    r_upd = client.put(
        "/api/studio/projects/proj_api_01",
        json={"title": "API Project v2", "baseRevision": 1},
    )
    assert r_upd.status_code == 200
    assert r_upd.json()["project"]["revision"] == 2

    r_conflict = client.put(
        "/api/studio/projects/proj_api_01",
        json={"title": "Stale", "baseRevision": 1},
    )
    assert r_conflict.status_code == 409
    assert r_conflict.json()["detail"]["errorCode"] == "REVISION_CONFLICT"

    # Sync render via POST /projects/{project_id}/render
    r_render = client.post(
        "/api/studio/projects/proj_api_01/render",
        json={"sync": True, "preset": {"preferHardware": False}},
    )
    assert r_render.status_code == 200
    job = r_render.json()["job"]
    job_id = job["id"]
    assert job["status"] == "completed"
    assert job["outputSizeBytes"] > 0

    # Verify SSE events were recorded in StudioJobRunner
    history = runner._event_history.get(job_id, [])
    assert any(evt.event_type == "completed" for evt in history)

    # GET /render-jobs/{job_id}
    r_job = client.get(f"/api/studio/render-jobs/{job_id}")
    assert r_job.status_code == 200
    assert r_job.json()["job"]["status"] == "completed"

    # GET /render-jobs/{job_id}/download (full 200)
    r_dl_full = client.get(f"/api/studio/render-jobs/{job_id}/download")
    assert r_dl_full.status_code == 200
    assert r_dl_full.headers["accept-ranges"] == "bytes"
    total_bytes = len(r_dl_full.content)
    assert total_bytes == job["outputSizeBytes"]

    # GET /render-jobs/{job_id}/download (partial HTTP Range 206)
    r_dl_range = client.get(
        f"/api/studio/render-jobs/{job_id}/download",
        headers={"Range": "bytes=0-1023"},
    )
    assert r_dl_range.status_code == 206
    assert r_dl_range.headers["content-range"] == f"bytes 0-1023/{total_bytes}"
    assert len(r_dl_range.content) == 1024
    assert r_dl_range.content == r_dl_full.content[:1024]

    # Invalid range -> 416
    r_dl_416 = client.get(
        f"/api/studio/render-jobs/{job_id}/download",
        headers={"Range": f"bytes={total_bytes + 500}-{total_bytes + 999}"},
    )
    assert r_dl_416.status_code == 416

    # Cancel endpoint on a queued job
    store = StudioProjectStore(db_path=base_dir / "data" / "studio" / "studio.db")
    queued_job = store.create_render_job(project_id="proj_api_01", preset_json={})
    r_cancel = client.post(f"/api/studio/render-jobs/{queued_job['id']}/cancel")
    assert r_cancel.status_code == 200
    assert r_cancel.json()["cancelled"] is True
    assert r_cancel.json()["job"]["status"] == "cancelled"

    # Delete project
    r_del = client.delete("/api/studio/projects/proj_api_01")
    assert r_del.status_code == 200
    assert r_del.json()["deleted"] is True
    assert client.get("/api/studio/projects/proj_api_01").status_code == 404
