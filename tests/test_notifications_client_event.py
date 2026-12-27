"""Tests for POST /api/notifications/dispatch-client-event and discreet tag handling."""

from __future__ import annotations

import base64
from pathlib import Path
from types import SimpleNamespace

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.server import notifications_service as ns_mod
from src.server.notifications_router import create_notifications_router
from src.server.notifications_service import NotificationsService
from src.server.push_dispatchers import PushResult, build_external_push_payload


def _valid_push_keys() -> dict[str, str]:
    priv = ec.generate_private_key(ec.SECP256R1())
    pub = priv.public_key().public_bytes(
        encoding=serialization.Encoding.X962,
        format=serialization.PublicFormat.UncompressedPoint,
    )
    return {
        "p256dh": base64.urlsafe_b64encode(pub).rstrip(b"=").decode(),
        "auth": base64.urlsafe_b64encode(b"0123456789abcdef").rstrip(b"=").decode(),
    }


def _make_app(tmp_path: Path):
    svc = NotificationsService(data_dir=tmp_path)
    app = FastAPI()
    app.include_router(create_notifications_router(service=svc, current_version="6.5.0"))
    return TestClient(app), svc


def _install_channel_spies(monkeypatch, *, desktop_ok: bool = True):
    web_calls: list[dict] = []
    ntfy_calls: list[dict] = []
    desktop_calls: list[tuple[str, str]] = []

    async def fake_send_web_push(sub, payload, vapid, client=None):
        web_calls.append({"sub": sub, "payload": dict(payload)})
        return PushResult(ok=True, status_code=201)

    async def fake_send_ntfy(server_url, topic, title, body, token=None, client=None):
        ntfy_calls.append(
            {
                "server_url": server_url,
                "topic": topic,
                "title": title,
                "body": body,
                "token": token,
            }
        )
        return PushResult(ok=True, status_code=200)

    def fake_desktop_notify(title: str, body: str) -> bool:
        desktop_calls.append((title, body))
        return desktop_ok

    monkeypatch.setattr(ns_mod, "send_web_push", fake_send_web_push)
    monkeypatch.setattr(ns_mod, "send_ntfy", fake_send_ntfy)
    monkeypatch.setattr(
        ns_mod,
        "get_desktop_background_service",
        lambda: SimpleNamespace(send_desktop_notification=fake_desktop_notify),
    )
    return web_calls, ntfy_calls, desktop_calls


def test_build_external_push_payload_tag_behavior():
    # Non-discreet preserves explicit non-empty tag
    payload = build_external_push_payload(
        {
            "id": "entry-1",
            "title": "Playlist ready",
            "message": "3 videos saved offline",
            "category": "local",
            "tag": "imagex-playlist-offline-abc123",
            "linkViewId": "profile-hub",
        },
        discreet=False,
        language="en-US",
    )
    assert payload["title"] == "Playlist ready"
    assert payload["body"] == "3 videos saved offline"
    assert payload["tag"] == "imagex-playlist-offline-abc123"
    assert payload["url"] == "/#/profile-hub"

    # Blank tag falls back to id
    fallback_payload = build_external_push_payload(
        {
            "id": "entry-2",
            "title": "Update",
            "message": "Details",
            "category": "update",
            "tag": "   ",
        },
        discreet=False,
        language="en-US",
    )
    assert fallback_payload["tag"] == "entry-2"

    # Discreet mode redacts title, body, and tag so sensitive metadata never leaks
    discreet_payload = build_external_push_payload(
        {
            "id": "entry-3",
            "title": "Secret Creator Post",
            "message": "Private details here",
            "category": "creator",
            "tag": "creator-secret-name-99",
            "creatorUrl": "https://secret.example/alice",
        },
        discreet=True,
        language="en-US",
    )
    assert discreet_payload == {
        "title": "ImageX",
        "body": "New update available",
        "tag": "imagex-creator",
        "url": "/#/timeline-preview",
    }
    assert "Secret" not in str(discreet_payload)
    assert "alice" not in str(discreet_payload)


