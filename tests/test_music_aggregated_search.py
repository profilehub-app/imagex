"""Tests for aggregated multi-provider search `GET /api/music/catalog/v1/search` (Phase 7 / P1)."""
from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.server.music_catalog_engine import (
    CatalogProviderUnavailableError,
    Ctx,
    MusicCatalogRegistry,
    PageSpec,
)
from src.server.music_catalog_models import (
    Credit,
    Descriptor,
    Filter,
    Result,
    Search,
    Song,
    SongRef,
    utc_rfc3339_now,
)
from src.server.music_library import MusicLibrary
from src.server.music_router import create_music_router
from src.server.music_sources.podcast_rss import PodcastRssCatalogProvider, derive_episode_id, derive_feed_id


class _FakeMusicProvider:
    descriptor = Descriptor(
        provider="youtube_music",
        label="Fake YT Music",
        operations=["search"],
        filters=["all", "songs", "albums", "artists", "playlists"],
    )

    def __init__(self, *, fail: bool = False, count: int = 3) -> None:
        self.fail = fail
        self.count = count

    async def search(self, ctx: Ctx, q: str, filter: Filter, page: PageSpec) -> Result[Search]:
        if self.fail:
            raise CatalogProviderUnavailableError("catalog_provider_unavailable")
        items = [
            Song(
                ref=SongRef(provider="youtube_music", kind="song", id=f"ytSong{i:05d}"),
                title=f"{q} Track {i}",
                artists=[Credit(name="Michael Jackson")],
                available=True,
                can_stream=True,
            )
            for i in range(1, self.count + 1)
        ]
        return Result[Search](
            schema_version=1,
            data=Search(items=items, next_cursor=None),
            partial=False,
            issues=[],
            fetched_at=utc_rfc3339_now(),
            freshness="fresh",
        )


def _seed_podcast_db(data_dir: Path) -> None:
    lib = MusicLibrary(data_dir / "library.sqlite")
    fid = derive_feed_id("https://feeds.example.com/mj-history.xml")
    lib.upsert_podcast_feed(
        feed_id=fid,
        feed_url="https://feeds.example.com/mj-history.xml",
        title="Michael Jackson Studio Chronicles",
        publisher="Music Docs",
        description="Deep dive into XSCAPE and studio recordings.",
        category="Music",
        language="en-US",
    )
    lib.upsert_podcast_episodes(
        fid,
        [
            {
                "episode_id": derive_episode_id(fid, "mj-ep-1"),
                "guid": "mj-ep-1",
                "title": "XSCAPE Sessions: Chicago",
                "published_at": "2026-12-01T10:00:00Z",
                "duration_ms": 2400000,
                "description": "Inside the making of Michael Jackson's XSCAPE.",
                "explicit": False,
                "enclosure_url": "https://cdn.example.com/mj-ep-1.mp3",
                "enclosure_mime": "audio/mpeg",
                "chapters": [],
            },
            {
                "episode_id": derive_episode_id(fid, "mj-ep-2"),
                "guid": "mj-ep-2",
                "title": "Thriller Studio Tales",
                "published_at": "2026-11-20T10:00:00Z",
                "duration_ms": 1800000,
                "description": "Michael Jackson studio engineering.",
                "explicit": False,
                "enclosure_url": "https://cdn.example.com/mj-ep-2.mp3",
                "enclosure_mime": "audio/mpeg",
                "chapters": [],
            },
        ],
    )


def test_aggregated_search_interleaves_music_and_podcasts_and_filters(tmp_path: Path):
    data_dir = tmp_path / "music"
    _seed_podcast_db(data_dir)
    reg = MusicCatalogRegistry()
    reg.register(_FakeMusicProvider(count=3))  # type: ignore[arg-type]
    reg.register(PodcastRssCatalogProvider(lambda: MusicLibrary(data_dir / "library.sqlite"), seed_defaults=False))

    app = FastAPI()
    app.include_router(create_music_router(data_dir, None, lambda: False, catalog_registry=reg))
    client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000))

    # 1. filter=all interleaves songs + podcast + episodes
    res_all = client.get("/api/music/catalog/v1/search", params={"q": "Michael Jackson", "filter": "all", "limit": 10})
    assert res_all.status_code == 200
    body = res_all.json()
    assert body["partial"] is False
    kinds = {item["ref"]["kind"] for item in body["data"]["items"]}
    assert {"song", "podcast", "episode"}.issubset(kinds)

    # 2. filter=podcasts returns ONLY podcast items
    res_pod = client.get("/api/music/catalog/v1/search", params={"q": "Michael Jackson", "filter": "podcasts"})
    assert res_pod.status_code == 200
    pod_items = res_pod.json()["data"]["items"]
    assert len(pod_items) == 1
    assert all(it["ref"]["kind"] == "podcast" for it in pod_items)

    # 3. filter=episodes returns ONLY episode items
    res_ep = client.get("/api/music/catalog/v1/search", params={"q": "XSCAPE", "filter": "episodes"})
    assert res_ep.status_code == 200
    ep_items = res_ep.json()["data"]["items"]
    assert len(ep_items) == 1
    assert ep_items[0]["ref"]["kind"] == "episode"

    # 4. Cursor pagination over aggregated window
    page1 = client.get("/api/music/catalog/v1/search", params={"q": "Michael Jackson", "filter": "all", "limit": 2})
    assert page1.status_code == 200
    cur = page1.json()["data"]["next_cursor"]
    assert cur is not None
    page2 = client.get(
        "/api/music/catalog/v1/search",
        params={"q": "Michael Jackson", "filter": "all", "limit": 2, "cursor": cur},
    )
    assert page2.status_code == 200
    ids1 = {it["ref"]["id"] for it in page1.json()["data"]["items"]}
    ids2 = {it["ref"]["id"] for it in page2.json()["data"]["items"]}
    assert ids1.isdisjoint(ids2)


def test_aggregated_search_partial_provider_failure_and_safe_mode(tmp_path: Path):
    data_dir = tmp_path / "music"
    _seed_podcast_db(data_dir)
    safe_flag = {"locked": False}

    reg = MusicCatalogRegistry()
    reg.register(_FakeMusicProvider(fail=True))  # type: ignore[arg-type]
    reg.register(PodcastRssCatalogProvider(lambda: MusicLibrary(data_dir / "library.sqlite"), seed_defaults=False))

    app = FastAPI()
    app.include_router(
        create_music_router(
            data_dir,
            None,
            lambda: safe_flag["locked"],
            catalog_registry=reg,
        )
    )
    client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000))

    # Partial failure: youtube_music fails, podcast_rss succeeds -> 200 partial=True with issue naming youtube_music
    res = client.get("/api/music/catalog/v1/search", params={"q": "Michael Jackson", "filter": "all"})
    assert res.status_code == 200
    body = res.json()
    assert body["partial"] is True
    assert any(iss["section"] == "youtube_music" for iss in body["issues"])
    assert len(body["data"]["items"]) >= 1

    # Safe Mode blocks aggregated search immediately -> 403
    safe_flag["locked"] = True
    blocked = client.get("/api/music/catalog/v1/search", params={"q": "Michael Jackson", "filter": "all"})
    assert blocked.status_code == 403
    assert blocked.json()["detail"] == "music_unclassified_in_safe_mode"
