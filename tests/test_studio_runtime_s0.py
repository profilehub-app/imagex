"""Sprint 0 runtime verification tests for IMAGEX Studio:
- RT-T06: Subprocess child + grandchild tree termination with zero orphans on shutdown_all_jobs().
- T-42: Model integrity verification rejects tampered files and unpinned SHA-256 models with ModelIntegrityError.
- FOR-01: StudioMediaBridge invokes ContentSafetyService.classify_album_folder(folder_name, albums) with 2 args.
- Smoke test of studio_router (/api/studio/health, /api/studio/models, SSE broker).
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
from pathlib import Path
import sys
import time
from unittest.mock import MagicMock

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from src.server.content_safety_service import ContentSafetyService, SafetyVerdict
from src.server.studio.job_runner import StudioJobRunner
from src.server.studio.model_registry import (
    MODEL_REGISTRY,
    ModelFileSpec,
    ModelIntegrityError,
    ModelSpec,
    verify_model_file,
)
from src.server.studio.routes.system_routes import studio_router
from src.server.studio.studio_media_bridge import StudioMediaBridge


def _is_pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False

    # On Linux, treat zombie ('Z') processes as dead
    proc_stat = Path(f"/proc/{pid}/stat")
    if proc_stat.is_file():
        try:
            content = proc_stat.read_text(encoding="utf-8", errors="ignore")
            rparen = content.rfind(")")
            if rparen != -1:
                state = content[rparen + 2 : rparen + 3]
                if state == "Z":
                    return False
        except OSError:
            return False
    return True


def test_rt_t06_shutdown_all_jobs_kills_child_and_grandchild_zero_orphans(tmp_path: Path) -> None:
    """RT-T06: Spawn a child Python process that spawns a grandchild; shutdown_all_jobs() kills both."""
    pid_file = tmp_path / "grandchild.pid"
    child_script = (
        "import subprocess, sys, time\n"
        f"p = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])\n"
        f"open({str(pid_file)!r}, 'w').write(str(p.pid))\n"
        "time.sleep(60)\n"
    )

    runner = StudioJobRunner()
    proc = runner.start_subprocess("job_rt_t06", [sys.executable, "-c", child_script])
    child_pid = proc.pid

    # Wait up to 5s for the child to spawn the grandchild and record its PID
    deadline = time.monotonic() + 5.0
    grandchild_pid: int | None = None
    while time.monotonic() < deadline:
        if pid_file.is_file():
            raw = pid_file.read_text(encoding="utf-8").strip()
            if raw.isdigit():
                grandchild_pid = int(raw)
                break
        time.sleep(0.05)

    assert grandchild_pid is not None, "Grandchild process did not start in time"
    assert _is_pid_alive(child_pid), "Child process should be alive before shutdown"
    assert _is_pid_alive(grandchild_pid), "Grandchild process should be alive before shutdown"

    t0 = time.monotonic()
    terminated = runner.shutdown_all_jobs(grace_seconds=0.3)
    elapsed = time.monotonic() - t0

    assert terminated >= 1
    assert elapsed < 3.0

    # Wait briefly for kernel reaping
    reap_deadline = time.monotonic() + 2.0
    while time.monotonic() < reap_deadline:
        if not _is_pid_alive(child_pid) and not _is_pid_alive(grandchild_pid):
            break
        time.sleep(0.05)

    assert not _is_pid_alive(child_pid), f"Child PID {child_pid} survived shutdown_all_jobs()"
    assert not _is_pid_alive(grandchild_pid), f"Grandchild PID {grandchild_pid} survived as orphan!"


def test_t42_model_integrity_rejects_unpinned_and_tampered_files(tmp_path: Path) -> None:
    """T-42: Strict SHA-256 verification fails on unpinned models and tampered model files."""
    # 1. Unpinned model in default manifest must fail with ModelIntegrityError
    sample_file = tmp_path / "silero_vad_v5.onnx"
    sample_file.write_bytes(b"fake-onnx-payload")

    assert "silero-vad-v5-onnx" in MODEL_REGISTRY
    assert MODEL_REGISTRY["silero-vad-v5-onnx"].is_installable is False

    with pytest.raises(ModelIntegrityError) as exc_unpinned:
        verify_model_file("silero-vad-v5-onnx", sample_file)
    assert exc_unpinned.value.code == "MODEL_SHA256_NOT_PINNED"

    # 2. Pinned model with matching file passes, tampered file raises ModelIntegrityError
    valid_bytes = b"valid-onnx-model-binary-content-v1"
    expected_sha = hashlib.sha256(valid_bytes).hexdigest()

    pinned_registry = {
        "test-pinned-model": ModelSpec(
            model_id="test-pinned-model",
            feature="test",
            runtime="onnxruntime_cpu",
            files=(
                ModelFileSpec(
                    filename="model.onnx",
                    url="https://huggingface.co/example/repo/resolve/deadbeef/model.onnx",
                    sha256=expected_sha,
                    size_bytes=len(valid_bytes),
                ),
            ),
            disk_mb=1,
            ram_peak_mb=50,
            min_profile="performance",
            license="MIT",
        )
    }
    assert pinned_registry["test-pinned-model"].is_installable is True

    good_file = tmp_path / "model.onnx"
    good_file.write_bytes(valid_bytes)
    verified_digest = verify_model_file("test-pinned-model", good_file, registry=pinned_registry)
    assert verified_digest == expected_sha

    # Tamper 1 byte -> must fail with MODEL_SHA256_MISMATCH
    good_file.write_bytes(valid_bytes + b"\x00")
    with pytest.raises(ModelIntegrityError) as exc_mismatch:
        verify_model_file("test-pinned-model", good_file, registry=pinned_registry)
    assert exc_mismatch.value.code == "MODEL_SHA256_MISMATCH"


def test_for01_media_bridge_calls_classify_album_folder_with_two_args(tmp_path: Path) -> None:
    """FOR-01: StudioMediaBridge calls ContentSafetyService.classify_album_folder(folder_name, albums)."""
    albums_dir = tmp_path / "data" / "albums"
    albums_dir.mkdir(parents=True, exist_ok=True)
    manifest = {
        "session_id": "alb_001",
        "title": "Paisagens de Minas",
        "folder": "Viagens",
        "images": [{"local_path": "alb_001/photo1.jpg"}],
    }
    (albums_dir / "alb_001.json").write_text(json.dumps(manifest), encoding="utf-8")

    # 1. Real ContentSafetyService call (would raise TypeError if called with 1 arg)
    real_safety = ContentSafetyService(state_path=tmp_path / "data" / "content_safety.json")
    bridge = StudioMediaBridge(base_dir=tmp_path, albums_dir=albums_dir, safety_service=real_safety)

    verdict = bridge.classify_album_folder("Viagens", [manifest])
    assert isinstance(verdict, SafetyVerdict)
    assert verdict.is_nsfw is False

    listed = bridge.list_albums()
    assert len(listed) == 1
    assert listed[0]["sessionId"] == "alb_001"
    assert listed[0]["folder"] == "Viagens"

    # 2. Spy verification asserting exact 2 positional arguments
    spy_safety = MagicMock(spec=ContentSafetyService)
    spy_safety.is_enabled.return_value = False
    spy_safety.classify_album_folder.return_value = SafetyVerdict(False, "safe", "safe", "auto")
    spy_safety.classify_album.return_value = SafetyVerdict(False, "safe", "safe", "auto")

    spy_bridge = StudioMediaBridge(base_dir=tmp_path, albums_dir=albums_dir, safety_service=spy_safety)
    spy_bridge.list_albums()

    spy_safety.classify_album_folder.assert_called_once()
    call_args, _ = spy_safety.classify_album_folder.call_args
    assert len(call_args) == 2
    assert call_args[0] == "Viagens"
    assert isinstance(call_args[1], list) and len(call_args[1]) == 1


def test_studio_router_health_models_and_sse_smoke() -> None:
    """Smoke test for studio_router endpoints (/api/studio/health, /models) and SSE event delivery."""
    test_app = FastAPI()
    test_app.include_router(studio_router)
    client = TestClient(test_app)

    resp_health = client.get("/api/studio/health")
    assert resp_health.status_code == 200
    body = resp_health.json()
    assert body["status"] == "ok"
    assert body["module"] == "imagex_studio"
    assert body["queryAuthAllowlistCount"] == 38
    assert body["modelsRegistered"] == len(MODEL_REGISTRY)

    resp_models = client.get("/api/studio/models")
    assert resp_models.status_code == 200
    models_body = resp_models.json()
    assert models_body["strictIntegrityMode"] is True
    assert models_body["total"] == len(MODEL_REGISTRY)
    assert models_body["installableCount"] == 0

    # Verify in-memory SSE broker replays progress + terminal completed event cleanly
    async def _collect_sse() -> list[str]:
        runner = StudioJobRunner()
        runner.publish_event("job_sse_1", "progress", {"progress": 0.5, "status": "running"})
        runner.publish_event("job_sse_1", "completed", {"progress": 1.0, "status": "completed"})
        frames: list[str] = []
        async for frame in runner.subscribe("job_sse_1", keepalive_interval=0.1):
            frames.append(frame)
        return frames

    frames = asyncio.run(_collect_sse())
    assert len(frames) == 2
    assert "event: progress" in frames[0]
    assert "event: completed" in frames[1]


def test_studio_health_reports_schema_version_9_and_startup_hook_wired():
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from src.server.studio.routes.system_routes import studio_router

    app = FastAPI()
    app.include_router(studio_router)
    client = TestClient(app)
    resp = client.get("/api/studio/health")
    assert resp.status_code == 200
    body = resp.json()
    assert body["db"]["available"] is True
    assert body["db"]["hasInit"] is True
    assert body["db"]["schemaVersion"] == 9

    server_src = Path("src/server/server.py").read_text(encoding="utf-8")
    assert "ensure_studio_dirs()" in server_src
    assert "sweep_tombstones(" in server_src
    assert "init_studio_db()" in server_src