def test_dispatch_client_event_sends_web_push_ntfy_and_desktop(tmp_path: Path, monkeypatch):
    client, svc = _make_app(tmp_path)
    monkeypatch.setattr(svc, "_is_safe_mode_locked", lambda override=None: False)
    monkeypatch.setattr(svc, "_is_music_safe_mode_locked", lambda safe_mode_enabled=None: False)
    web_calls, ntfy_calls, desktop_calls = _install_channel_spies(monkeypatch)

    svc.add_subscription(
        {"endpoint": "https://push.example/ios-device", "keys": _valid_push_keys()},
        device_label="iPhone",
    )
    svc.update_config(
        {
            "ntfyEnabled": True,
            "ntfyServerUrl": "https://ntfy.sh",
            "ntfyTopic": "imagex-test-topic",
            "ntfyToken": "tok-123",
            "discreetLockScreen": False,
            "language": "en-US",
        }
    )

    resp = client.post(
        "/api/notifications/dispatch-client-event",
        json={
            "title": "Offline playlist finished",
            "message": "5 videos downloaded successfully.",
            "type": "success",
            "category": "local",
            "tag": "imagex-playlist-offline-42",
            "linkViewId": "profile-hub",
            "isNsfw": False,
            "persistFeed": False,
            "channel": "all",
        },
    )
    assert resp.status_code == 200
    assert resp.json() == {
        "ok": True,
        "webPushSent": 1,
        "webPushPruned": 0,
        "ntfySent": True,
        "desktopOsSent": True,
        "errors": [],
    }

    assert len(web_calls) == 1
    assert web_calls[0]["payload"] == {
        "title": "Offline playlist finished",
        "body": "5 videos downloaded successfully.",
        "tag": "imagex-playlist-offline-42",
        "url": "/#/profile-hub",
        "badgeCount": 0,
    }

    assert len(ntfy_calls) == 1
    assert ntfy_calls[0] == {
        "server_url": "https://ntfy.sh",
        "topic": "imagex-test-topic",
        "title": "Offline playlist finished",
        "body": "5 videos downloaded successfully.",
        "token": "tok-123",
    }
    assert desktop_calls == [("Offline playlist finished", "5 videos downloaded successfully.")]
    # persistFeed=False leaves feed untouched
    assert svc.get_feed(safe_mode_enabled=False) == []


def test_dispatch_client_event_safe_mode_blocks_nsfw_and_music(tmp_path: Path, monkeypatch):
    client, svc = _make_app(tmp_path)
    web_calls, ntfy_calls, desktop_calls = _install_channel_spies(monkeypatch)
    svc.add_subscription(
        {"endpoint": "https://push.example/ios-device", "keys": _valid_push_keys()},
        device_label="iPhone",
    )
    svc.update_config({"ntfyEnabled": True, "ntfyTopic": "imagex-safe-test"})

    # Case 1: Safe Mode blocks isNsfw=True and does not persist to feed
    monkeypatch.setattr(svc, "_is_safe_mode_locked", lambda override=None: True)
    monkeypatch.setattr(svc, "_is_music_safe_mode_locked", lambda safe_mode_enabled=None: False)

    res_nsfw = client.post(
        "/api/notifications/dispatch-client-event",
        json={
            "title": "NSFW Download Complete",
            "message": "Hidden item",
            "category": "creator",
            "isNsfw": True,
            "persistFeed": True,
            "channel": "all",
        },
    )
    assert res_nsfw.status_code == 200
    assert res_nsfw.json() == {
        "ok": True,
        "webPushSent": 0,
        "webPushPruned": 0,
        "ntfySent": False,
        "desktopOsSent": False,
        "skipped": "safe_mode",
    }
    assert web_calls == []
    assert ntfy_calls == []
    assert desktop_calls == []
    assert svc.get_feed(safe_mode_enabled=False) == []

    # Case 2: Music Safe Mode blocks category="music" and does not persist to feed
    monkeypatch.setattr(svc, "_is_safe_mode_locked", lambda override=None: False)
    monkeypatch.setattr(svc, "_is_music_safe_mode_locked", lambda safe_mode_enabled=None: True)

    res_music = client.post(
        "/api/notifications/dispatch-client-event",
        json={
            "title": "Album Ready",
            "message": "12 tracks cached",
            "category": "music",
            "isNsfw": False,
            "persistFeed": True,
            "channel": "all",
        },
    )
    assert res_music.status_code == 200
    assert res_music.json() == {
        "ok": True,
        "webPushSent": 0,
        "webPushPruned": 0,
        "ntfySent": False,
        "desktopOsSent": False,
        "skipped": "safe_mode",
    }
    assert web_calls == []
    assert ntfy_calls == []
    assert desktop_calls == []
    assert svc.get_feed(safe_mode_enabled=False) == []


