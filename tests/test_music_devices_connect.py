"""Phase 12 (U8) Backend Tests: IMAGEX Connect LAN Device Registry, Handoff & SSE Safe Mode."""
from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.server.music_catalog_router import MusicRouterDeps
from src.server.music_devices_router import create_music_devices_router
from src.server.music_devices_service import MusicDeviceRegistry
from src.server.music_router import create_music_router

LOCAL_HEADERS = {"origin": "http://localhost"}


def test_device_registry_lease_45s_and_safe_mode_purge() -> None:
    now = [100.0]
    reg = MusicDeviceRegistry(lease_seconds=45.0, clock=lambda: now[0])

    reg.register("dev_desktop_01", "PC Sala", "desktop")
    reg.register("dev_phone_01", "iPhone", "mobile")
    assert len(reg.list_devices()) == 2

    # Advance 30s -> still alive; heartbeat refreshes desktop
    now[0] += 30.0
    reg.heartbeat("dev_desktop_01", is_playing=True, current_title="Track A", position_sec=12.5)
    assert len(reg.list_devices()) == 2

    # Advance 20s (total 50s since phone registered) -> phone expires, desktop stays
    now[0] += 20.0
    active = reg.list_devices()
    assert len(active) == 1
    assert active[0]["device_id"] == "dev_desktop_01"
    assert active[0]["is_playing"] is True

    # Safe Mode purge wipes RAM and notifies subscribers
    sub_id, q = reg.subscribe("dev_desktop_01")
    purged = reg.purge_for_safe_mode()
    assert purged == 1
    assert reg.list_devices() == []
    ev = q.get_nowait()
    assert ev["event"] == "safe_mode_revoke"
    reg.unsubscribe("dev_desktop_01", sub_id)


def test_devices_router_register_handoff_cap_200_and_command(tmp_path: Path) -> None:
    app = FastAPI()
    app.include_router(create_music_router(tmp_path, None, lambda: False))
    client = TestClient(app, base_url="http://localhost", client=("127.0.0.1", 50000))

    r1 = client.post(
        "/api/music/devices/register",
        json={"device_id": "dev_pc_0001", "label": "Desktop PC", "kind": "desktop"},
        headers=LOCAL_HEADERS,
    )
    assert r1.status_code == 200
    assert r1.json()["device"]["label"] == "Desktop PC"

    r2 = client.post(
        "/api/music/devices/register",
        json={"device_id": "dev_mob_001", "label": "Celular", "kind": "mobile"},
        headers=LOCAL_HEADERS,
    )
    assert r2.status_code == 200

    # Handoff with 201 items must be rejected (422)
    too_many = [{"entry_id": f"e{i}", "title": f"Song {i}"} for i in range(201)]
    r_bad = client.post(
        "/api/music/devices/dev_pc_0001/handoff",
        json={
            "from_device_id": "dev_mob_001",
            "handoff_id": "ho_001",
            "queue": too_many,
        },
        headers=LOCAL_HEADERS,
    )
    assert r_bad.status_code == 422

    # Valid handoff succeeds
    r_ok = client.post(
        "/api/music/devices/dev_pc_0001/handoff",
        json={
            "from_device_id": "dev_mob_001",
            "handoff_id": "ho_002",
            "position_sec": 42.0,
            "is_playing": True,
            "queue": [{"entry_id": "e1", "title": "Song 1"}],
        },
        headers=LOCAL_HEADERS,
    )
    assert r_ok.status_code == 200
    assert r_ok.json()["accepted"] is True

    # Remote command succeeds
    r_cmd = client.post(
        "/api/music/devices/dev_pc_0001/command",
        json={"from_device_id": "dev_mob_001", "command": "pause"},
        headers=LOCAL_HEADERS,
    )
    assert r_cmd.status_code == 200
    assert r_cmd.json()["command"] == "pause"


