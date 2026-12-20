import base64
from pathlib import Path
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.server.notifications_service import NotificationsService
from src.server.notifications_router import create_notifications_router


def _valid_push_keys():
    priv = ec.generate_private_key(ec.SECP256R1())
    pub = priv.public_key().public_bytes(
        encoding=serialization.Encoding.X962,
        format=serialization.PublicFormat.UncompressedPoint,
    )
    return {
        "p256dh": base64.urlsafe_b64encode(pub).rstrip(b"=").decode(),
        "auth": base64.urlsafe_b64encode(b"0123456789abcdef").rstrip(b"=").decode(),
    }


def _make_client(tmp_path: Path):
    svc = NotificationsService(data_dir=tmp_path)
    app = FastAPI()
    app.include_router(create_notifications_router(service=svc, current_version="5.9.0"))
    return TestClient(app), svc


def test_config_roundtrip_and_independent_toggles(tmp_path: Path):
    client, _ = _make_client(tmp_path)
    r = client.get("/api/notifications/config")
    assert r.status_code == 200
    assert r.json()["announcementsEnabled"] is True
    assert r.json()["creatorWatchEnabled"] is False

    r2 = client.put(
        "/api/notifications/config",
        json={
            "announcementsEnabled": False,
            "creatorWatchEnabled": True,
            "creatorWatchIntervalMinutes": 15,
        },
    )
    assert r2.status_code == 200
    body = r2.json()
    assert body["announcementsEnabled"] is False
    assert body["creatorWatchEnabled"] is True
    assert body["creatorWatchIntervalMinutes"] == 15

    bad = client.put("/api/notifications/config", json={"creatorWatchIntervalMinutes": 7})
    assert bad.status_code == 400


def test_vapid_key_and_subscription_lifecycle(tmp_path: Path):
    client, _ = _make_client(tmp_path)
    key_res = client.get("/api/notifications/vapid-public-key")
    assert key_res.status_code == 200
    assert len(key_res.json()["publicKey"]) > 40

    sub = {"endpoint": "https://push.example/dev1", "keys": _valid_push_keys()}
    assert (
        client.post(
            "/api/notifications/subscriptions",
            json={"subscription": sub, "deviceLabel": "Android Chrome"},
        ).status_code
        == 200
    )
    subs = client.get("/api/notifications/subscriptions").json()["subscriptions"]
    assert len(subs) == 1
    assert subs[0]["deviceLabel"] == "Android Chrome"

    bad_keys = client.post(
        "/api/notifications/subscriptions",
        json={"subscription": {"endpoint": "https://push.example/dev2", "keys": {"p256dh": "abc", "auth": "def"}}},
    )
    assert bad_keys.status_code == 400

    bad_url = client.post(
        "/api/notifications/subscriptions",
        json={"subscription": {"endpoint": "https://", "keys": _valid_push_keys()}},
    )
    assert bad_url.status_code == 400

    assert (
        client.request(
            "DELETE",
            "/api/notifications/subscriptions",
            json={"endpoint": "https://push.example/dev1"},
        ).status_code
        == 200
    )
    assert client.get("/api/notifications/subscriptions").json()["subscriptions"] == []


def test_feed_mark_read_dismiss_and_creator_mute(tmp_path: Path):
    client, svc = _make_client(tmp_path)
    item = svc.add_notification({"title": "Note", "message": "Body", "category": "announcement"}, dispatch_push=False)
    feed = client.get("/api/notifications/feed").json()["notifications"]
    assert len(feed) == 1 and feed[0]["isRead"] is False

    assert client.post("/api/notifications/mark-read").status_code == 200
    assert client.get("/api/notifications/feed").json()["notifications"][0]["isRead"] is True

    mute_res = client.post(
        "/api/notifications/creators/mute",
        json={"creatorUrl": "https://portal.example/artist", "muted": True},
    )
    assert mute_res.status_code == 200
    assert "https://portal.example/artist" in mute_res.json()["mutedCreators"]

    assert client.delete(f"/api/notifications/feed/{item['id']}").status_code == 200
    assert client.get("/api/notifications/feed").json()["notifications"] == []

    # Clear all endpoint empties multiple feed items at once
    svc.add_notification({"id": "bulk-1", "title": "One", "message": "A", "category": "announcement"})
    svc.add_notification({"id": "bulk-2", "title": "Two", "message": "B", "category": "local"})
    clear_res = client.delete("/api/notifications/feed")
    assert clear_res.status_code == 200
    assert clear_res.json() == {"ok": True, "removed": 2}
    assert client.get("/api/notifications/feed").json()["notifications"] == []