def test_dispatch_client_event_discreet_lock_screen_redacts_payload(tmp_path: Path, monkeypatch):
    client, svc = _make_app(tmp_path)
    monkeypatch.setattr(svc, "_is_safe_mode_locked", lambda override=None: False)
    monkeypatch.setattr(svc, "_is_music_safe_mode_locked", lambda safe_mode_enabled=None: False)
    web_calls, ntfy_calls, desktop_calls = _install_channel_spies(monkeypatch)

    svc.add_subscription(
        {"endpoint": "https://push.example/ios-device", "keys": _valid_push_keys()},
        device_label="iPhone",
    )
    svc.update_config(
        {
            "ntfyEnabled": True,
            "ntfyTopic": "imagex-discreet",
            "discreetLockScreen": True,
            "language": "pt-BR",
        }
    )

    resp = client.post(
        "/api/notifications/dispatch-client-event",
        json={
            "title": "Sensível: Playlist Privada",
            "message": "Criador confidencial salvou 4 vídeos",
            "type": "info",
            "category": "creator",
            "tag": "private-creator-tag-99",
            "isNsfw": False,
            "persistFeed": False,
            "channel": "all",
        },
    )
    assert resp.status_code == 200
    assert resp.json()["webPushSent"] == 1
    assert resp.json()["ntfySent"] is True
    assert resp.json()["desktopOsSent"] is True

    wp_payload = web_calls[0]["payload"]
    assert wp_payload == {
        "title": "ImageX",
        "body": "Nova atualização disponível",
        "tag": "imagex-creator",
        "url": "/#/timeline-preview",
    }
    assert ntfy_calls[0]["title"] == "ImageX"
    assert ntfy_calls[0]["body"] == "Nova atualização disponível"
    assert desktop_calls == [("ImageX", "Nova atualização disponível")]
    combined = f"{wp_payload} {ntfy_calls[0]} {desktop_calls}"
    assert "Sensível" not in combined
    assert "confidencial" not in combined
    assert "private-creator-tag-99" not in combined


def test_send_test_notification_desktop_os_and_all(tmp_path: Path, monkeypatch):
    client, svc = _make_app(tmp_path)
    monkeypatch.setattr(svc, "_is_safe_mode_locked", lambda override=None: False)
    monkeypatch.setattr(svc, "_is_music_safe_mode_locked", lambda safe_mode_enabled=None: False)
    web_calls, ntfy_calls, desktop_calls = _install_channel_spies(monkeypatch)

    resp_desktop = client.post("/api/notifications/test", json={"channel": "desktop_os"})
    assert resp_desktop.status_code == 200
    body_desktop = resp_desktop.json()
    assert body_desktop["ok"] is True
    assert body_desktop["desktopOsSent"] is True
    assert body_desktop["webPushSent"] == 0
    assert body_desktop["ntfySent"] is False
    assert len(desktop_calls) == 1
    assert desktop_calls[0][0] == "ImageX Test Alert"
    assert web_calls == []
    assert ntfy_calls == []

    resp_all = client.post("/api/notifications/test", json={"channel": "all"})
    assert resp_all.status_code == 200
    body_all = resp_all.json()
    assert body_all["ok"] is True
    assert body_all["desktopOsSent"] is True
    assert len(desktop_calls) == 2
    assert desktop_calls[1][0] == "ImageX Test Alert"


