"""Tests for Notification Engine v2 — Music Watchers (Artist Releases, Podcasts, Endpoint)."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
from typing import Any
from unittest.mock import MagicMock

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from src.server.music_catalog_engine import Ctx, MusicCatalogEngine, MusicCatalogRegistry, PageSpec
from src.server.music_catalog_models import (
    Album,
    AlbumRef,
    Art,
    Artist,
    ArtistDetail,
    ArtistRef,
    Credit,
    Descriptor,
    Page,
    Result,
    utc_rfc3339_now,
)
from src.server.music_library import MusicLibrary
from src.server.music_notifications_poller import (
    poll_music_watches,
    save_explicit_artist_watch,
)
from src.server.music_router import create_music_router
from src.server.music_sources.podcast_rss import derive_episode_id, derive_feed_id
from src.server.notifications_service import NotificationsService


class _FakeArtistCatalogProvider:
    """In-memory MusicCatalogProvider stub (zero network, zero yt-dlp)."""

    descriptor = Descriptor(
        provider="youtube_music",
        label="Fake YT Music",
        operations=["artist"],
        filters=["all"],
    )

    def __init__(self) -> None:
        self.artist_details: dict[str, ArtistDetail] = {}
        self.section_items: dict[tuple[str, str], list[Album]] = {}
        self.calls: list[tuple[str, str]] = []

    async def artist(self, ctx: Ctx, id: str, page: PageSpec) -> Result[ArtistDetail]:
        self.calls.append(("artist", id))
        detail = self.artist_details[id]
        return Result(data=detail, issues=[])

    async def artist_section(self, ctx: Ctx, id: str, section: str, page: PageSpec) -> Result[Page[Any]]:
        self.calls.append((f"artist_section:{section}", id))
        items = self.section_items.get((id, section), [])
        return Result(data=Page(items=items, next_cursor=None), issues=[])


def _make_engine(provider: _FakeArtistCatalogProvider) -> MusicCatalogEngine:
    reg = MusicCatalogRegistry()
    reg.register(provider)  # type: ignore[arg-type]
    return MusicCatalogEngine(reg, safe_mode_check=lambda: False)


def _make_album(
    album_id: str,
    title: str,
    *,
    year: int | None = 2026,
    release_type: str = "album",
    art_path: str = "/api/music/catalog/v1/youtube_music/art/ea_0123456789abcdef0123",
    artist_name: str = "Daft Punk",
) -> Album:
    return Album(
        ref=AlbumRef(provider="youtube_music", id=album_id),
        title=title,
        art=Art(path=art_path, role="cover", width=512, height=512),
        artists=[Credit(name=artist_name)],
        release_type=release_type,  # type: ignore[arg-type]
        year=year,
    )


def _insert_saved_artist(
    lib: MusicLibrary,
    entity_id: str,
    payload: dict[str, Any],
    *,
    deleted: int = 0,
) -> None:
    with lib._transaction(write=True) as db:
        db.execute(
            """INSERT OR REPLACE INTO library_sync_entities
               (entity_type, entity_id, payload_json, deleted, revision, updated_by, updated_at)
               VALUES ('saved_artist', ?, ?, ?, 1, 'test', 1.0)""",
            (entity_id, json.dumps(payload), deleted),
        )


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
async def test_catalogue_sqlite3_opened_and_artist_release_freshness_gate(tmp_path: Path):
    svc = NotificationsService(data_dir=tmp_path)
    music_dir = tmp_path / "music"
    # Uses the real production filename: catalogue.sqlite3 (NOT library.sqlite!)
    lib = MusicLibrary(music_dir / "catalogue.sqlite3")

    # Seed watched artist (with notificationsEnabled=True) + unwatched artist + deleted artist
    _insert_saved_artist(
        lib,
        "youtube_music:UC_ARTIST_1",
        {
            "artist_key": "youtube_music:UC_ARTIST_1",
            "name": "Aurora Synth",
            "ref": {"provider": "youtube_music", "kind": "artist", "id": "UC_ARTIST_1"},
            "notificationsEnabled": True,
        },
    )
    _insert_saved_artist(
        lib,
        "youtube_music:UC_UNWATCHED",
        {
            "artist_key": "youtube_music:UC_UNWATCHED",
            "name": "Ignored Artist",
            "ref": {"provider": "youtube_music", "kind": "artist", "id": "UC_UNWATCHED"},
            "notify_releases": False,
        },
    )
    _insert_saved_artist(
        lib,
        "youtube_music:UC_DELETED",
        {
            "artist_key": "youtube_music:UC_DELETED",
            "name": "Deleted Artist",
            "ref": {"provider": "youtube_music", "kind": "artist", "id": "UC_DELETED"},
            "notifications_enabled": True,
        },
        deleted=1,
    )

    provider = _FakeArtistCatalogProvider()
    artist_obj = Artist(ref=ArtistRef(provider="youtube_music", id="UC_ARTIST_1"), title="Aurora Synth")
    alb_old_2024 = _make_album("MPREb_old_2024", "Old Archive", year=2024, artist_name="Aurora Synth")
    alb_base_2025 = _make_album("MPREb_base_2025", "Midnight 2025", year=2025, artist_name="Aurora Synth")
    provider.artist_details["UC_ARTIST_1"] = ArtistDetail(
        artist=artist_obj,
        albums=Page(items=[alb_base_2025], next_cursor=None),
        singles_eps=Page(items=[], next_cursor=None),
    )

    now = datetime(2026, 6, 15, 12, 0, tzinfo=timezone.utc)
    svc.update_config({"musicReleasesEnabled": True, "language": "pt-BR"}, safe_mode_enabled=False)

    # 1. First poll establishes SILENT baseline (0 notifications)
    engine1 = _make_engine(provider)
    assert (
        await poll_music_watches(
            svc,
            music_data_dir=music_dir,
            catalog_engine=engine1,
            safe_mode_enabled=lambda: False,
            now_override=now,
        )
        == 0
    )
    assert "artist:youtube_music:UC_ARTIST_1" in svc.get_poller_state()["musicWatchBaselines"]
    assert svc.get_feed(safe_mode_enabled=False, category="music") == []
    # Ignored & deleted artists were never queried
    assert all(aid == "UC_ARTIST_1" for _, aid in provider.calls)

    # 2. A 2-year-old album (2024) appears in discography -> REJECTED by freshness gate!
    provider.artist_details["UC_ARTIST_1"] = ArtistDetail(
        artist=artist_obj,
        albums=Page(items=[alb_base_2025, alb_old_2024], next_cursor=None),
        singles_eps=Page(items=[], next_cursor=None),
    )
    engine2 = _make_engine(provider)
    assert (
        await poll_music_watches(
            svc,
            music_data_dir=music_dir,
            catalog_engine=engine2,
            safe_mode_enabled=lambda: False,
            now_override=now + timedelta(hours=1),
        )
        == 0
    )
    assert svc.get_feed(safe_mode_enabled=False, category="music") == []

    # 3. A brand-new 2026 single drops -> NOTIFIES with full localized payload & release route!
    new_single = _make_album(
        "MPREb_new_2026",
        "Solar Flare",
        year=2026,
        release_type="single",
        art_path="/api/music/catalog/v1/youtube_music/art/ea_abcdef0123456789abcd",
        artist_name="Aurora Synth",
    )
    provider.artist_details["UC_ARTIST_1"] = ArtistDetail(
        artist=artist_obj,
        albums=Page(items=[alb_base_2025, alb_old_2024], next_cursor=None),
        singles_eps=Page(items=[new_single], next_cursor=None),
    )
    engine3 = _make_engine(provider)
    assert (
        await poll_music_watches(
            svc,
            music_data_dir=music_dir,
            catalog_engine=engine3,
            safe_mode_enabled=lambda: False,
            now_override=now + timedelta(hours=2),
        )
        == 1
    )
    feed = svc.get_feed(safe_mode_enabled=False, category="music")
    assert len(feed) == 1
    item = feed[0]
    assert item["category"] == "music"
    assert item["linkViewId"] == "music-lab"
    assert item["title"] == "Aurora Synth"
    assert "Solar Flare" in item["message"]
    assert item["musicRoute"] == "#/music-lab?screen=release&p=youtube_music&id=MPREb_new_2026"
    assert item["i18nKey"] == "music.notif.new_release"

    # 4. Re-poll with no new releases -> 0 notifications (deduplicated)
    engine4 = _make_engine(provider)
    assert (
        await poll_music_watches(
            svc,
            music_data_dir=music_dir,
            catalog_engine=engine4,
            safe_mode_enabled=lambda: False,
            now_override=now + timedelta(hours=3),
        )
        == 0
    )

    # 5. Safe Mode & quiet window suppress polling completely
    new_album = _make_album("MPREb_quiet_2026", "Quiet Album", year=2026, artist_name="Aurora Synth")
    provider.artist_details["UC_ARTIST_1"] = ArtistDetail(
        artist=artist_obj,
        albums=Page(items=[new_album, alb_base_2025], next_cursor=None),
        singles_eps=Page(items=[new_single], next_cursor=None),
    )
    assert (
        await poll_music_watches(
            svc,
            music_data_dir=music_dir,
            catalog_engine=_make_engine(provider),
            safe_mode_enabled=lambda: True,
            now_override=now + timedelta(hours=4),
        )
        == 0
    )
    svc.update_config(
        {"musicQuietUntil": (now + timedelta(hours=6)).isoformat()},
        safe_mode_enabled=False,
    )
    assert (
        await poll_music_watches(
            svc,
            music_data_dir=music_dir,
            catalog_engine=_make_engine(provider),
            safe_mode_enabled=lambda: False,
            now_override=now + timedelta(hours=4),
        )
        == 0
    )


@pytest.mark.anyio
async def test_artist_watch_from_service_store_and_english_locale(tmp_path: Path):
    svc = NotificationsService(data_dir=tmp_path)
    music_dir = tmp_path / "music"
    music_dir.mkdir(parents=True, exist_ok=True)

    # Simulate Notification Engine v2 `service.store` returning an explicit music_artist target
    fake_store = MagicMock()
    fake_store.list_targets.return_value = [
        {
            "target_key": "music_artist:youtube_music:UC_STORE_99",
            "kind": "music_artist",
            "url_or_id": "youtube_music:UC_STORE_99",
            "display_name": "Neon Wave",
            "source": "youtube_music",
        }
    ]
    svc.store = fake_store  # type: ignore[attr-defined]
    svc.update_config({"musicReleasesEnabled": True, "language": "en-US"}, safe_mode_enabled=False)

    provider = _FakeArtistCatalogProvider()
    artist_obj = Artist(ref=ArtistRef(provider="youtube_music", id="UC_STORE_99"), title="Neon Wave")
    provider.artist_details["UC_STORE_99"] = ArtistDetail(artist=artist_obj)
    # Empty artist() shelves -> falls back to artist_section("albums")
    provider.section_items[("UC_STORE_99", "albums")] = [
        _make_album("MPREb_s1", "First LP", year=2025, artist_name="Neon Wave")
    ]
    now = datetime(2026, 8, 10, 12, 0, tzinfo=timezone.utc)

    # Baseline poll
    assert (
        await poll_music_watches(
            svc,
            music_data_dir=music_dir,
            catalog_engine=_make_engine(provider),
            safe_mode_enabled=lambda: False,
            now_override=now,
        )
        == 0
    )

    # New album in 2026
    provider.section_items[("UC_STORE_99", "albums")] = [
        _make_album("MPREb_s2", "Second LP", year=2026, artist_name="Neon Wave"),
        _make_album("MPREb_s1", "First LP", year=2025, artist_name="Neon Wave"),
    ]
    assert (
        await poll_music_watches(
            svc,
            music_data_dir=music_dir,
            catalog_engine=_make_engine(provider),
            safe_mode_enabled=lambda: False,
            now_override=now + timedelta(hours=1),
        )
        == 1
    )
    feed = svc.get_feed(safe_mode_enabled=False, category="music")
    assert len(feed) == 1
    assert feed[0]["title"] == "Neon Wave"
    assert "New release by Neon Wave: Second LP" == feed[0]["message"]


@pytest.mark.anyio
async def test_podcast_lazy_refresh_provider_and_7_day_freshness_gate(tmp_path: Path, monkeypatch):
    svc = NotificationsService(data_dir=tmp_path)
    music_dir = tmp_path / "music"
    lib = MusicLibrary(music_dir / "catalogue.sqlite3")
    fid = derive_feed_id("https://feeds.example.com/fresh.xml")
    lib.upsert_podcast_feed(
        feed_id=fid,
        feed_url="https://feeds.example.com/fresh.xml",
        title="Fresh Cast",
        publisher="Host",
    )

    now = datetime(2026, 12, 25, 18, 0, tzinfo=timezone.utc)
    _seed_episode(lib, fid, "ep-base", "Base Ep", (now - timedelta(days=20)).strftime("%Y-%m-%dT%H:%M:%SZ"))

    refreshed_urls: list[str] = []

    class _SpyPodcastProvider:
        def __init__(self, library_factory):
            self._lib = library_factory()

        def add_or_refresh_feed(self, url: str):
            refreshed_urls.append(url)

    monkeypatch.setattr(
        "src.server.music_notifications_poller.PodcastRssCatalogProvider",
        _SpyPodcastProvider,
    )

    svc.update_config({"musicPodcastsEnabled": True, "language": "pt-BR"}, safe_mode_enabled=False)

    # 1. Baseline poll with refresh_feeds=True and podcast_provider=None -> lazily instantiates provider!
    assert (
        await poll_music_watches(
            svc,
            music_data_dir=music_dir,
            podcast_provider=None,
            refresh_feeds=True,
            safe_mode_enabled=lambda: False,
            now_override=now,
        )
        == 0
    )
    assert refreshed_urls == ["https://feeds.example.com/fresh.xml"]

    # 2. A stale episode (12 days old) arrives -> suppressed by 7-day freshness gate!
    _seed_episode(lib, fid, "ep-stale", "Old Backfill", (now - timedelta(days=12)).strftime("%Y-%m-%dT%H:%M:%SZ"))
    assert (
        await poll_music_watches(
            svc,
            music_data_dir=music_dir,
            podcast_provider=None,
            refresh_feeds=False,
            safe_mode_enabled=lambda: False,
            now_override=now,
        )
        == 0
    )
    assert svc.get_feed(safe_mode_enabled=False, category="music") == []

    # 3. A fresh episode (2 days old) arrives -> emits notification!
    ep_fresh = _seed_episode(
        lib, fid, "ep-fresh", "Brand New Episode", (now - timedelta(days=2)).strftime("%Y-%m-%dT%H:%M:%SZ")
    )
    assert (
        await poll_music_watches(
            svc,
            music_data_dir=music_dir,
            podcast_provider=None,
            refresh_feeds=False,
            safe_mode_enabled=lambda: False,
            now_override=now,
        )
        == 1
    )
    feed = svc.get_feed(safe_mode_enabled=False, category="music")
    assert len(feed) == 1
    assert feed[0]["musicRoute"] == f"#/music-lab?screen=episode&p=podcast_rss&id={ep_fresh}"
    assert "Brand New Episode" in feed[0]["message"]


def test_music_artist_watch_endpoint_auto_enables_and_triggers_wakeup(tmp_path: Path):
    data_dir = tmp_path / "isolated_music"
    safe = {"locked": False}
    app = FastAPI()
    app.include_router(create_music_router(data_dir, None, lambda: safe["locked"]))
    client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000))

    # Initially musicReleasesEnabled is False
    p0 = client.get("/api/music/notifications/preferences")
    assert p0.status_code == 200
    assert p0.json()["musicReleasesEnabled"] is False

    # POST /api/music/notifications/artists/watch with enabled=True auto-enables musicReleasesEnabled
    res = client.post(
        "/api/music/notifications/artists/watch",
        json={
            "artistKey": "youtube_music:UC_BELL_1",
            "name": "Tame Impala",
            "providerId": "youtube_music",
            "providerArtistId": "UC_BELL_1",
            "enabled": True,
        },
        headers={"Origin": "http://127.0.0.1"},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["artistKey"] == "youtube_music:UC_BELL_1"
    assert body["enabled"] is True
    assert body["musicReleasesEnabled"] is True

    # Persisted preferences now have musicReleasesEnabled=True
    p1 = client.get("/api/music/notifications/preferences")
    assert p1.status_code == 200
    assert p1.json()["musicReleasesEnabled"] is True

    # Disabling the watch updates state cleanly
    res_off = client.post(
        "/api/music/notifications/artists/watch",
        json={
            "artistKey": "youtube_music:UC_BELL_1",
            "name": "Tame Impala",
            "providerId": "youtube_music",
            "providerArtistId": "UC_BELL_1",
            "enabled": False,
        },
        headers={"Origin": "http://127.0.0.1"},
    )
    assert res_off.status_code == 200
    assert res_off.json()["enabled"] is False

    # Safe Mode blocks the endpoint immediately -> 403
    safe["locked"] = True
    blocked = client.post(
        "/api/music/notifications/artists/watch",
        json={
            "artistKey": "youtube_music:UC_BELL_1",
            "name": "Tame Impala",
            "enabled": True,
        },
        headers={"Origin": "http://127.0.0.1"},
    )
    assert blocked.status_code == 403
    assert blocked.json()["detail"] == "music_unclassified_in_safe_mode"
