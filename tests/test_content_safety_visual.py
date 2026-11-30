from __future__ import annotations

import os
from pathlib import Path
from types import SimpleNamespace

from fastapi.testclient import TestClient
from PIL import Image
import pytest

from src.server import connector_registry, content_safety_service, content_safety_visual, server


def test_hide_unattributed_local_media_policy_and_provenance(tmp_path):
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    svc = content_safety_service.ContentSafetyService(data_dir / "content_safety.json")

    unattributed = {"id": "v_local", "title": "Video 1", "folder": "Geral", "source_origin": "pc"}
    attributed_safe = {
        "id": "v_yt",
        "title": "Rocket Launch",
        "folder": "Geral",
        "source_url": "https://www.youtube.com/watch?v=abc123",
        "source_origin": "web",
    }
    provenance_nsfw = {
        "id": "v_prov",
        "title": "Video 2",
        "folder": "Geral",
        "source_origin": "web",
        "safety_origin_hint": "nsfw",
    }

    assert svc.classify_video(unattributed).is_nsfw is False
    assert svc.classify_video(attributed_safe).is_nsfw is False
    assert svc.classify_video(provenance_nsfw).is_nsfw is True

    svc.update_config(policies={"hideUnattributedLocalMedia": True})
    assert svc.classify_video(unattributed).is_nsfw is True
    assert svc.classify_video(attributed_safe).is_nsfw is False

    # Explicit Tier 1 SFW override wins over policy and provenance
    svc.set_override("videos", "v_local", "sfw")
    svc.set_override("videos", "v_prov", "sfw")
    assert svc.classify_video(unattributed).is_nsfw is False
    assert svc.classify_video(provenance_nsfw).is_nsfw is False


def test_visual_classifier_cache_threshold_mtime_and_override(tmp_path, monkeypatch):
    data_dir = tmp_path / "data"
    thumbs = data_dir / "videos" / ".thumbnails"
    thumbs.mkdir(parents=True, exist_ok=True)
    thumb = thumbs / "v1.jpg"
    Image.new("RGB", (64, 64), color=(120, 80, 90)).save(thumb)

    visual = content_safety_visual.VisualContentSafetyClassifier(data_dir=data_dir)
    visual.model_dir.mkdir(parents=True, exist_ok=True)
    visual.model_path.write_bytes(b"fake-onnx")

    # Mock preprocessing and InferenceSession so test runs without requiring onnxruntime installed
    monkeypatch.setattr(content_safety_visual, "is_onnx_runtime_available", lambda: True)
    monkeypatch.setattr(content_safety_visual, "_preprocess_image", lambda p: [[0.0]])

    class _FakeSession:
        def get_inputs(self):
            return [SimpleNamespace(name="pixel_values")]

        def run(self, _outputs, _inputs):
            # Logits -> softmax([0.0, 2.0]) ~ 0.88 NSFW
            return [[[0.0, 2.0]]]

    visual._session = _FakeSession()
    visual._input_name = "pixel_values"
    score = visual.score_image(thumb)
    assert score > 0.85
    visual._save_cache()

    assert visual.get_cached_verdict(thumb, threshold=0.80) is True
    assert visual.get_cached_verdict(thumb, threshold=0.95) is False

    svc = content_safety_service.ContentSafetyService(data_dir / "content_safety.json")
    vid = {"id": "v1", "title": "Video 1", "folder": "Geral", "source_origin": "pc"}
    # Disabled by default -> not applied
    assert svc.classify_video(vid).is_nsfw is False

    # Enabled in policies -> Tier 6 catches it
    svc.update_config(policies={"visualClassifierEnabled": True, "visualClassifierThreshold": 0.80})
    assert svc.classify_video(vid).is_nsfw is True
    assert svc.classify_video(vid).source == "visual_classifier"

    # Explicit SFW override wins over visual classifier
    svc.set_override("videos", "v1", "sfw")
    assert svc.classify_video(vid).is_nsfw is False

    # Changing file mtime invalidates stale visual cache entry
    st = thumb.stat()
    os.utime(thumb, ns=(st.st_atime_ns, st.st_mtime_ns + 2_000_000_000))
    assert visual.get_cached_verdict(thumb, threshold=0.80) is None


def test_audit_and_visual_endpoints_respect_locked_state(tmp_path, monkeypatch):
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("IMAGEX_CONTENT_SAFETY_FILE", str(data_dir / "content_safety.json"))
    monkeypatch.setattr(content_safety_service, "_SINGLETON", None)
    svc = content_safety_service.get_content_safety_service()
    connector_registry.clear_connector_cache()

    monkeypatch.setattr(
        "src.server.content_safety_router._gather_library_snapshot",
        lambda: ([], [{"id": "v_a", "title": "Clip", "folder": "Geral", "source_origin": "pc"}], [], {}),
    )
    client = TestClient(server.app)

    r_status = client.get("/api/content-safety/visual/status")
    assert r_status.status_code == 200
    assert r_status.json()["modelInstalled"] is False

    r_audit = client.get("/api/content-safety/audit-visible")
    assert r_audit.status_code == 200
    body = r_audit.json()
    assert body["totalVisibleVideos"] == 1
    assert body["videoFolders"][0]["unattributedCount"] == 1

    # Locking blocks audit, scan, download, and model delete
    svc.toggle(True)
    assert client.get("/api/content-safety/audit-visible").status_code == 403
    assert client.post("/api/content-safety/visual/download").status_code == 403
    assert client.post("/api/content-safety/visual/scan").status_code == 403
    assert client.delete("/api/content-safety/visual/model").status_code == 403
    assert client.post("/api/content-safety/scan-library-domains").status_code == 403
