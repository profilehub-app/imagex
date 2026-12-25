"""Freshness gate, conditional HTTP adapters, and Creator Watch poller tests."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path

import httpx
import pytest

from src.server.creator_watch_adapters import (
    HOST_BACKOFF,
    CreatorFetchResult,
    WatchedContentItem,
    fetch_pinterest_profile,
    fetch_x_profile,
    fetch_youtube_atom,
    filter_fresh_new_items,
    parse_pinterest_rss_xml,
    parse_published_at,
    parse_youtube_atom_xml,
)
from src.server.notifications_pollers import (
    NotificationsScheduler,
    is_http_watchable_creator,
    poll_creator_watch,
)
from src.server.notifications_service import NotificationsService


_YOUTUBE_ATOM_SAMPLE = """<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015"
      xmlns:media="http://search.yahoo.com/mrss/"
      xmlns="http://www.w3.org/2005/Atom">
  <title>Demo Channel</title>
  <entry>
    <id>yt:video:freshVid123</id>
    <yt:videoId>freshVid123</yt:videoId>
    <title>Brand New Upload</title>
    <link rel="alternate" href="https://www.youtube.com/watch?v=freshVid123"/>
    <published>2026-12-25T21:55:00+00:00</published>
    <media:group>
      <media:thumbnail url="https://i.ytimg.com/vi/freshVid123/hqdefault.jpg" width="480" height="360"/>
    </media:group>
  </entry>
  <entry>
    <id>yt:video:oldVid456</id>
    <yt:videoId>oldVid456</yt:videoId>
    <title>Two Day Old Upload</title>
    <link rel="alternate" href="https://www.youtube.com/watch?v=oldVid456"/>
    <published>2026-12-23T10:00:00+00:00</published>
    <media:group>
      <media:thumbnail url="https://i.ytimg.com/vi/oldVid456/hqdefault.jpg" width="480" height="360"/>
    </media:group>
  </entry>
</feed>
"""


_PINTEREST_RSS_SAMPLE = """<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">
  <channel>
    <title>Creator Pins</title>
    <item>
      <title>New Aesthetic Board Pin</title>
      <link>https://www.pinterest.com/pin/9876543210/</link>
      <guid>https://www.pinterest.com/pin/9876543210/</guid>
      <pubDate>Fri, 25 Dec 2026 21:50:00 GMT</pubDate>
      <description>&lt;img src="https://i.pinimg.com/736x/ab/cd/ef.jpg" /&gt;</description>
    </item>
  </channel>
