"""Backend Tests for Etapa 0 + Frente A: IMAGEX Connect Remote Control Sync."""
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


def test_heartbeat_extended_fields_and_server_ts(tmp_path: Path) -> None:
    app = FastAPI()
    app.include_router(create_music_router(tmp_path, None, lambda: False))
    client = TestClient(app, base_url="http://localhost", client=("127.0.0.1", 50000))

    r_reg = client.post(
        "/api/music/devices/register",
        json={"device_id": "dev_iphone_01", "label": "iPhone do Jardiel", "kind": "mobile"},
        headers=LOCAL_HEADERS,
    )
    assert r_reg.status_code == 200
    reg_dev = r_reg.json()["device"]
    assert isinstance(reg_dev["server_ts"], int)
    assert reg_dev["server_ts"] > 1_000_000_000_000

    r_hb = client.post(
        "/api/music/devices/heartbeat",
        json={
            "device_id": "dev_iphone_01",
            "is_playing": True,
            "current_title": "Bohemian Rhapsody",
            "current_artist": "Queen",
            "recording_id": "rec:ytm:fJ9rUzIMcZQ",
            "cover_url": "/api/music/cover/fJ9rUzIMcZQ",
            "position_sec": 45.25,
            "duration_sec": 354.0,
            "volume": 0.72,
            "muted": True,
            "shuffle": True,
            "repeat": "one",
        },
        headers=LOCAL_HEADERS,
    )
    assert r_hb.status_code == 200
    dev = r_hb.json()["device"]
    assert dev["is_playing"] is True
    assert dev["current_title"] == "Bohemian Rhapsody"
    assert dev["current_artist"] == "Queen"
    assert dev["recording_id"] == "rec:ytm:fJ9rUzIMcZQ"
    assert dev["cover_url"] == "/api/music/cover/fJ9rUzIMcZQ"
    assert dev["position_sec"] == 45.25
    assert dev["duration_sec"] == 354.0
    assert dev["volume"] == 0.72
    assert dev["muted"] is True
    assert dev["shuffle"] is True
    assert dev["repeat"] == "one"
    assert isinstance(dev["server_ts"], int)
    assert dev["server_ts"] > 1_000_000_000_000


def test_heartbeat_explicit_none_clears_fields_while_omitted_preserves(tmp_path: Path) -> None:
    app = FastAPI()
    app.include_router(create_music_router(tmp_path, None, lambda: False))
    client = TestClient(app, base_url="http://localhost", client=("127.0.0.1", 50000))

    client.post(
        "/api/music/devices/register",
        json={"device_id": "dev_clear_001", "label": "iPhone", "kind": "mobile"},
        headers=LOCAL_HEADERS,
    )

    # Populate full playback metadata
    r1 = client.post(
        "/api/music/devices/heartbeat",
        json={
            "device_id": "dev_clear_001",
            "is_playing": True,
            "current_title": "Track Old",
            "current_artist": "Artist Old",
            "recording_id": "rec:1",
            "cover_url": "/api/music/cover/1",
            "duration_sec": 210.0,
        },
        headers=LOCAL_HEADERS,
    )
    assert r1.status_code == 200
    assert r1.json()["device"]["current_title"] == "Track Old"

    # Partial heartbeat omitting current_title/artist/duration MUST preserve them
    r2 = client.post(
        "/api/music/devices/heartbeat",
        json={"device_id": "dev_clear_001", "position_sec": 55.0},
        headers=LOCAL_HEADERS,
    )
    assert r2.status_code == 200
    dev2 = r2.json()["device"]
    assert dev2["current_title"] == "Track Old"
    assert dev2["current_artist"] == "Artist Old"
    assert dev2["recording_id"] == "rec:1"
    assert dev2["cover_url"] == "/api/music/cover/1"
    assert dev2["duration_sec"] == 210.0
    assert dev2["position_sec"] == 55.0

    # Explicit None MUST clear metadata instead of keeping stale title stuck
    r3 = client.post(
        "/api/music/devices/heartbeat",
        json={
            "device_id": "dev_clear_001",
            "is_playing": False,
            "current_title": None,
            "current_artist": None,
            "duration_sec": None,
            "recording_id": None,
            "cover_url": None,
        },
        headers=LOCAL_HEADERS,
    )
    assert r3.status_code == 200
    dev3 = r3.json()["device"]
    assert dev3["is_playing"] is False
    assert dev3["current_title"] is None
    assert dev3["current_artist"] is None
    assert dev3["duration_sec"] is None
    assert dev3["recording_id"] is None
    assert dev3["cover_url"] is None


