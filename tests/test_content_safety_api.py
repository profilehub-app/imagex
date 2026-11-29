from __future__ import annotations

import asyncio
import json
import pytest
from fastapi.testclient import TestClient

from src.server import server
from src.server.content_safety_service import reset_content_safety_service_for_tests


@pytest.fixture
def isolated_safety_client(tmp_path, monkeypatch):
    monkeypatch.setenv("IMAGEX_TEST_MODE", "1")
    svc = reset_content_safety_service_for_tests(tmp_path / "content_safety.json")
    yield TestClient(server.app), svc
    reset_content_safety_service_for_tests(tmp_path / "content_safety_cleanup.json")


def test_status_toggle_pin_and_overrides_lock_contract(isolated_safety_client):
    client, svc = isolated_safety_client
    r = client.get("/api/content-safety/status")
    assert r.status_code == 200
    assert r.headers.get("cache-control") == "private, no-store"
    assert "overrides" not in r.json()

    # Configure PIN & policies
    cfg = client.post(
        "/api/content-safety/config",
        json={"newPin": "1234", "startLockedOnBoot": True, "policies": {"osFileHidingMode": "hidden_only"}},
    )
    assert cfg.status_code == 200
    assert cfg.json()["pinEnabled"] is True
    assert cfg.json()["startLockedOnBoot"] is True
    assert cfg.json()["policies"]["osFileHidingMode"] == "hidden_only"

    # Locking ON requires no PIN
    on = client.post("/api/content-safety/toggle", json={"enabled": True})
    assert on.status_code == 200
    assert on.json()["enabled"] is True

    # Locked endpoints reject reading overrides / marking sfw / deleting learned domains
    assert client.get("/api/content-safety/overrides").status_code == 403
    assert client.get("/api/content-safety/overrides").json()["detail"]["code"] == "SAFE_MODE_LOCKED"
    assert client.put("/api/content-safety/override", json={"entityType": "albums", "entityId": "a1", "state": "nsfw"}).status_code == 200
    assert client.put("/api/content-safety/override", json={"entityType": "albums", "entityId": "a1", "state": "sfw"}).status_code == 403
    assert client.delete("/api/content-safety/learned-domains/portal.example").status_code == 403

    # Wrong PIN fails with 403, right PIN unlocks
    assert client.post("/api/content-safety/toggle", json={"enabled": False, "pin": "9999"}).status_code == 403
    off = client.post("/api/content-safety/toggle", json={"enabled": False, "pin": "1234"})
    assert off.status_code == 200
    assert off.json()["enabled"] is False

    # Unlocked -> overrides and learned-domain deletion work directly
    ov = client.get("/api/content-safety/overrides")
    assert ov.status_code == 200
    assert ov.json()["overrides"]["albums"]["a1"] == "nsfw"
    svc.record_learned_domain("portal.example", verdict="nsfw", reason="html_rta_meta")
    assert client.delete("/api/content-safety/learned-domains/portal.example").status_code == 200


@pytest.mark.asyncio
async def test_toggle_on_flushes_caches_pauses_nsfw_jobs_and_emits_sse(tmp_path, monkeypatch):
    monkeypatch.setenv("IMAGEX_TEST_MODE", "1")
    svc = reset_content_safety_service_for_tests(tmp_path / "content_safety.json")
    server._ensure_content_safety_hooks_registered()
    svc.record_learned_domain("portal.example", verdict="nsfw", reason="html_rta_meta")

    # Seed caches & an active NSFW job
    server._qualities_cache["k1"] = (9999999999.0, {"ok": True})
    server._multi_album_preview_cache["https://portal.example/a"] = {"dummy": True}
    from src.server import timeline_omni_service
    timeline_omni_service._BROWSE_CACHE["b1"] = (9999999999.0, {"items": []})

    ctrl = server.TaskJobController()
    job_id = "test_safety_nsfw_job"
    server._active_jobs[job_id] = {
        "session_id": job_id,
        "status": "running",
        "url": "https://portal.example/album/1",
        "progress": {"status": "Running..."},
    }
    server._job_controllers[job_id] = ctrl

    scan_id = server._duplicate_album_scanner.start()
    q = svc.subscribe_events()
    try:
        svc.toggle(True)
        assert server._qualities_cache == {}
        assert server._multi_album_preview_cache == {}
        assert timeline_omni_service._BROWSE_CACHE == {}
        assert ctrl.is_paused is True
        assert server._active_jobs[job_id]["status"] == "paused"
        assert server._duplicate_album_scanner.jobs[scan_id]["cancel"].is_set() is True

        evt = await asyncio.wait_for(q.get(), timeout=1.0)
        assert evt["enabled"] is True
        assert evt["revision"] >= 2

        # Direct SSE route body_iterator test
        from src.server.content_safety_router import stream_content_safety_events
        sse_resp = await stream_content_safety_events()
        assert sse_resp.headers.get("cache-control") == "private, no-store"
        first_chunk = await asyncio.wait_for(anext(sse_resp.body_iterator), timeout=1.0)
        first_data = json.loads(first_chunk.removeprefix("data: ").strip())
        assert first_data["type"] == "ready"
        assert first_data["enabled"] is True
        svc.toggle(False)
        second_chunk = await asyncio.wait_for(anext(sse_resp.body_iterator), timeout=1.0)
        second_data = json.loads(second_chunk.removeprefix("data: ").strip())
        assert second_data["type"] == "toggled"
        assert second_data["enabled"] is False
        await sse_resp.body_iterator.aclose()
    finally:
        svc.unsubscribe_events(q)
        server._active_jobs.pop(job_id, None)
        server._job_controllers.pop(job_id, None)
        server._duplicate_album_scanner.cancel(scan_id)
        reset_content_safety_service_for_tests(tmp_path / "cleanup.json")