</rss>
"""


def test_filter_fresh_new_items_silent_baseline_and_age_gates():
    now = datetime(2026, 12, 25, 22, 0, 0, tzinfo=timezone.utc)
    enabled_at = now - timedelta(hours=2)

    fresh_5m = WatchedContentItem(
        item_id="vid-fresh",
        title="Fresh 5-min video",
        url="https://www.youtube.com/watch?v=vid-fresh",
        published_at=now - timedelta(minutes=5),
    )
    old_2d = WatchedContentItem(
        item_id="vid-2days",
        title="2-day-old video",
        url="https://www.youtube.com/watch?v=vid-2days",
        published_at=now - timedelta(days=2),
    )
    before_enabled = WatchedContentItem(
        item_id="vid-before-enable",
        title="Before bell enabled",
        url="https://www.youtube.com/watch?v=vid-before-enable",
        published_at=enabled_at - timedelta(minutes=30),
    )
    already_seen = WatchedContentItem(
        item_id="vid-seen",
        title="Already seen",
        url="https://www.youtube.com/watch?v=vid-seen",
        published_at=now - timedelta(minutes=2),
    )

    # 1. First scan establishes silent baseline (0 notifications)
    assert (
        filter_fresh_new_items(
            [fresh_5m, old_2d],
            seen_ids=set(),
            is_first_scan=True,
            enabled_at=enabled_at,
            now=now,
        )
        == []
    )

    # 2. Subsequent scan accepts ONLY fresh unseen item within enabled_at - 5m and 24h
    accepted = filter_fresh_new_items(
        [already_seen, fresh_5m, before_enabled, old_2d],
        seen_ids={"vid-seen"},
        is_first_scan=False,
        enabled_at=enabled_at,
        now=now,
    )
    assert [it.item_id for it in accepted] == ["vid-fresh"]


def test_filter_fresh_new_items_unknown_timestamp_head_only_guard():
    now = datetime(2026, 12, 25, 22, 0, 0, tzinfo=timezone.utc)
    items = [
        WatchedContentItem(item_id="top-new", title="Top New", url="https://p.example/3", published_at=None),
        WatchedContentItem(item_id="baseline-1", title="Seen", url="https://p.example/2", published_at=None),
        WatchedContentItem(item_id="old-shifted", title="Old Bottom", url="https://p.example/1", published_at=None),
    ]
    accepted = filter_fresh_new_items(
        items,
        seen_ids={"baseline-1"},
        is_first_scan=False,
        now=now,
    )
    assert [it.item_id for it in accepted] == ["top-new"]


def test_parse_youtube_atom_xml_and_relative_dates():
    items = parse_youtube_atom_xml(_YOUTUBE_ATOM_SAMPLE)
    assert len(items) == 2
    assert items[0].item_id == "freshVid123"
    assert items[0].title == "Brand New Upload"
    assert items[0].url == "https://www.youtube.com/watch?v=freshVid123"
    assert items[0].thumbnail_url == "https://i.ytimg.com/vi/freshVid123/hqdefault.jpg"
    assert items[0].published_at == datetime(2026, 12, 25, 21, 55, 0, tzinfo=timezone.utc)

    ref = datetime(2026, 12, 25, 22, 0, 0, tzinfo=timezone.utc)
    assert parse_published_at("2 hours ago", now=ref) == ref - timedelta(hours=2)
    assert parse_published_at("há 30 min", now=ref) == ref - timedelta(minutes=30)
    assert parse_published_at("2026-12-25T21:00:00Z", now=ref) == ref - timedelta(hours=1)


def test_parse_pinterest_rss_xml():
    items = parse_pinterest_rss_xml(_PINTEREST_RSS_SAMPLE)
    assert len(items) == 1
    assert items[0].item_id == "9876543210"
    assert items[0].title == "New Aesthetic Board Pin"
    assert items[0].thumbnail_url == "https://i.pinimg.com/736x/ab/cd/ef.jpg"
    assert items[0].published_at == datetime(2026, 12, 25, 21, 50, 0, tzinfo=timezone.utc)


def test_x_and_pinterest_are_http_watchable():
    assert is_http_watchable_creator({"url": "https://x.com/imagex_dev", "source": "x"}) is True
    assert is_http_watchable_creator({"url": "https://twitter.com/imagex_dev", "source": "twitter"}) is True
    assert is_http_watchable_creator({"url": "https://www.pinterest.com/designstudio/", "source": "pinterest"}) is True
    assert is_http_watchable_creator({"url": "https://www.youtube.com/@imagex", "source": "youtube"}) is True
    # Explicit browser-only flag still respected
    assert is_http_watchable_creator({"url": "https://x.com/imagex_dev", "requiresBrowserSession": True}) is False


@pytest.mark.asyncio
async def test_youtube_atom_conditional_etag_304_and_channel_resolution():
    HOST_BACKOFF.clear()
    calls: list[tuple[str, str | None]] = []

    def handler(req: httpx.Request) -> httpx.Response:
        calls.append((str(req.url), req.headers.get("if-none-match")))
        if "feeds/videos.xml" not in str(req.url):
            return httpx.Response(
                200,
                text='<html><head><meta itemprop="identifier" content="UC1234567890abcdefghijkl"></head></html>',
            )
        if req.headers.get("if-none-match") == '"yt-etag-1"':
            return httpx.Response(304, headers={"ETag": '"yt-etag-1"'})
        return httpx.Response(200, text=_YOUTUBE_ATOM_SAMPLE, headers={"ETag": '"yt-etag-1"'})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        first = await fetch_youtube_atom("https://www.youtube.com/@demo_channel", client=client)
        assert first.not_modified is False
        assert first.etag == '"yt-etag-1"'
        assert len(first.items) == 2

        second = await fetch_youtube_atom(
            "https://www.youtube.com/@demo_channel",
            etag=first.etag,
            client=client,
        )
        assert second.not_modified is True
        assert second.items == []

    # Channel ID was cached, so second call only hit feeds/videos.xml
    assert len(calls) == 3
    assert calls[2][1] == '"yt-etag-1"'


@pytest.mark.asyncio
async def test_per_host_429_backoff_skips_subsequent_requests():
    HOST_BACKOFF.clear()
    hits = {"n": 0}

    def handler(req: httpx.Request) -> httpx.Response:
        hits["n"] += 1
        return httpx.Response(429, headers={"Retry-After": "120"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        res1 = await fetch_pinterest_profile("https://www.pinterest.com/ratelimited/", client=client)
        res2 = await fetch_pinterest_profile("https://www.pinterest.com/ratelimited/", client=client)

    assert res1.items == []
    assert res2.items == []
    assert hits["n"] == 1  # second call skipped due to backoff
    HOST_BACKOFF.clear()


@pytest.mark.asyncio
async def test_x_public_syndication_adapter_extracts_posts_and_handles_304():
    HOST_BACKOFF.clear()
    html_doc = """
    <html><body>
    <script id="__NEXT_DATA__" type="application/json">
    {"props":{"pageProps":{"timeline":{"entries":[
      {"content":{"tweet":{
        "id_str":"1900000001",
        "full_text":"Hello from X!",
        "created_at":"Fri Dec 25 21:55:00 +0000 2026",
        "entities":{"media":[{"media_url_https":"https://pbs.twimg.com/media/demo.jpg"}]}
      }}}
    ]}}}}
    </script></body></html>
    """

    def handler(req: httpx.Request) -> httpx.Response:
        if req.headers.get("if-none-match") == '"x-v1"':
            return httpx.Response(304, headers={"ETag": '"x-v1"'})
        return httpx.Response(200, text=html_doc, headers={"ETag": '"x-v1"'})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        res1 = await fetch_x_profile("https://x.com/demo_x", client=client)
        assert len(res1.items) == 1
        assert res1.items[0].item_id == "1900000001"
        assert res1.items[0].title == "Hello from X!"
        assert res1.items[0].thumbnail_url == "https://pbs.twimg.com/media/demo.jpg"

        res2 = await fetch_x_profile("https://x.com/demo_x", etag=res1.etag, client=client)
        assert res2.not_modified is True
        assert res2.items == []


@pytest.mark.asyncio
async def test_poll_creator_watch_rejects_2_day_old_accepts_fresh_5m_and_handles_304(tmp_path: Path, monkeypatch):
    svc = NotificationsService(data_dir=tmp_path)
    svc.update_config({"creatorWatchEnabled": True, "language": "en-US"})

    now = datetime(2026, 12, 25, 22, 0, 0, tzinfo=timezone.utc)
    favorites = [
        {"url": "https://www.youtube.com/channel/UC1234567890abcdefghijkl", "name": "Demo YT", "source": "youtube"}
    ]
    monkeypatch.setattr("src.server.notifications_pollers.load_favorite_profiles", lambda **kw: favorites)
    monkeypatch.setattr("src.server.notifications_pollers._classify_is_nsfw", lambda p: False)
    monkeypatch.setattr("src.server.notifications_pollers._is_safe_mode_locked", lambda: False)

    cycle_results = [
        # Cycle 1: silent baseline
        CreatorFetchResult(
            items=[
                WatchedContentItem(
                    item_id="base-1",
                    title="Baseline Video",
                    url="https://www.youtube.com/watch?v=base-1",
                    published_at=now - timedelta(hours=3),
                    thumbnail_url="https://i.ytimg.com/vi/base-1/hqdefault.jpg",
                )
            ],
            etag='"e1"',
            adapter="youtube_atom",
        ),
        # Cycle 2: 304 Not Modified -> 0 notifications
        CreatorFetchResult(items=[], etag='"e1"', not_modified=True, adapter="youtube_atom"),
        # Cycle 3: 2-day-old unseen video -> REJECTED (0 notifications)
        CreatorFetchResult(
            items=[
                WatchedContentItem(
                    item_id="old-2d",
                    title="Ancient Video",
                    url="https://www.youtube.com/watch?v=old-2d",
                    published_at=now - timedelta(days=2),
                    thumbnail_url="https://i.ytimg.com/vi/old-2d/hqdefault.jpg",
                ),
                WatchedContentItem(
                    item_id="base-1",
                    title="Baseline Video",
                    url="https://www.youtube.com/watch?v=base-1",
                    published_at=now - timedelta(hours=3),
                ),
            ],
            etag='"e2"',
            adapter="youtube_atom",
        ),
        # Cycle 4: Fresh 5-min-old video -> ACCEPTED (1 rich notification)
        CreatorFetchResult(
            items=[
                WatchedContentItem(
                    item_id="fresh-5m",
                    title="Just Dropped!",
                    url="https://www.youtube.com/watch?v=fresh-5m",
                    published_at=now - timedelta(minutes=5),
                    thumbnail_url="https://i.ytimg.com/vi/fresh-5m/hqdefault.jpg",
                ),
                WatchedContentItem(
                    item_id="base-1",
                    title="Baseline Video",
                    url="https://www.youtube.com/watch?v=base-1",
                    published_at=now - timedelta(hours=3),
                ),
            ],
            etag='"e3"',
            adapter="youtube_atom",
        ),
    ]

    async def fake_fetcher(_url: str) -> CreatorFetchResult:
        return cycle_results.pop(0)

    assert await poll_creator_watch(svc, fetcher=fake_fetcher, delay_seconds=0, now=now) == 0
    assert await poll_creator_watch(svc, fetcher=fake_fetcher, delay_seconds=0, now=now) == 0
    assert await poll_creator_watch(svc, fetcher=fake_fetcher, delay_seconds=0, now=now) == 0
    assert await poll_creator_watch(svc, fetcher=fake_fetcher, delay_seconds=0, now=now) == 1

    feed = svc.get_feed(safe_mode_enabled=False)
    assert len(feed) == 1
    assert feed[0]["title"] == "Demo YT"
    assert feed[0]["message"] == "Just Dropped!"
    assert feed[0]["creatorUrl"] == "https://www.youtube.com/channel/UC1234567890abcdefghijkl"


@pytest.mark.asyncio
async def test_scheduler_starts_music_watch_without_env_flag(tmp_path: Path, monkeypatch):
    monkeypatch.delenv("IMAGEX_MUSIC_LAB", raising=False)
    svc = NotificationsService(data_dir=tmp_path)
    scheduler = NotificationsScheduler(svc, "6.0.0")
    scheduler.start()
    try:
        task_names = {t.get_name() for t in scheduler._tasks}
        assert "imagex-notif-creators" in task_names
        assert "imagex-notif-music" in task_names
    finally:
        await scheduler.stop()
