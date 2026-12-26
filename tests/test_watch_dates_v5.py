"""Regression and contract tests for watch-dates v5 (UTC-3 safety, canonicalization, JSON-LD, YouTube, locking)."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from src.server.media_dates_cache import MediaDatesCache, canonicalize_media_url
from src.server.notifications_store import NotificationsStore
from src.server import profile_hub_publication_dates as pub_dates
from src.server import profile_hub_watch as watch_mod
from src.server import profile_hub_watch_sources as watch_sources
from src.server import video_portal_engine as vpe
from src.server import watch_html_cache as html_cache


NOW = datetime(2026, 12, 26, 12, 0, 0, tzinfo=timezone.utc)


def test_day_precision_stored_and_read_as_yyyy_mm_dd(tmp_path: Path):
    store = NotificationsStore(tmp_path)
    cache = MediaDatesCache(store)
    url = "https://www.youtube.com/watch?v=dQw4w9WgXcQ"

    saved = cache.upsert_media_date(
        url=url,
        provider="youtube",
        published_at="2026-10-14T00:00:00+00:00",
        date_precision="day",
        date_source="youtube_microformat",
        status="ok",
        now=NOW,
    )
    assert saved is not None
    assert saved["published_at"] == "2026-10-14"

    # Simulate legacy row written with T00:00:00+00:00 directly in SQLite
    legacy_url = "https://www.youtube.com/watch?v=legacy12345"
    store.upsert_media_date(
        canonical_url=legacy_url,
        provider="youtube",
        published_at="2026-09-01T00:00:00+00:00",
        date_precision="day",
        date_source="json_ld",
        status="ok",
        fetched_at=NOW.isoformat(),
        expires_at=(NOW + timedelta(days=30)).isoformat(),
    )
    hits = cache.get_cached_dates([legacy_url], now=NOW)
    assert hits[legacy_url]["published_at"] == "2026-09-01"


def test_canonicalize_media_url_youtube_shorties_regional_and_tracking(monkeypatch):
    # YouTube variants collapse to single canonical URL
    assert (
        canonicalize_media_url("https://youtu.be/abcDEF12345?t=45&si=secret")
        == "https://www.youtube.com/watch?v=abcDEF12345"
    )
    assert (
        canonicalize_media_url("https://m.youtube.com/watch?v=abcDEF12345&feature=share&pp=xyz")
        == "https://www.youtube.com/watch?v=abcDEF12345"
    )
    assert (
        canonicalize_media_url("https://www.youtube.com/shorts/abcDEF12345?utm_source=feed")
        == "https://www.youtube.com/watch?v=abcDEF12345"
    )

    # /shorties/<viewkey> -> /view_video.php?viewkey=<viewkey> and regional subdomains -> www.
    monkeypatch.setattr(
        "src.server.connector_registry.native_adapter_for_url",
        lambda url: object() if "portal-example.test" in url else None,
    )
    monkeypatch.setattr(
        "src.server.connector_registry.find_connector_for_url",
        lambda url: None,
    )
    assert (
        canonicalize_media_url("https://pt.portal-example.test/shorties/ph123abc?utm_source=x&pkey=999")
        == "https://www.portal-example.test/view_video.php?viewkey=ph123abc"
    )
    assert (
        canonicalize_media_url("https://es.portal-example.test/view_video.php?viewkey=ph123abc&t=12&utm_campaign=z")
        == "https://www.portal-example.test/view_video.php?viewkey=ph123abc"
    )
    assert (
        canonicalize_media_url("https://m.portal-example.test/view_video.php?viewkey=ph123abc")
        == "https://www.portal-example.test/view_video.php?viewkey=ph123abc"
    )


def test_date_candidate_parser_expanded_formats_and_youtube_datetext():
    # Lowercase z and optional seconds
    p_iso = pub_dates._parse_portal_tube_date_candidate("2026-10-14T15:30z", now=NOW)
    assert p_iso is not None
    assert p_iso["value"] == "2026-10-14T15:30:00Z"
    assert p_iso["precision"] is None

    # Compact YYYYMMDD
    p_compact = pub_dates._parse_portal_tube_date_candidate("20261014", now=NOW)
    assert p_compact == {"raw": "20261014", "value": "2026-10-14", "precision": "day"}

    # RFC-2822
    p_rfc = pub_dates._parse_portal_tube_date_candidate("Wed, 14 Oct 2026 15:30:00 +0000", now=NOW)
    assert p_rfc is not None
    assert p_rfc["value"] == "2026-10-14T15:30:00Z"

    # YouTube dateText EN & PT-BR
    assert pub_dates._parse_youtube_date_text("Oct 14, 2026", now=NOW)["value"] == "2026-10-14"
    assert pub_dates._parse_youtube_date_text("Premiered Oct 14, 2026", now=NOW)["value"] == "2026-10-14"
    assert pub_dates._parse_youtube_date_text("14 de out. de 2026", now=NOW)["value"] == "2026-10-14"
    assert pub_dates._parse_youtube_date_text("Publicado em 14 de outubro de 2026", now=NOW)["value"] == "2026-10-14"


def test_jsonld_prioritizes_video_object_and_generic_excludes_comments():
    payload = {
        "@context": "https://schema.org",
        "@type": "WebPage",
        "datePublished": "2020-01-01",
        "mainEntity": {
            "@type": "VideoObject",
            "uploadDate": "2026-11-20T08:15:00Z",
        },
    }
    found = vpe._find_jsonld_video_object(payload)
    assert found is not None
    assert found["@type"] == "VideoObject"
    assert found["uploadDate"] == "2026-11-20T08:15:00Z"
    assert list(pub_dates._iter_json_ld_dates(payload))[0] == "2026-11-20T08:15:00Z"

    html = """
    <html><body>
      <header><time datetime="2020-01-01">Old header</time></header>
      <div class="comments"><time datetime="2026-12-25">Comment date</time></div>
      <div class="related-videos"><time datetime="2026-12-24">Related date</time></div>
      <main><article><time datetime="2026-10-05">Real post</time></article></main>
      <footer><time datetime="2019-01-01">Footer</time></footer>
    </body></html>
    """
    parsed = pub_dates.extract_generic_item_publication_date(html, now=NOW)
    assert parsed is not None
    assert parsed["value"] == "2026-10-05"


def test_youtube_watch_data_microformat_and_datetext_fallback():
    vid = "abcDEF12345"
    html_micro = f"""
    <html><body>
    <script>var ytInitialPlayerResponse = {{
      "videoDetails": {{"videoId": "{vid}", "title": "T", "channelId": "UC1234567890", "author": "Chan"}},
      "microformat": {{"playerMicroformatRenderer": {{"publishDate": "2026-10-14", "uploadDate": "2026-10-13"}}}}
    }};</script>
    <script>var ytInitialData = {{"contents": {{"twoColumnWatchNextResults": {{}}}}}};</script>
    </body></html>
    """
    res_micro = watch_sources.youtube_watch_data(vid, html_micro)
    assert res_micro["details"]["upload_date"] == "2026-10-14"
    assert isinstance(res_micro["details"]["upload_date"], str)

    html_datetext = f"""
    <html><body>
    <script>var ytInitialPlayerResponse = {{
      "videoDetails": {{"videoId": "{vid}", "title": "T2", "channelId": "UC1234567890", "author": "Chan"}}
    }};</script>
    <script>var ytInitialData = {{
      "contents": {{"twoColumnWatchNextResults": {{"results": {{"results": {{"contents": [
        {{"videoPrimaryInfoRenderer": {{"dateText": {{"simpleText": "Premiered Oct 14, 2026"}}}}}}
      ]}}}}}}}}
    }};</script>
    </body></html>
    """
    res_dt = watch_sources.youtube_watch_data(vid, html_datetext)
    assert res_dt["details"]["upload_date"] == "2026-10-14"


def test_portal_state_watch_data_validates_created_and_converts_ms(monkeypatch):
    monkeypatch.setattr(
        "src.server.profile_hub_workers._extract_window_initials",
        lambda html: {
            "videoModel": {
                "id": 42,
                "title": "Demo",
                "created": 1760455800000,  # ms epoch -> 2025-10-14T15:30:00Z
            }
        },
    )
    src = SimpleNamespace(id="portal_state", identity="42")
    res = watch_sources._portal_state_watch_data(src, "<html></html>", "https://example.test/videos/demo-42")
    assert isinstance(res["details"]["upload_date"], str)
    assert res["details"]["upload_date"].startswith("2025-10-14T")

    # Out-of-range created timestamp falls back to JSON-LD
    monkeypatch.setattr(
        "src.server.profile_hub_workers._extract_window_initials",
        lambda html: {
            "videoModel": {
                "id": 43,
                "title": "FutureBad",
                "created": 4102444800,  # 2100-01-01
            }
        },
    )
    src2 = SimpleNamespace(id="portal_state", identity="43")
    html_ld = '<script type="application/ld+json">{"@type":"VideoObject","uploadDate":"2026-08-12"}</script>'
    res2 = watch_sources._portal_state_watch_data(src2, html_ld, "https://example.test/videos/demo-43")
    assert res2["details"]["upload_date"] == "2026-08-12"


@pytest.mark.asyncio
async def test_profile_hub_watch_read_through_and_default_fields(tmp_path: Path, monkeypatch):
    store = NotificationsStore(tmp_path)
    cache = MediaDatesCache(store)
    url = "https://www.youtube.com/watch?v=readthru123"
    cache.upsert_media_date(
        url=url,
        provider="youtube",
        published_at="2026-10-14",
        date_precision="day",
        date_source="youtube_microformat",
        status="ok",
    )
    monkeypatch.setattr(pub_dates, "get_media_dates_cache", lambda store=None: cache)

    cached_val = pub_dates.read_cached_watch_upload_date_sync(url)
    assert cached_val == "2026-10-14"

    monkeypatch.setattr(
        watch_mod,
        "read_watch_data",
        AsyncMock(return_value={"details": {"title": "Only Title"}}),
    )
    monkeypatch.setattr(watch_mod, "get_content_safety_service", lambda: SimpleNamespace(is_enabled=lambda: False))
    payload = await watch_mod.get_video_details(url)
    assert payload["status"] == "ready"
    assert payload["title"] == "Only Title"
    assert payload["tags"] == []
    assert payload["categories"] == []
    assert payload["upload_date"] is None
    assert payload["view_count_text"] is None


def test_watch_html_cache_thread_safe(monkeypatch):
    fake_safety = SimpleNamespace(
        is_enabled=lambda: False,
        get_revision=lambda: 1,
        assert_url_allowed=lambda url, allow_safe_asset_rescue=True: None,
    )
    monkeypatch.setattr(html_cache, "get_content_safety_service", lambda: fake_safety)
    html_cache.clear_watch_html_cache()

    def worker(i: int) -> None:
        u = f"https://example.test/video/{i}"
        html_cache.put_cached_watch_html(u, u, f"<html>{i}</html>")
        got = html_cache.get_cached_watch_html(u)
        assert got is None or got[1] == f"<html>{i}</html>"

    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(worker, range(64)))


def test_parse_portal_video_cards_strict_watch_scope_and_three_state_author():
    desc_scoped = vpe.VideoPortalDescriptor(
        id="scoped_test",
        display_name="Scoped",
        domains=["scoped.test"],
        canonical_origin="https://scoped.test",
        video_cards={
            "containerSelector": "#related",
            "cardSelector": ".card",
            "titleLinkSelector": ".t a",
            "authorLinkSelector": "",
        },
        routing={"videoIdRegex": r"/video/(\d+)"},
    )
    html_missing_container = """
    <div class="card"><div class="t"><a href="/video/1">Outside</a></div><a href="/user/bob">Bob</a></div>
    """
    assert vpe.parse_portal_video_cards(html_missing_container, "https://scoped.test", desc_scoped, strict_watch_scope=True) == []

    html_with_container = """
    <div id="related">
      <div class="card"><div class="t"><a href="/video/2">Inside</a></div><a href="/user/alice">Alice</a></div>
    </div>
    <div class="card"><div class="t"><a href="/video/3">Outside</a></div></div>
    """
    cards = vpe.parse_portal_video_cards(html_with_container, "https://scoped.test", desc_scoped, strict_watch_scope=True)
    assert [c["id"] for c in cards] == ["2"]
    assert cards[0]["authorName"] == ""


def test_extract_portal_watch_data_upload_date_fallback():
    desc = vpe.VideoPortalDescriptor(
        id="wp_test",
        display_name="WP",
        domains=["wp.test"],
        canonical_origin="https://wp.test",
        routing={"videoIdRegex": r"/video/(\d+)"},
    )
    html = """
    <html><head>
      <meta property="video:release_date" content="2026-09-10T00:00:00z" />
      <script type="application/ld+json">{"@type":"VideoObject","name":"Test Vid"}</script>
    </head><body></body></html>
    """
    data = vpe.extract_portal_watch_data(html, "https://wp.test/video/123", desc)
    assert data["details"]["upload_date"] == "2026-09-10T00:00:00Z"