def test_devices_sse_headers_and_safe_mode_revoke(tmp_path: Path) -> None:
    safe_flag = [False]
    reg = MusicDeviceRegistry()
    reg.register("dev_sse_001", "Notebook", "desktop")

    def _guard(_req: Any) -> None:
        return None

    deps = MusicRouterDeps(
        data=tmp_path,
        ffprobe=None,
        safe_mode_enabled=lambda: safe_flag[0],
        guard=_guard,
        is_loopback_request=lambda _r: True,
        owner_scope_for_request=lambda _r: "loopback:default",
        library=lambda: None,  # type: ignore[arg-type,return-value]
        engine=None,  # type: ignore[arg-type]
        save_youtube_offline_by_id=None,  # type: ignore[arg-type]
        export_local_track_by_id=None,  # type: ignore[arg-type]
    )
    app = FastAPI()
    app.include_router(
        create_music_devices_router(deps, reg, sse_poll_interval_sec=0.05, max_sse_idle_ticks=3),
        prefix="/api/music",
    )
    client = TestClient(app, base_url="http://localhost", client=("127.0.0.1", 50000))

    # Pre-queue safe mode activation after connect
    def _flip_after_first() -> bool:
        if not safe_flag[0]:
            safe_flag[0] = True
            return False
        return True

    deps.safe_mode_enabled = _flip_after_first  # type: ignore[misc]
    with client.stream("GET", "/api/music/devices/events?device_id=dev_sse_001") as resp:
        assert resp.status_code == 200
        assert resp.headers.get("cache-control") == "no-cache"
        assert resp.headers.get("x-accel-buffering") == "no"
        body = "".join(resp.iter_text())
    assert "event: connected" in body
    assert "event: safe_mode_revoke" in body
    assert reg.list_devices() == []


def test_device_sse_connected_flag_and_handoff_delivered_subscribers(tmp_path: Path) -> None:
    reg = MusicDeviceRegistry()
    reg.register("dev_pc_0001", "Windows PC", "desktop")
    reg.register("dev_iphone_1", "iPhone", "mobile")

    # Neither device has an SSE subscriber yet -> sse_connected is False and delivered_subscribers is 0
    devices_before = {d["device_id"]: d for d in reg.list_devices()}
    assert devices_before["dev_iphone_1"]["sse_connected"] is False
    assert devices_before["dev_iphone_1"]["active_subscribers"] == 0

    ok, delivered = reg.send_handoff(
        "dev_iphone_1",
        "dev_pc_0001",
        {"handoff_id": "ho_no_sse", "queue": [{"entry_id": "e1", "title": "Song"}]},
    )
    assert ok is True
    assert delivered == 0

    # Subscribe PC and iPhone -> sse_connected flips to True and devices_changed is broadcast
    pc_sub, pc_q = reg.subscribe("dev_pc_0001")
    iphone_sub, iphone_q = reg.subscribe("dev_iphone_1")

    devices_after = {d["device_id"]: d for d in reg.list_devices()}
    assert devices_after["dev_iphone_1"]["sse_connected"] is True
    assert devices_after["dev_iphone_1"]["active_subscribers"] == 1

    # PC received devices_changed when iPhone subscribed
    ev = pc_q.get_nowait()
    assert ev["event"] == "devices_changed"

    # Handoff now delivers to 1 subscriber
    ok2, delivered2 = reg.send_handoff(
        "dev_iphone_1",
        "dev_pc_0001",
        {"handoff_id": "ho_with_sse", "queue": [{"entry_id": "e1", "title": "Song"}]},
    )
    assert ok2 is True
    assert delivered2 == 1

    # Unsubscribe iPhone -> sse_connected flips back to False
    reg.unsubscribe("dev_iphone_1", iphone_sub)
    devices_unsub = {d["device_id"]: d for d in reg.list_devices()}
    assert devices_unsub["dev_iphone_1"]["sse_connected"] is False
    assert devices_unsub["dev_iphone_1"]["active_subscribers"] == 0
    reg.unsubscribe("dev_pc_0001", pc_sub)