def test_remote_commands_mute_shuffle_repeat(tmp_path: Path) -> None:
    reg = MusicDeviceRegistry()
    reg.register("dev_pc_ctrl", "PC", "desktop")
    reg.register("dev_mob_play", "iPhone", "mobile")
    sub_id, q = reg.subscribe("dev_mob_play")

    deps = MusicRouterDeps(
        data=tmp_path,
        ffprobe=None,
        safe_mode_enabled=lambda: False,
        guard=lambda _r: None,
        is_loopback_request=lambda _r: True,
        owner_scope_for_request=lambda _r: "loopback:default",
        library=lambda: None,  # type: ignore[arg-type,return-value]
        engine=None,  # type: ignore[arg-type]
        save_youtube_offline_by_id=None,  # type: ignore[arg-type]
        export_local_track_by_id=None,  # type: ignore[arg-type]
    )
    app = FastAPI()
    app.include_router(create_music_devices_router(deps, reg), prefix="/api/music")
    client = TestClient(app, base_url="http://localhost", client=("127.0.0.1", 50000))

    for cmd, val in [("mute", True), ("shuffle", True), ("repeat", "all")]:
        resp = client.post(
            "/api/music/devices/dev_mob_play/command",
            json={"from_device_id": "dev_pc_ctrl", "command": cmd, "value": val},
            headers=LOCAL_HEADERS,
        )
        assert resp.status_code == 200
        assert resp.json()["command"] == cmd
        ev = q.get_nowait()
        assert ev["event"] == "remote_command"
        assert ev["data"]["command"] == cmd
        assert ev["data"]["value"] == val

    reg.unsubscribe("dev_mob_play", sub_id)


def test_lease_expiry_broadcasts_devices_changed_and_sse_sweeps(tmp_path: Path) -> None:
    now = [1000.0]
    reg = MusicDeviceRegistry(lease_seconds=45.0, clock=lambda: now[0])
    reg.register("dev_pc_watch", "PC", "desktop")
    reg.register("dev_mob_fade", "iPhone", "mobile")

    sub_id, q = reg.subscribe("dev_pc_watch")
    # Drain nothing since subscribe happens after register; advance 46s -> both expire unless PC heartbeats
    now[0] += 30.0
    reg.heartbeat("dev_pc_watch", is_playing=False)
    _ = q.get_nowait()  # heartbeat devices_changed

    now[0] += 20.0  # total 50s since dev_mob_fade registered -> expired
    expired = reg.prune_expired()
    assert expired == ["dev_mob_fade"]

    ev = q.get_nowait()
    assert ev["event"] == "devices_changed"
    remaining_ids = [d["device_id"] for d in ev["data"]["devices"]]
    assert remaining_ids == ["dev_pc_watch"]
    reg.unsubscribe("dev_pc_watch", sub_id)

    # Also verify SSE loop triggers periodic prune_expired() without new heartbeats
    reg.register("dev_mob_sse", "iPad", "tablet")
    deps = MusicRouterDeps(
        data=tmp_path,
        ffprobe=None,
        safe_mode_enabled=lambda: False,
        guard=lambda _r: None,
        is_loopback_request=lambda _r: True,
        owner_scope_for_request=lambda _r: "loopback:default",
        library=lambda: None,  # type: ignore[arg-type,return-value]
        engine=None,  # type: ignore[arg-type]
        save_youtube_offline_by_id=None,  # type: ignore[arg-type]
        export_local_track_by_id=None,  # type: ignore[arg-type]
    )
    app = FastAPI()
    app.include_router(
        create_music_devices_router(deps, reg, sse_poll_interval_sec=0.05, max_sse_idle_ticks=12),
        prefix="/api/music",
    )
    client = TestClient(app, base_url="http://localhost", client=("127.0.0.1", 50000))

    # Expire dev_mob_sse right before SSE stream runs idle ticks
    now[0] += 46.0
    with client.stream("GET", "/api/music/devices/events?device_id=dev_pc_watch") as resp:
        assert resp.status_code == 200
        body = "".join(resp.iter_text())
    assert "event: connected" in body
    assert reg.list_devices() == []


def test_heartbeat_sanitizes_unsafe_or_local_cover_url() -> None:
    from src.server.music_devices_service import MusicDeviceRegistry

    reg = MusicDeviceRegistry()
    reg.register("dev_sec_0001", "iPhone", "mobile")

    for bad in [
        "javascript:alert(1)",
        "data:text/html,<script>alert(1)</script>",
        "blob:http://localhost/123",
        "idb-cover:track-1",
        "http://evil.example/cover.jpg",
    ]:
        rec = reg.heartbeat("dev_sec_0001", cover_url=bad)
        assert rec is not None
        assert rec["cover_url"] is None, f"Should have rejected {bad}"

    for good in [
        "/api/music/metadata/covers/abc.jpg",
        "https://lh3.googleusercontent.com/cover=w600-h600",
    ]:
        rec = reg.heartbeat("dev_sec_0001", cover_url=good)
        assert rec is not None
        assert rec["cover_url"] == good
