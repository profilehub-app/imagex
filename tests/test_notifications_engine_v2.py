"""Tests for IMAGEX Notification Engine v2 core store, SSE broker, health, and push payloads."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
import sqlite3
import threading
import time

from fastapi import FastAPI
from fastapi.testclient import TestClient
import httpx
import pytest

from src.server import notifications_router as nr_mod
from src.server.notifications_router import create_notifications_router
from src.server.notifications_service import NotificationsService
from src.server.notifications_store import NotificationsStore
from src.server.push_dispatchers import build_external_push_payload


def _make_app(tmp_path: Path):
    svc = NotificationsService(data_dir=tmp_path)
    app = FastAPI()
    app.include_router(create_notifications_router(service=svc, current_version="6.6.0"))
    return app, svc


def test_store_wal_crud_and_health_summary(tmp_path: Path):
    store = NotificationsStore(tmp_path)
    assert store.db_path == tmp_path / "notifications.sqlite3"
    assert store.db_path.exists()

    conn = sqlite3.connect(str(store.db_path))
    try:
        mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
    finally:
        conn.close()
    assert str(mode).lower() == "wal"

    created = store.upsert_target(
        "creator:yt:abc",
        kind="creator",
        url_or_id="https://www.youtube.com/channel/UC123",
        display_name="Demo Channel",
        source="youtube",
        etag='"etag-1"',
        last_checked_at="2026-12-25T10:00:00+00:00",
    )
    assert created["target_key"] == "creator:yt:abc"
    assert created["etag"] == '"etag-1"'
    assert created["error_streak"] == 0

    # Partial update preserves existing fields
    updated = store.upsert_target(
        "creator:yt:abc",
        error_streak=2,
        last_error="HTTP 429",
    )
    assert updated["display_name"] == "Demo Channel"
    assert updated["etag"] == '"etag-1"'
    assert updated["error_streak"] == 2
    assert updated["last_error"] == "HTTP 429"

    store.upsert_target(
        "music:artist:1",
        kind="music",
        url_or_id="artist-1",
        display_name="Synth Artist",
        source="ytmusic",
        last_checked_at="2026-12-25T11:00:00+00:00",
    )

    assert store.get_target("creator:yt:abc")["error_streak"] == 2
    assert len(store.list_targets()) == 2
    assert [t["target_key"] for t in store.list_targets(kind="music")] == ["music:artist:1"]

    inserted = store.mark_seen_batch(
        "creator:yt:abc",
        [("vid-1", "2026-12-25T09:00:00+00:00"), ("vid-2", None)],
    )
    assert inserted == 2
    assert store.mark_seen_batch("creator:yt:abc", [("vid-1", None), ("vid-3", None)]) == 1
    assert store.has_seen("creator:yt:abc", "vid-1") is True
    assert store.has_seen("creator:yt:abc", "vid-999") is False
    assert store.count_seen("creator:yt:abc") == 3

    summary = store.get_health_summary()
    assert summary["totalTargets"] == 2
    assert summary["byKind"] == {"creator": 1, "music": 1}
    assert summary["failingTargets"] == 1
    assert summary["totalSeenItems"] == 3
    assert summary["lastCheckedAt"] == "2026-12-25T11:00:00+00:00"


def test_store_auto_migrates_legacy_baselines_once(tmp_path: Path):
    legacy_state = {
        "feed": [],
        "subscriptions": [],
        "creatorWatchBaselines": {
            "https://portal.example/alice": json.dumps(["post-1", "post-2"]),
            "https://portal.example/bob": "single-post-9",
        },
        "musicWatchBaselines": {
            "podcast:feed-42": "ep-100",
        },
    }
    (tmp_path / "notifications_state.json").write_text(
        json.dumps(legacy_state),
        encoding="utf-8",
    )

    svc = NotificationsService(data_dir=tmp_path)
    # NotificationsService startup runs deduplicate_watch_targets() (INV-028),
    # canonicalizing URL-backed creator keys with the `creator:` prefix while
    # leaving opaque IDs (e.g. `podcast:feed-42`) untouched.
    assert svc.store.has_seen("creator:https://portal.example/alice", "post-1") is True
    assert svc.store.has_seen("creator:https://portal.example/alice", "post-2") is True
    assert svc.store.has_seen("creator:https://portal.example/bob", "single-post-9") is True
    assert svc.store.has_seen("podcast:feed-42", "ep-100") is True
    assert svc.store.count_seen("creator:https://portal.example/alice") == 2

    # Second init is a no-op (one-time migration)
    store2 = NotificationsStore(tmp_path / "notifications.sqlite3")
    assert store2.migrate_legacy_baselines() == 0
    assert store2.count_seen("creator:https://portal.example/alice") == 2


def test_service_cadence_wakeup_fields_and_health(tmp_path: Path):
    svc = NotificationsService(data_dir=tmp_path)
    cfg = svc.get_config(safe_mode_enabled=False)
    assert cfg["watchCadenceSeconds"] == 1800
    assert cfg["creatorWatchIntervalMinutes"] == 30

    wakeups: list[str] = []
    svc.register_wakeup_callback(lambda reason: wakeups.append(reason))

    updated = svc.update_config(
        {
            "creatorWatchEnabled": True,
            "watchCadenceSeconds": 90,
            "musicReleasesEnabled": True,
            "musicPodcastsEnabled": True,
            "ntfyEnabled": True,
            "ntfyTopic": "imagex-v2",
        }
    )
    assert updated["watchCadenceSeconds"] == 90
    assert updated["creatorWatchIntervalMinutes"] == 30
    assert wakeups == ["config_updated"]

    with pytest.raises(ValueError):
        svc.update_config({"watchCadenceSeconds": 30})
    with pytest.raises(ValueError):
        svc.update_config({"watchCadenceSeconds": 3600})

    svc.toggle_creator_muted("https://portal.example/alice", True)
    assert wakeups == ["config_updated", "creator_muted_toggled"]

    stored = svc.add_notification(
        {
            "id": "rich-1",
            "title": "Creator",
            "message": "New video",
            "category": "creator",
            "watchUrl": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "thumbnailUrl": "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
            "publishedAt": "2026-12-25T12:00:00+00:00",
            "musicRoute": "#/music-lab?screen=release&id=1",
            "creatorUrl": "https://www.youtube.com/channel/UC123",
            "linkViewId": "profile-hub",
            "linkAlbumId": "alb-7",
            "tag": "creator-tag-1",
            "i18nKey": "notif.creator.new",
            "i18nParams": {"count": 1},
        }
    )
    assert stored["watchUrl"] == "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
    assert stored["thumbnailUrl"] == "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg"
    assert stored["publishedAt"] == "2026-12-25T12:00:00+00:00"
    assert stored["musicRoute"] == "#/music-lab?screen=release&id=1"
    assert stored["linkAlbumId"] == "alb-7"
    assert stored["i18nKey"] == "notif.creator.new"
    assert stored["i18nParams"] == {"count": 1}

    health = svc.get_health()
    assert health["creatorWatchEnabled"] is True
    assert health["musicReleasesEnabled"] is True
    assert health["musicPodcastsEnabled"] is True
    assert health["watchCadenceSeconds"] == 90
    assert health["activeSubscriptions"] == 0
    assert health["ntfyConfigured"] is True
    assert isinstance(health["targets"], dict)
    assert health["targets"]["totalTargets"] == 0


@pytest.mark.asyncio
async def test_service_sse_pubsub_and_thread_safe_broadcast(tmp_path: Path):
    svc = NotificationsService(data_dir=tmp_path)
    q = svc.subscribe_sse()
    try:
        # Publish from a separate sync thread to verify loop.call_soon_threadsafe
        def _worker():
            svc.add_notification({"id": "t-1", "title": "Threaded", "message": "Hello"})

        thread = threading.Thread(target=_worker)
        thread.start()
        thread.join(timeout=5)

        evt1 = await asyncio.wait_for(q.get(), timeout=2.0)
        assert evt1["event"] == "notification"
        assert evt1["data"]["notification"]["id"] == "t-1"

        svc.mark_all_read(safe_mode_enabled=False)
        evt2 = await asyncio.wait_for(q.get(), timeout=2.0)
        assert evt2["event"] == "mark_read"
        assert evt2["data"]["updated"] == 1

        svc.dismiss_notification("t-1")
        evt3 = await asyncio.wait_for(q.get(), timeout=2.0)
        assert evt3["event"] == "dismiss"
        assert evt3["data"]["id"] == "t-1"

        svc.add_notification({"id": "t-2", "title": "Second", "message": "Body"})
        _ = await asyncio.wait_for(q.get(), timeout=2.0)
        svc.clear_feed(safe_mode_enabled=False)
        evt4 = await asyncio.wait_for(q.get(), timeout=2.0)
        assert evt4["event"] == "clear"
        assert evt4["data"]["removed"] == 1
    finally:
        svc.unsubscribe_sse(q)


def test_router_health_extended_config_and_check_now(tmp_path: Path, monkeypatch):
    app, svc = _make_app(tmp_path)
    client = TestClient(app)

    res = client.put(
        "/api/notifications/config",
        json={
            "watchCadenceSeconds": 180,
            "musicReleasesEnabled": True,
            "musicPodcastsEnabled": True,
            "musicImportsEnabled": False,
            "musicQuietUntil": "2026-12-26T00:00:00Z",
        },
    )
    assert res.status_code == 200
    body = res.json()
    assert body["watchCadenceSeconds"] == 180
    assert body["musicReleasesEnabled"] is True
    assert body["musicPodcastsEnabled"] is True
    assert body["musicImportsEnabled"] is False
    assert body["musicQuietUntil"] == "2026-12-26T00:00:00Z"

    assert client.put("/api/notifications/config", json={"watchCadenceSeconds": 10}).status_code == 400

    health_res = client.get("/api/notifications/health")
    assert health_res.status_code == 200
    h = health_res.json()
    assert h["watchCadenceSeconds"] == 180
    assert h["musicReleasesEnabled"] is True
    assert "targets" in h

    async def fake_ann(s, v):
        return 1

    async def fake_upd(s, v):
        return False

    async def fake_creator(s):
        return 2

    async def fake_music(s, refresh_feeds=False):
        assert refresh_feeds is True
        return 3

    monkeypatch.setattr(nr_mod, "poll_announcements", fake_ann)
    monkeypatch.setattr(nr_mod, "poll_app_updates", fake_upd)
    monkeypatch.setattr(nr_mod, "poll_creator_watch", fake_creator)
    import src.server.music_notifications_poller as mnp_mod

    monkeypatch.setattr(mnp_mod, "poll_music_watches", fake_music)

    check_res = client.post("/api/notifications/check-now")
    assert check_res.status_code == 200
    assert check_res.json() == {
        "ok": True,
        "announcementsAdded": 1,
        "updateNotified": False,
        "creatorAlerts": 2,
        "musicAlerts": 3,
    }


@pytest.mark.asyncio
async def test_router_sse_stream_safe_mode_filtering_and_heartbeat(tmp_path: Path, monkeypatch):
    svc = NotificationsService(data_dir=tmp_path)
    router = create_notifications_router(service=svc, current_version="6.6.0")
    monkeypatch.setattr(nr_mod, "_SSE_HEARTBEAT_SECONDS", 0.05)
    monkeypatch.setattr(svc, "_is_safe_mode_locked", lambda override=None: True)
    monkeypatch.setattr(svc, "_is_music_safe_mode_locked", lambda safe_mode_enabled=None: True)

    stream_route = next(
        r for r in router.routes if getattr(r, "path", "").endswith("/stream")
    )
    disconnected = False

    class _FakeRequest:
        async def is_disconnected(self) -> bool:
            return disconnected

    resp = await stream_route.endpoint(_FakeRequest())
    assert resp.media_type == "text/event-stream"
    assert resp.headers.get("cache-control") == "no-cache, no-transform"

    received_chunks: list[str] = []

    async def _publish_soon():
        await asyncio.sleep(0.08)
        svc.add_notification({"id": "nsfw-1", "title": "Hidden NSFW", "message": "x", "isNsfw": True})
        svc.add_notification({"id": "music-1", "title": "Hidden Music", "message": "x", "category": "music"})
        svc.add_notification({"id": "safe-1", "title": "Visible Safe", "message": "ok", "isNsfw": False})

    pub_task = asyncio.create_task(_publish_soon())
    try:
        async for chunk in resp.body_iterator:
            text = chunk.decode("utf-8") if isinstance(chunk, bytes) else str(chunk)
            received_chunks.append(text)
            if '"id": "safe-1"' in text:
                disconnected = True
                break
    finally:
        await pub_task
        await resp.body_iterator.aclose()

    joined = "".join(received_chunks)
    assert "event: ready" in joined
    assert ": heartbeat" in joined
    assert '"id": "safe-1"' in joined
    assert "nsfw-1" not in joined
    assert "music-1" not in joined

    # Fail-closed check: if Safe Mode probe raises, NSFW and music events are still skipped
    def _boom(*_a, **_kw):
        raise RuntimeError("safety store unavailable")

    monkeypatch.setattr(svc, "_is_safe_mode_locked", _boom)
    monkeypatch.setattr(svc, "_is_music_safe_mode_locked", _boom)
    disconnected = False
    resp2 = await stream_route.endpoint(_FakeRequest())
    fail_closed_chunks: list[str] = []

    async def _publish_fail_closed():
        await asyncio.sleep(0.02)
        svc.add_notification({"id": "nsfw-2", "title": "FailClosed NSFW", "message": "x", "isNsfw": True})
        svc.add_notification({"id": "music-2", "title": "FailClosed Music", "message": "x", "category": "music"})
        svc.add_notification({"id": "safe-2", "title": "FailClosed Safe", "message": "ok", "isNsfw": False})

    pub2 = asyncio.create_task(_publish_fail_closed())
    try:
        async for chunk in resp2.body_iterator:
            text = chunk.decode("utf-8") if isinstance(chunk, bytes) else str(chunk)
            fail_closed_chunks.append(text)
            if '"id": "safe-2"' in text:
                disconnected = True
                break
    finally:
        await pub2
        await resp2.body_iterator.aclose()

    joined2 = "".join(fail_closed_chunks)
    assert '"id": "safe-2"' in joined2
    assert "nsfw-2" not in joined2
    assert "music-2" not in joined2


def test_build_external_push_payload_music_watch_url_and_image():
    # Music normal mode with explicit musicRoute + thumbnailUrl
    music_payload = build_external_push_payload(
        {
            "id": "m-1",
            "title": "Daft Punk",
            "message": "New album out now",
            "category": "music",
            "musicRoute": "#/music-lab?screen=release&id=alb-1",
            "thumbnailUrl": "https://cdn.example/cover.jpg",
        },
        discreet=False,
        language="en-US",
    )
    assert music_payload == {
        "title": "Daft Punk",
        "body": "New album out now",
        "tag": "m-1",
        "url": "/#/music-lab?screen=release&id=alb-1",
        "image": "https://cdn.example/cover.jpg",
        "musicRoute": "#/music-lab?screen=release&id=alb-1",
        "thumbnailUrl": "https://cdn.example/cover.jpg",
    }

    # Music normal mode fallback route without musicRoute
    music_fallback = build_external_push_payload(
        {"id": "m-2", "title": "Podcast", "message": "Ep 2", "category": "music"},
        discreet=False,
        language="pt-BR",
    )
    assert music_fallback["url"] == "/#/music-lab"
    assert "image" not in music_fallback

    # Music discreet mode redacts title, body, route, and omits image
    music_discreet = build_external_push_payload(
        {
            "id": "m-3",
            "title": "Secret Artist",
            "message": "Secret Track",
            "category": "music",
            "musicRoute": "#/music-lab?screen=release&id=secret",
            "thumbnailUrl": "https://cdn.example/secret.jpg",
        },
        discreet=True,
        language="pt-BR",
    )
    assert music_discreet == {
        "title": "ImageX",
        "body": "Nova atualização no Music Hub",
        "tag": "imagex-music",
        "url": "/#/music-lab",
    }

    # Creator notification with watchUrl and thumbnailUrl
    watch_payload = build_external_push_payload(
        {
            "id": "c-1",
            "title": "Channel",
            "message": "New Video",
            "category": "creator",
            "watchUrl": "https://www.youtube.com/watch?v=abc123",
            "thumbnailUrl": "https://i.ytimg.com/vi/abc123/hqdefault.jpg",
        },
        discreet=False,
        language="en-US",
    )
    assert watch_payload["url"] == "/#/timeline-preview?open=profile&url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Dabc123&title=Channel"
    assert watch_payload["image"] == "https://i.ytimg.com/vi/abc123/hqdefault.jpg"