def test_dispatch_client_event_safe_mode_enabled_also_redacts_non_nsfw(tmp_path: Path, monkeypatch):
    client, svc = _make_app(tmp_path)
    monkeypatch.setattr(svc, "_is_safe_mode_locked", lambda override=None: True)
    monkeypatch.setattr(svc, "_is_music_safe_mode_locked", lambda safe_mode_enabled=None: False)
    web_calls, ntfy_calls, _ = _install_channel_spies(monkeypatch)

    svc.add_subscription(
        {"endpoint": "https://push.example/ios-device", "keys": _valid_push_keys()},
        device_label="iPhone",
    )
    svc.update_config(
        {
            "ntfyEnabled": True,
            "ntfyTopic": "imagex-locked",
            "discreetLockScreen": False,
            "language": "en-US",
        }
    )

    resp = client.post(
        "/api/notifications/dispatch-client-event",
        json={
            "title": "Private Download Title",
            "message": "Should be redacted while Safe Mode is on",
            "category": "local",
            "tag": "sensitive-local-tag",
            "isNsfw": False,
            "channel": "all",
        },
    )
    assert resp.status_code == 200
    assert web_calls[0]["payload"]["title"] == "ImageX"
    assert web_calls[0]["payload"]["body"] == "New notification in ImageX"
    assert web_calls[0]["payload"]["tag"] == "imagex-local"
    assert ntfy_calls[0]["title"] == "ImageX"
    assert ntfy_calls[0]["body"] == "New notification in ImageX"


def test_dispatch_client_event_persist_feed_and_channel_selection(tmp_path: Path, monkeypatch):
    client, svc = _make_app(tmp_path)
    monkeypatch.setattr(svc, "_is_safe_mode_locked", lambda override=None: False)
    monkeypatch.setattr(svc, "_is_music_safe_mode_locked", lambda safe_mode_enabled=None: False)
    web_calls, ntfy_calls, desktop_calls = _install_channel_spies(monkeypatch)

    svc.add_subscription(
        {"endpoint": "https://push.example/ios-device", "keys": _valid_push_keys()},
        device_label="iPhone",
    )
    svc.update_config({"ntfyEnabled": False, "ntfyTopic": "imagex-direct"})

    resp_persist = client.post(
        "/api/notifications/dispatch-client-event",
        json={
            "title": "Saved item",
            "message": "Persisted in synced feed",
            "type": "warning",
            "category": "update",
            "tag": "imagex-sync-1",
            "linkViewId": "settings",
            "persistFeed": True,
            "channel": "web_push",
        },
    )
    assert resp_persist.status_code == 200
    assert resp_persist.json()["webPushSent"] == 1
    assert resp_persist.json()["ntfySent"] is False
    assert resp_persist.json()["desktopOsSent"] is False
    assert len(web_calls) == 1
    assert web_calls[0]["payload"]["tag"] == "imagex-sync-1"
    assert ntfy_calls == []
    assert desktop_calls == []

    feed = svc.get_feed(safe_mode_enabled=False)
    assert len(feed) == 1
    assert feed[0]["title"] == "Saved item"
    assert feed[0]["message"] == "Persisted in synced feed"
    assert feed[0]["type"] == "warning"
    assert feed[0]["category"] == "update"
    assert feed[0]["tag"] == "imagex-sync-1"
    assert feed[0]["linkViewId"] == "settings"

    # Explicit ntfy channel dispatches even when ntfyEnabled is False (matches dispatch_to_channels)
    resp_ntfy = client.post(
        "/api/notifications/dispatch-client-event",
        json={
            "title": "Direct ntfy",
            "message": "No feed entry",
            "persistFeed": False,
            "channel": "ntfy",
        },
    )
    assert resp_ntfy.status_code == 200
    assert resp_ntfy.json()["ntfySent"] is True
    assert len(ntfy_calls) == 1
    assert len(web_calls) == 1
    assert len(svc.get_feed(safe_mode_enabled=False)) == 1


def test_dispatch_client_event_validation_errors(tmp_path: Path):
    client, _ = _make_app(tmp_path)
    assert client.post("/api/notifications/dispatch-client-event", json={"title": ""}).status_code == 422
    assert client.post("/api/notifications/dispatch-client-event", json={"title": "   "}).status_code == 422
    assert (
        client.post(
            "/api/notifications/dispatch-client-event",
            json={"title": "Ok", "type": "critical"},
        ).status_code
        == 422
    )
    assert (
        client.post(
            "/api/notifications/dispatch-client-event",
            json={"title": "Ok", "category": "unknown"},
        ).status_code
        == 422
    )
    assert (
        client.post(
            "/api/notifications/dispatch-client-event",
            json={"title": "Ok", "channel": "sms"},
        ).status_code
        == 422
    )
