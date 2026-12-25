"""Tests for Phase 8 (F4 / N1) Music Notifications Poller & HTTP Facade."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from src.server.music_library import MusicLibrary
from src.server.music_notifications_poller import emit_music_import_notification, poll_music_watches
from src.server.music_router import create_music_router
from src.server.music_sources.podcast_rss import derive_episode_id, derive_feed_id
from src.server.notifications_service import NotificationsService


def _seed_episode(lib: MusicLibrary, feed_id: str, guid: str, title: str, pub_iso: str) -> str:
    ep_id = derive_episode_id(feed_id, guid)
    lib.upsert_podcast_episodes(
        feed_id,
        [
            {
                "episode_id": ep_id,
                "guid": guid,
                "title": title,
                "published_at": pub_iso,
                "duration_ms": 1200000,
                "description": title,
                "explicit": False,
                "enclosure_url": f"https://cdn.example.com/{guid}.mp3",
                "enclosure_mime": "audio/mpeg",
                "chapters": [],
            }
        ],
    )
    return ep_id


@pytest.mark.anyio
async def test_music_poller_opt_in_silent_baseline_batching_quiet_and_safe_mode(tmp_path: Path):
    svc = NotificationsService(data_dir=tmp_path)
    music_dir = tmp_path / "music"
    lib = MusicLibrary(music_dir / "library.sqlite")
    fid = derive_feed_id("https://feeds.example.com/synth.xml")
    lib.upsert_podcast_feed(
        feed_id=fid,
        feed_url="https://feeds.example.com/synth.xml",
        title="Synth Weekly",
        publisher="Audio Lab",
    )
    now_utc = datetime.now(timezone.utc)
    _seed_episode(lib, fid, "ep-1", "Episode 1", (now_utc - timedelta(days=5)).isoformat().replace("+00:00", "Z"))

    # 1. Opt-in disabled by default -> 0 notifications
    assert await poll_music_watches(svc, music_data_dir=music_dir, safe_mode_enabled=lambda: False) == 0
    assert svc.get_feed(safe_mode_enabled=False, category="music") == []

    # 2. Enable opt-in -> FIRST poll establishes silent baseline (0 spam)
    svc.update_config({"musicPodcastsEnabled": True, "language": "pt-BR"}, safe_mode_enabled=False)
    assert await poll_music_watches(svc, music_data_dir=music_dir, safe_mode_enabled=lambda: False) == 0
    assert f"podcast:{fid}" in svc.get_poller_state()["musicWatchBaselines"]
    assert svc.get_feed(safe_mode_enabled=False, category="music") == []

    # 3. 1 new episode -> emits 1 deduplicated notification pointing to episode route
    ep2 = _seed_episode(lib, fid, "ep-2", "Episode 2: Analog EQ", (now_utc - timedelta(days=3)).isoformat().replace("+00:00", "Z"))
    assert await poll_music_watches(svc, music_data_dir=music_dir, safe_mode_enabled=lambda: False) == 1
    feed = svc.get_feed(safe_mode_enabled=False, category="music")
    assert len(feed) == 1
    assert feed[0]["category"] == "music"
    assert feed[0]["musicRoute"] == f"#/music-lab?screen=episode&p=podcast_rss&id={ep2}"
    assert "Analog EQ" in feed[0]["message"]

    # Re-polling with no changes emits 0
    assert await poll_music_watches(svc, music_data_dir=music_dir, safe_mode_enabled=lambda: False) == 0

    # 4. 2 new episodes arrive together -> aggregated into 1 show-level notification
    _seed_episode(lib, fid, "ep-3", "Episode 3", (now_utc - timedelta(days=2)).isoformat().replace("+00:00", "Z"))
    _seed_episode(lib, fid, "ep-4", "Episode 4", (now_utc - timedelta(days=1)).isoformat().replace("+00:00", "Z"))
    assert await poll_music_watches(svc, music_data_dir=music_dir, safe_mode_enabled=lambda: False) == 1
    feed2 = svc.get_feed(safe_mode_enabled=False, category="music")
    assert len(feed2) == 2
    assert "2 novos episódios" in feed2[0]["message"]
    assert feed2[0]["musicRoute"] == f"#/music-lab?screen=podcast&p=podcast_rss&id={fid}"

    # 5. Temporary quiet window suppresses emissions
    quiet_until = (now_utc + timedelta(hours=2)).isoformat()
    svc.update_config({"musicQuietUntil": quiet_until}, safe_mode_enabled=False)
    _seed_episode(lib, fid, "ep-5", "Episode 5", now_utc.isoformat().replace("+00:00", "Z"))
    assert await poll_music_watches(svc, music_data_dir=music_dir, safe_mode_enabled=lambda: False) == 0

    # 6. Safe Mode suppresses polling AND hides music notifications from feed
    svc.update_config({"musicQuietUntil": None}, safe_mode_enabled=False)
    assert await poll_music_watches(svc, music_data_dir=music_dir, safe_mode_enabled=lambda: True) == 0
    assert svc.get_feed(safe_mode_enabled=True, category="music") == []

    # 7. Import finished emitter respects Safe Mode & emits 1 aggregated alert when unlocked
    assert (
        await emit_music_import_notification(
            svc, job_id="job_1", title="Roadtrip", matched=17, review=1, safe_mode_enabled=True
        )
        is None
    )
    imp = await emit_music_import_notification(
        svc, job_id="job_1", title="Roadtrip", matched=17, review=1, safe_mode_enabled=False
    )
    assert imp is not None
    assert imp["musicRoute"] == "#/music-lab?screen=imports"


def test_music_notifications_http_facade_and_safe_mode_guard(tmp_path: Path):
    data_dir = tmp_path / "isolated_music"
    safe = {"locked": False}
    app = FastAPI()
    app.include_router(create_music_router(data_dir, None, lambda: safe["locked"]))
    client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000))

    # GET default preferences
    p1 = client.get("/api/music/notifications/preferences")
    assert p1.status_code == 200
    assert p1.json()["musicReleasesEnabled"] is False
    assert p1.json()["musicPodcastsEnabled"] is False
    assert p1.json()["musicImportsEnabled"] is True

    # POST preferences update
    p2 = client.post(
        "/api/music/notifications/preferences",
        json={"musicReleasesEnabled": True, "musicPodcastsEnabled": True},
        headers={"Origin": "http://127.0.0.1"},
    )
    assert p2.status_code == 200
    assert p2.json()["musicReleasesEnabled"] is True
    assert p2.json()["musicPodcastsEnabled"] is True

    # GET feed & POST mark-read
    feed = client.get("/api/music/notifications/feed")
    assert feed.status_code == 200
    assert isinstance(feed.json()["items"], list)

    mr = client.post("/api/music/notifications/mark-read", headers={"Origin": "http://127.0.0.1"})
    assert mr.status_code == 200
    assert "updated" in mr.json()

    # Safe Mode blocks facade immediately -> 403
    safe["locked"] = True
    blocked = client.get("/api/music/notifications/feed")
    assert blocked.status_code == 403
    assert blocked.json()["detail"] == "music_unclassified_in_safe_mode"
