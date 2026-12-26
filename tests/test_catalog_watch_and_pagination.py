"""Unit & integration tests for catalog AJAX/JSON pagination, totalAlbums, DOM isolation,
/recent/ auto-resolution, CDN HEAD Last-Modified probing, anti-monotonic-ID guards, and ViperGirls."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from email.utils import format_datetime
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import httpx
import pytest

from src.server.connector_registry import CatalogDescriptor
from src.server.creator_watch_adapters import (
    CreatorFetchResult,
    WatchedContentItem,
    detect_creator_adapter,
    fetch_catalog_entity_head,
    fetch_forum_member,
    probe_thumbnail_last_modified,
)
from src.server.gallery_catalog_engine import (
    clear_catalog_pagination_cache,
    parse_catalog_html_items,
    read_catalog_entity_profile,
)
from src.server.media_dates_cache import MediaDatesCache
from src.server.notifications_pollers import poll_creator_watch
from src.server.notifications_service import NotificationsService, _normalize_url
from src.server.notifications_store import NotificationsStore
from src.server.profile_hub_recent import _read_recent_visual_profile
from src.server.profile_hub_service import _scan_catalog_profile
from src.server.watch_change_detector import evaluate_target_changes


def _noop_safety():
    return SimpleNamespace(
        assert_source_allowed=lambda *a, **kw: None,
        assert_url_allowed=lambda *a, **kw: None,
        is_enabled=lambda: False,
        get_revision=lambda: 0,
    )


def _make_pornpics_descriptor(*, stale: bool = False) -> CatalogDescriptor:
    if stale:
        # Mirrors older auto-discovered connectors.local.json lacking albumPathSegment / tile / searchApiPath
        return CatalogDescriptor(
            id="pornpics_com",
            display_name="PornPics",
            base_url="https://www.pornpics.com",
            domains=("pornpics.com",),
            root_mode="latest_feed",
            browse={"searchPathTemplate": "/?q={query}&page={page}"},
            selectors={"cardSelector": "li.thumbwook"},
        )
    return CatalogDescriptor(
        id="pornpics_com",
        display_name="PornPics",
        base_url="https://www.pornpics.com",
        domains=("pornpics.com",),
        root_mode="api_list",
        browse={
            "albumPathSegment": "/galleries/",
            "searchApiPath": "/search/srch.php",
            "jsonOffsetPagination": True,
            "pageSize": 20,
            "thumbUpgrade": ["/460/", "/1280/"],
        },
        selectors={"tile": "ul#tiles li.thumbwook"},
    )


def _make_hdpornpics_descriptor() -> CatalogDescriptor:
    # Mirrors real stale connectors.local.json where cardSelector points at the outer ul.container
    return CatalogDescriptor(
        id="hdpornpics_com",
        display_name="HDPornPics",
        base_url="https://www.hdpornpics.com",
        domains=("hdpornpics.com",),
        root_mode="latest_feed",
        browse={"searchPathTemplate": "/search?q={query}&page={page}"},
        selectors={"cardSelector": "ul.container"},
    )


def _build_gallery_tiles_html(
    prefix: str,
    count: int,
    *,
    album_seg: str = "/galleries/",
    host: str = "https://www.pornpics.com",
    include_ads: bool = False,
    include_related: bool = False,
    extra_script: str = "",
    json_ld_total: int | None = None,
    list_id: str = "tiles",
) -> str:
    tiles = []
    for i in range(1, count + 1):
        gid = 90000000 + i
        tiles.append(
            f'<li class="thumbwook">'
            f'<a href="{host}{album_seg}{prefix}-{i}-{gid}/">'
            f'<img src="https://cdni.pornpics.com/460/1/1/{gid}/{gid}_001.jpg" alt="{prefix.title()} Gallery {i}" />'
            f'</a></li>'
        )
    if include_ads:
        tiles.append(
            '<li class="thumbwook">'
            '<a href="https://sponsor.example.net/offer/1">'
            '<img src="https://sponsor.example.net/ad1.jpg" alt="Sponsor Ad 1" />'
            '</a></li>'
        )
        tiles.append(
            '<li class="thumbwook">'
            f'<a href="{host}/to/promo-2">'
            '<img src="https://cdni.pornpics.com/460/promo2.jpg" alt="Promo Ad 2" />'
            '</a></li>'
        )
    ld_block = ""
    if json_ld_total is not None:
        ld_data = {
            "@context": "https://schema.org",
            "@type": "Person",
            "name": "Kylie Shay",
            "additionalProperty": [
                {"@type": "PropertyValue", "name": "photos", "value": "1420"},
                {"@type": "PropertyValue", "name": "galleries", "value": str(json_ld_total)},
            ],
        }
        ld_block = f'<script type="application/ld+json">{json.dumps(ld_data)}</script>'
    related_block = ""
    if include_related:
        related_block = (
            '<div class="related-galleries">'
            '<h3>Related Galleries</h3>'
            f'<ul><li class="thumbwook"><a href="{host}{album_seg}other-model-99999999/">'
            '<img src="https://cdni.pornpics.com/460/other.jpg" alt="Other Model" />'
            '</a></li></ul></div>'
        )
    return (
        f'<html><head><title>Kylie Shay</title>{ld_block}<script>{extra_script}</script></head>'
        f'<body><h1>Kylie Shay</h1><ul id="{list_id}" class="{list_id}">{"".join(tiles)}</ul>{related_block}</body></html>'
    )


def _make_api_rows(prefix: str, start: int, count: int) -> list[dict]:
    rows = []
    for i in range(start, start + count):
        gid = 90000000 + i
        rows.append({
            "gid": str(gid),
            "g_url": f"https://www.pornpics.com/galleries/{prefix}-{i}-{gid}/",
            "t_url": f"https://cdni.pornpics.com/460/1/1/{gid}/{gid}_001.jpg",
            "desc": f"{prefix.title()} Gallery {i}",
        })
    return rows


def test_pornpics_ajax_search_pagination_and_no_double_encoding():
    clear_catalog_pagination_cache()
    desc = _make_pornpics_descriptor(stale=False)

    p1_html = _build_gallery_tiles_html(
        "kylie-shay",
        20,
        json_ld_total=38,
        extra_script="var PP_PAGE_TYPE = 'search'; var PP_SUBTYPE = 'models'; var P_MAX = 2; var QUERY = 'kylie+shay'; var PP_LANG = 'en';",
    )
    p2_rows = _make_api_rows("kylie-shay", 21, 18)

    async def handler(request: httpx.Request) -> httpx.Response:
        full_u = str(request.url)
        if request.url.path == "/pornstars/kylie-shay/":
            return httpx.Response(200, text=p1_html, request=request)
        if request.url.path == "/search/srch.php":
            assert "%2B" not in full_u.upper(), f"Double-encoded query detected: {full_u}"
            assert request.url.params.get("q") == "kylie shay"
            assert request.url.params.get("offset") == "20"
            assert request.url.params.get("limit") == "20"
            assert request.headers.get("X-Requested-With") == "XMLHttpRequest"
            return httpx.Response(200, json=p2_rows, request=request)
        return httpx.Response(404, request=request)

    async def _run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler), follow_redirects=True) as client:
            with patch("src.server.gallery_catalog_engine.get_content_safety_service", return_value=_noop_safety()):
                p1 = await read_catalog_entity_profile(client, desc, "https://www.pornpics.com/pornstars/kylie-shay/", page=1)
                assert p1["totalAlbums"] == 38
                assert len(p1["albums"]) == 20
                assert p1["hasMore"] is True
                assert p1["nextPage"] == 2
                assert p1["nextPageUrl"] is None

                p2 = await read_catalog_entity_profile(client, desc, "https://www.pornpics.com/pornstars/kylie-shay/", page=2)
                assert p2["totalAlbums"] == 38
                assert len(p2["albums"]) == 18
                assert p2["hasMore"] is False
                assert p2["nextPage"] is None
                assert p2["nextPageUrl"] is None

                # Cache miss (e.g. server restart) still resolves page 2 cleanly
                clear_catalog_pagination_cache()
                p2_miss = await read_catalog_entity_profile(client, desc, "https://www.pornpics.com/pornstars/kylie-shay/", page=2)
                assert len(p2_miss["albums"]) == 18
                assert p2_miss["totalAlbums"] == 38

    asyncio.run(_run())


def test_pornpics_category_offset_json_pagination():
    clear_catalog_pagination_cache()
    desc = _make_pornpics_descriptor(stale=True)
    p1_html = _build_gallery_tiles_html(
        "ass",
        20,
        extra_script="var PP_PAGE_TYPE = 'category'; var P_MAX = 2; var PP_LANG = 'en';",
    )
    p2_rows = _make_api_rows("ass", 21, 20)

    async def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/ass/" and not request.url.params.get("offset"):
            return httpx.Response(200, text=p1_html, request=request)
        if request.url.path == "/ass/" and request.url.params.get("offset") == "20":
            assert request.url.params.get("limit") == "20"
            assert request.headers.get("X-Requested-With") == "XMLHttpRequest"
            return httpx.Response(200, json=p2_rows, request=request)
        return httpx.Response(404, request=request)

    async def _run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler), follow_redirects=True) as client:
            with patch("src.server.gallery_catalog_engine.get_content_safety_service", return_value=_noop_safety()):
                p1 = await read_catalog_entity_profile(client, desc, "https://www.pornpics.com/ass/", page=1)
                assert p1["hasMore"] is True
                assert p1["nextPageUrl"] is None
                # Even on stale connector after cache clear, page 2 re-probes page 1 HTML and paginates via JSON
                clear_catalog_pagination_cache()
                p2 = await read_catalog_entity_profile(client, desc, "https://www.pornpics.com/ass/", page=2)
                assert len(p2["albums"]) == 20
                assert p2["hasMore"] is False

    asyncio.run(_run())


def test_recent_visual_profile_preserves_total_albums_across_pages():
    desc = _make_pornpics_descriptor(stale=False)
    p1_res = {
        "source": "pornpics_com",
        "source_url": "https://www.pornpics.com/pornstars/kylie-shay/",
        "name": "Kylie Shay",
        "avatarUrl": "",
        "entityKind": "artist",
        "albums": [{"url": f"https://www.pornpics.com/galleries/g-{i}/", "title": f"G {i}", "thumbnailUrl": "https://cdn/1.jpg", "type": "album", "mediaType": "album"} for i in range(20)],
        "gifs": [],
        "relatedEntities": [],
        "page": 1,
        "hasMore": True,
        "nextPage": 2,
        "nextPageUrl": None,
        "totalAlbums": 38,
    }
    p2_res_no_total = {
        **p1_res,
        "albums": [{"url": f"https://www.pornpics.com/galleries/g-{i}/", "title": f"G {i}", "thumbnailUrl": "https://cdn/1.jpg", "type": "album", "mediaType": "album"} for i in range(20, 38)],
        "page": 2,
        "hasMore": False,
        "nextPage": None,
    }
    p2_res_no_total.pop("totalAlbums")

    async def _run():
        with patch("src.server.profile_hub_recent.read_catalog_entity_profile", return_value=p1_res):
            r1 = await _read_recent_visual_profile("https://www.pornpics.com/pornstars/kylie-shay/", desc, page=1)
            assert r1["profile_data"]["stats"]["albums"] == 38
        with patch("src.server.profile_hub_recent.read_catalog_entity_profile", return_value=p2_res_no_total):
            r2 = await _read_recent_visual_profile("https://www.pornpics.com/pornstars/kylie-shay/", desc, page=2)
            assert "albums" not in r2["profile_data"]["stats"], "page 2 must not clobber page 1 totalAlbums"

    asyncio.run(_run())


def test_scan_catalog_profile_completes_multipage_ajax_without_duplicate_abort():
    desc = _make_pornpics_descriptor(stale=False)
    calls: list[int] = []

    async def fake_read(client, descriptor, url, *, page=1, name_hint="", page_url=None):
        calls.append(page)
        if page == 1:
            return {
                "source": descriptor.id,
                "source_url": "https://www.pornpics.com/pornstars/kylie-shay/",
                "name": "Kylie Shay",
                "avatarUrl": "",
                "entityKind": "artist",
                "albums": [{"url": f"https://www.pornpics.com/galleries/g-{i}/", "title": f"G {i}", "thumbnailUrl": "https://cdn/1.jpg", "type": "album", "mediaType": "album"} for i in range(20)],
                "gifs": [],
                "relatedEntities": [],
                "page": 1,
                "hasMore": True,
                "nextPage": 2,
                "nextPageUrl": None,
            }
        return {
            "source": descriptor.id,
            "source_url": "https://www.pornpics.com/pornstars/kylie-shay/",
            "name": "Kylie Shay",
            "avatarUrl": "",
            "entityKind": "artist",
            "albums": [{"url": f"https://www.pornpics.com/galleries/g-{i}/", "title": f"G {i}", "thumbnailUrl": "https://cdn/1.jpg", "type": "album", "mediaType": "album"} for i in range(20, 38)],
            "gifs": [],
            "relatedEntities": [],
            "page": 2,
            "hasMore": False,
            "nextPage": None,
            "nextPageUrl": None,
        }

    async def _run():
        with patch("src.server.profile_hub_service.read_catalog_entity_profile", side_effect=fake_read), \
             patch("src.server.profile_hub_service.find_connector_for_url", return_value=desc):
            res = await _scan_catalog_profile("https://www.pornpics.com/pornstars/kylie-shay/", desc)
            assert calls == [1, 2]
            assert len(res["canonical_albums"]) == 38
            assert res.get("discovery_errors") == []

    asyncio.run(_run())


def test_dom_isolation_drops_ads_and_related_on_stale_connector():
    stale_desc = _make_pornpics_descriptor(stale=True)
    html = _build_gallery_tiles_html(
        "kylie-shay",
        20,
        include_ads=True,
        include_related=True,
    )
    items, _ = parse_catalog_html_items(html, stale_desc, base_url="https://www.pornpics.com/pornstars/kylie-shay/")
    assert len(items) == 20
    assert all("sponsor.example.net" not in it["albumUrl"] for it in items)
    assert all("/to/" not in it["albumUrl"] for it in items)
    assert all("other-model" not in it["albumUrl"] for it in items)


def test_pornpics_recent_auto_resolution_and_cdn_last_modified_probe(tmp_path: Path):
    desc = _make_pornpics_descriptor(stale=False)
    now = datetime(2026, 12, 26, 15, 0, tzinfo=timezone.utc)
    recent_dt = now - timedelta(hours=3)
    stale_dt = datetime(2026, 8, 7, 10, 27, 41, tzinfo=timezone.utc)

    recent_html = _build_gallery_tiles_html("ass", 3)

    async def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/ass/recent/":
            return httpx.Response(200, text=recent_html, request=request)
        if request.method == "HEAD":
            if "90000001" in str(request.url):
                return httpx.Response(200, headers={"Last-Modified": format_datetime(recent_dt, usegmt=True)}, request=request)
            return httpx.Response(200, headers={"Last-Modified": format_datetime(stale_dt, usegmt=True)}, request=request)
        return httpx.Response(404, request=request)

    store = NotificationsStore(tmp_path)
    cache = MediaDatesCache(store)

    async def _run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler), follow_redirects=True) as client:
            with patch("src.server.connector_registry.find_connector_for_url", return_value=desc), \
                 patch("src.server.creator_watch_adapters.get_media_dates_cache", return_value=cache):
                res = await fetch_catalog_entity_head("https://www.pornpics.com/ass/", client=client, now=now)
                assert res.resolved_feed_url == "https://www.pornpics.com/ass/recent/"
                assert res.section_orders["albums"] == "verified_latest"
                assert len(res.items) == 3

                probed = await probe_thumbnail_last_modified(
                    res.items[:2],
                    entity_url=res.resolved_feed_url,
                    client=client,
                    now=now,
                )
                assert probed[0].date_precision == "exact"
                assert probed[0].published_at is not None
                assert abs((probed[0].published_at - recent_dt).total_seconds()) < 2
                assert probed[1].date_precision == "exact"
                assert probed[1].published_at is not None
                assert abs((probed[1].published_at - stale_dt).total_seconds()) < 2

                cached = cache.get_cached_dates([probed[0].url, probed[1].url], now=now)
                assert cached[probed[0].url]["date_source"] == "cdn_last_modified"
                assert cached[probed[0].url]["date_precision"] == "exact"
                assert cached[probed[1].url]["status"] == "ok"

    asyncio.run(_run())


def test_hdpornpics_non_chronological_119_items_and_fallback():
    desc = _make_hdpornpics_descriptor()
    now = datetime(2026, 12, 26, 15, 0, tzinfo=timezone.utc)
    enabled_at = now - timedelta(days=2)
    base_html = _build_gallery_tiles_html("lexi-luna", 119, album_seg="/pics/", host="https://www.hdpornpics.com", list_id="container")

    async def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/pornstars/lexi-luna/recent/":
            return httpx.Response(302, headers={"Location": "https://www.hdpornpics.com/pornstars/lexi-luna/"}, request=request)
        if request.url.path == "/pornstars/lexi-luna/":
            return httpx.Response(200, text=base_html, request=request)
        return httpx.Response(404, request=request)

    async def _run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler), follow_redirects=True) as client:
            with patch("src.server.connector_registry.find_connector_for_url", return_value=desc):
                res = await fetch_catalog_entity_head("https://www.hdpornpics.com/pornstars/lexi-luna/", client=client, now=now)
                assert res.resolved_feed_url == "https://www.hdpornpics.com/pornstars/lexi-luna/"
                assert "__none__" not in res.resolved_feed_url
                assert res.section_orders["albums"] == "non_chronological"
                assert len(res.items) == 119

    asyncio.run(_run())

    # Internal rotation of 119 seen items -> 0 alerts
    seen = {f"g-{i}" for i in range(1, 120)}
    items_rotated = [
        WatchedContentItem(item_id=f"g-{i}", title=f"G {i}", url=f"https://hdpornpics.com/pics/g-{i}/", published_at=None, kind="album", section="albums")
        for i in list(range(80, 120)) + list(range(1, 80))
    ]
    rep_rot = evaluate_target_changes(
        items_rotated,
        seen_ids_by_section={"albums": seen},
        section_orders={"albums": "non_chronological"},
        enabled_at=enabled_at,
        now=now,
        allow_monotonic_id=False,
        max_age_exact=timedelta(days=14),
    )
    assert rep_rot.fresh_items == []

    # 1 new album with recent CDN Last-Modified -> confirmed via Layer 1 even on non_chronological!
    fresh_item = WatchedContentItem(
        item_id="g-fresh",
        title="Fresh Album",
        url="https://hdpornpics.com/pics/fresh/",
        published_at=now - timedelta(days=1),
        date_precision="exact",
        kind="album",
        section="albums",
    )
    old_retagged = WatchedContentItem(
        item_id="g-old-retag",
        title="Old Re-tagged",
        url="https://hdpornpics.com/pics/old-retag/",
        published_at=datetime(2026, 8, 11, 12, 0, tzinfo=timezone.utc),
        date_precision="exact",
        kind="album",
        section="albums",
    )
    rep_dated = evaluate_target_changes(
        [fresh_item, old_retagged, *items_rotated[:20]],
        seen_ids_by_section={"albums": seen},
        section_orders={"albums": "non_chronological"},
        enabled_at=enabled_at,
        now=now,
        allow_monotonic_id=False,
        max_age_exact=timedelta(days=14),
    )
    assert [it.item_id for it in rep_dated.fresh_items] == ["g-fresh"]

    # Fallback without Last-Modified: requires 2 scans + non-truncated + 1..3 unseen
    undated_new = WatchedContentItem(item_id="g-undated-1", title="Undated 1", url="https://hdpornpics.com/pics/u1/", published_at=None, kind="album", section="albums")
    rep_s1 = evaluate_target_changes(
        [undated_new, *items_rotated[:20]],
        seen_ids_by_section={"albums": seen},
        section_orders={"albums": "non_chronological"},
        enabled_at=enabled_at,
        now=now,
        allow_monotonic_id=False,
        is_truncated=False,
    )
    assert rep_s1.fresh_items == []
    assert rep_s1.needs_fast_recheck is True
    assert "g-undated-1" in rep_s1.updated_pending_candidates["albums"]

    rep_s2 = evaluate_target_changes(
        [undated_new, *items_rotated[:20]],
        seen_ids_by_section={"albums": seen},
        section_orders={"albums": "non_chronological"},
        previous_pending_candidates=rep_s1.updated_pending_candidates,
        enabled_at=enabled_at,
        now=now,
        allow_monotonic_id=False,
        is_truncated=False,
    )
    assert [it.item_id for it in rep_s2.fresh_items] == ["g-undated-1"]
    assert rep_s2.section_reports["albums"].reasons["g-undated-1"] == "layer3_non_chrono_two_scan"

    # Truncated or >3 unseen undated items -> suppressed
    four_new = [
        WatchedContentItem(item_id=f"g-u{i}", title=f"U {i}", url=f"https://hdpornpics.com/pics/u{i}/", published_at=None, kind="album", section="albums")
        for i in range(4)
    ]
    rep_4 = evaluate_target_changes(
        [*four_new, *items_rotated[:20]],
        seen_ids_by_section={"albums": seen},
        section_orders={"albums": "non_chronological"},
        previous_pending_candidates={"albums": {it.item_id: now.isoformat() for it in four_new}},
        enabled_at=enabled_at,
        now=now,
        allow_monotonic_id=False,
        is_truncated=False,
    )
    assert rep_4.fresh_items == []

    rep_trunc = evaluate_target_changes(
        [undated_new, *items_rotated[:20]],
        seen_ids_by_section={"albums": seen},
        section_orders={"albums": "non_chronological"},
        previous_pending_candidates=rep_s1.updated_pending_candidates,
        enabled_at=enabled_at,
        now=now,
        allow_monotonic_id=False,
        is_truncated=True,
    )
    assert rep_trunc.fresh_items == []


def test_allow_monotonic_id_false_ignores_stale_max_nid_and_clears_it():
    now = datetime(2026, 12, 26, 15, 0, tzinfo=timezone.utc)
    items = [
        WatchedContentItem(item_id="g-hi", title="High random ID", url="https://www.pornpics.com/galleries/hi-98139094/", published_at=None, numeric_id=98139094, kind="album", section="albums"),
        WatchedContentItem(item_id="g-lo", title="Low random ID", url="https://www.pornpics.com/galleries/lo-97000000/", published_at=None, numeric_id=97000000, kind="album", section="albums"),
        WatchedContentItem(item_id="g-seen", title="Seen", url="https://www.pornpics.com/galleries/s-97500000/", published_at=None, numeric_id=97500000, kind="album", section="albums"),
    ]
    rep = evaluate_target_changes(
        items,
        seen_ids_by_section={"albums": {"g-seen"}},
        section_orders={"albums": "non_chronological"},
        previous_max_numeric_id={"albums": 97791518},
        now=now,
        allow_monotonic_id=False,
    )
    assert rep.fresh_items == []
    assert "albums" not in rep.updated_max_numeric_id


def test_vipergirls_forum_member_vbulletin_vs_xenforo_routing():
    assert detect_creator_adapter("https://vipergirls.to/threads/123456-title", "viper") == "forum_thread"
    assert detect_creator_adapter("https://vipergirls.to/forums/123-subforum", "viper") == "forum_subforum"
    assert detect_creator_adapter("https://vipergirls.to/members/12345-uploader", "viper") == "forum_member"

    seen_reqs: list[str] = []

    async def handler(request: httpx.Request) -> httpx.Response:
        seen_reqs.append(str(request.url))
        return httpx.Response(200, text="<html><body></body></html>", request=request)

    async def _run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            await fetch_forum_member("https://vipergirls.to/members/12345-uploader", client=client)
            await fetch_forum_member("https://example-forum.org/members/uploader.67890/", client=client)

    asyncio.run(_run())
    assert "search.php?do=finduser&userid=12345&contenttype=vBForum_Thread" in seen_reqs[0]
    assert "/search/member?user_id=67890&content=thread" in seen_reqs[1]


def test_poller_cleans_stale_catalog_monotonic_id_and_reseeds_recent_upgrade(tmp_path: Path):
    svc = NotificationsService(tmp_path)
    svc.update_config({"creatorWatchEnabled": True, "language": "pt-BR"})
    store = svc.store
    now = datetime(2026, 12, 26, 15, 0, tzinfo=timezone.utc)
    tk = f"creator:{_normalize_url('https://www.pornpics.com/ass/')}"
    store.upsert_target(
        tk,
        kind="creator",
        url_or_id="https://www.pornpics.com/ass/",
        display_name="Ass",
        source="pornpics_com",
        adapter="catalog_entity",
        enabled_at=(now - timedelta(days=30)).isoformat(),
        resolved_feed_url="",
        max_numeric_id={"albums": 97791518},
        head_anchors={"albums": ["old-1"]},
    )
    store.mark_seen_batch(tk, [("old-1", None, "albums", 97791518)])

    fake_fetch = CreatorFetchResult(
        items=[
            WatchedContentItem(item_id=f"new-{i}", title=f"New {i}", url=f"https://www.pornpics.com/galleries/new-{i}-9813909{i}/", published_at=None, numeric_id=98139090 + i, kind="album", section="albums")
            for i in range(3)
        ],
        adapter="catalog_entity",
        section_orders={"albums": "verified_latest"},
        resolved_feed_url="https://www.pornpics.com/ass/recent/",
        http_status=200,
    )

    async def _run():
        with patch("src.server.notifications_pollers.fetch_creator_recent_items", return_value=fake_fetch), \
             patch("src.server.notifications_pollers.load_favorite_profiles", return_value=[{"url": "https://www.pornpics.com/ass/", "name": "Ass", "source": "pornpics_com"}]), \
             patch("src.server.notifications_pollers.is_http_watchable_creator", return_value=True):
            res = await poll_creator_watch(svc, now=now, return_details=True)
            assert res["notifiedCount"] == 0
            row = store.get_target(tk)
            assert row is not None
            assert row["max_numeric_id"] == {}
            assert row["resolved_feed_url"] == "https://www.pornpics.com/ass/recent/"
            assert store.get_meta("cleanup_catalog_monotonic_v1")

    asyncio.run(_run())


def test_drift_active_with_allow_monotonic_id_false_never_writes_max_nid():
    now = datetime(2026, 12, 26, 15, 0, tzinfo=timezone.utc)
    enabled_at = now - timedelta(days=5)
    items = [
        WatchedContentItem(
            item_id="fresh-1",
            title="Fresh 1",
            url="https://www.pornpics.com/galleries/fresh-98888888/",
            published_at=now - timedelta(hours=2),
            date_precision="exact",
            numeric_id=98888888,
            kind="album",
            section="albums",
        ),
        *[
            WatchedContentItem(
                item_id=f"u-{i}",
                title=f"U {i}",
                url=f"https://www.pornpics.com/galleries/u-{98000000 + i}/",
                published_at=None,
                numeric_id=98000000 + i,
                kind="album",
                section="albums",
            )
            for i in range(9)
        ],
    ]
    rep = evaluate_target_changes(
        items,
        seen_ids_by_section={"albums": {f"old-{i}" for i in range(10)}},
        section_seen_counts={"albums": 10},
        previous_head_anchors={"albums": ["old-0", "old-1", "old-2"]},
        previous_max_numeric_id={"albums": 97791518, "other_sec": 12345},
        section_orders={"albums": "verified_latest"},
        enabled_at=enabled_at,
        now=now,
        allow_monotonic_id=False,
    )
    assert rep.drift_guard_triggered is True
    assert [it.item_id for it in rep.fresh_items] == ["fresh-1"]
    assert rep.updated_max_numeric_id == {}
    assert rep.section_reports["albums"].new_max_numeric_id is None


def test_probe_thumbnail_last_modified_skips_negative_cache_and_defers_past_cap(tmp_path: Path):
    now = datetime(2026, 12, 26, 15, 0, tzinfo=timezone.utc)
    recent_dt = now - timedelta(hours=2)
    store = NotificationsStore(tmp_path)
    cache = MediaDatesCache(store)

    items = [
        WatchedContentItem(
            item_id=f"g-{i}",
            title=f"G {i}",
            url=f"https://www.pornpics.com/galleries/g-{i}/",
            thumbnail_url=f"https://cdni.pornpics.com/460/1/1/g-{i}.jpg",
            published_at=None,
            kind="album",
            section="albums",
        )
        for i in range(1, 18)
    ]
    for it in items[:8]:
        cache.upsert_media_date(
            url=it.url,
            provider="www.pornpics.com",
            published_at=None,
            date_precision="unknown",
            date_source="cdn_last_modified",
            status="not_found",
            now=now,
        )

    head_hits: list[str] = []

    async def handler(request: httpx.Request) -> httpx.Response:
        head_hits.append(str(request.url))
        return httpx.Response(200, headers={"Last-Modified": format_datetime(recent_dt, usegmt=True)}, request=request)

    async def _run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            with patch("src.server.creator_watch_adapters.get_media_dates_cache", return_value=cache):
                probed = await probe_thumbnail_last_modified(items, entity_url="https://www.pornpics.com/ass/", client=client, now=now, max_checks=8)
                assert len(head_hits) == 8
                assert probed[8].published_at is not None
                assert probed[8].date_precision == "exact"
                assert probed[16].probe_status == "deferred"
                assert probed[16].published_at is None

                rep = evaluate_target_changes(
                    [probed[16]],
                    seen_ids_by_section={"albums": {"old-1"}},
                    previous_head_anchors={"albums": ["old-1"]},
                    section_orders={"albums": "verified_latest"},
                    now=now,
                    allow_monotonic_id=False,
                )
                assert rep.fresh_items == []
                assert rep.items_to_mark_seen == []
                assert rep.section_reports["albums"].reasons["g-17"] == "cdn_probe_deferred"

    asyncio.run(_run())


def test_scan_catalog_profile_stops_when_server_repeats_identical_items():
    desc = _make_pornpics_descriptor(stale=False)
    calls: list[int] = []

    async def fake_read(client, descriptor, url, *, page=1, name_hint="", page_url=None):
        calls.append(page)
        return {
            "source": descriptor.id,
            "source_url": "https://www.pornpics.com/ass/",
            "name": "Ass",
            "avatarUrl": "",
            "entityKind": "category",
            "albums": [{"url": f"https://www.pornpics.com/galleries/g-{i}/", "title": f"G {i}", "thumbnailUrl": "https://cdn/1.jpg", "type": "album", "mediaType": "album"} for i in range(20)],
            "gifs": [],
            "relatedEntities": [],
            "page": page,
            "hasMore": True,
            "nextPage": page + 1,
            "nextPageUrl": None,
        }

    async def _run():
        with patch("src.server.profile_hub_service.read_catalog_entity_profile", side_effect=fake_read), \
             patch("src.server.profile_hub_service.find_connector_for_url", return_value=desc):
            res = await _scan_catalog_profile("https://www.pornpics.com/ass/", desc)
            assert calls == [1, 2]
            assert len(res["canonical_albums"]) == 20
            assert "albums" in (res.get("discovery_errors") or [])

    asyncio.run(_run())


def test_ajax_page_raises_on_http_error_and_invalid_json():
    clear_catalog_pagination_cache()
    desc = _make_pornpics_descriptor(stale=False)
    p1_html = _build_gallery_tiles_html(
        "kylie-shay",
        20,
        json_ld_total=38,
        extra_script="var PP_PAGE_TYPE = 'search'; var P_MAX = 2; var QUERY = 'kylie+shay'; var PP_LANG = 'en';",
    )
    mode = {"status": 500, "body": "error"}

    async def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/pornstars/kylie-shay/":
            return httpx.Response(200, text=p1_html, request=request)
        if request.url.path == "/search/srch.php":
            return httpx.Response(mode["status"], text=mode["body"], request=request)
        return httpx.Response(404, request=request)

    async def _run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler), follow_redirects=True) as client:
            with patch("src.server.gallery_catalog_engine.get_content_safety_service", return_value=_noop_safety()):
                await read_catalog_entity_profile(client, desc, "https://www.pornpics.com/pornstars/kylie-shay/", page=1)
                with pytest.raises(httpx.HTTPStatusError):
                    await read_catalog_entity_profile(client, desc, "https://www.pornpics.com/pornstars/kylie-shay/", page=2)
                mode["status"] = 200
                mode["body"] = "<html>challenge</html>"
                with pytest.raises(ValueError):
                    await read_catalog_entity_profile(client, desc, "https://www.pornpics.com/pornstars/kylie-shay/", page=2)

    asyncio.run(_run())


def test_pmax_1_with_fewer_items_than_total_returns_has_more_false():
    clear_catalog_pagination_cache()
    desc = _make_pornpics_descriptor(stale=False)
    p1_html = _build_gallery_tiles_html(
        "kylie-shay",
        15,
        json_ld_total=38,
        extra_script="var PP_PAGE_TYPE = 'search'; var P_MAX = 1; var QUERY = 'kylie+shay'; var PP_LANG = 'en';",
    )

    async def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text=p1_html, request=request)

    async def _run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler), follow_redirects=True) as client:
            with patch("src.server.gallery_catalog_engine.get_content_safety_service", return_value=_noop_safety()):
                p1 = await read_catalog_entity_profile(client, desc, "https://www.pornpics.com/pornstars/kylie-shay/", page=1)
                assert p1["hasMore"] is False
                assert p1["nextPage"] is None

    asyncio.run(_run())


def test_recent_probe_preserves_query_rejects_cross_host_and_vbulletin_dot_digits():
    desc = _make_pornpics_descriptor(stale=False)
    probed_urls: list[str] = []
    base_html = _build_gallery_tiles_html("ass", 3)

    async def handler(request: httpx.Request) -> httpx.Response:
        probed_urls.append(str(request.url))
        if request.url.path == "/ass/recent/":
            return httpx.Response(302, headers={"Location": "https://evil.example/ass/recent/"}, request=request)
        if request.url.host == "evil.example":
            return httpx.Response(200, text=base_html, request=request)
        if request.url.path == "/ass/":
            return httpx.Response(200, text=base_html, request=request)
        return httpx.Response(404, request=request)

    async def _run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler), follow_redirects=True) as client:
            with patch("src.server.connector_registry.find_connector_for_url", return_value=desc):
                res = await fetch_catalog_entity_head("https://www.pornpics.com/ass/?filter=1", client=client)
                assert probed_urls[0] == "https://www.pornpics.com/ass/recent/?filter=1"
                assert res.resolved_feed_url == "https://www.pornpics.com/ass/?filter=1"
                assert res.section_orders["albums"] == "non_chronological"

        vb_reqs: list[str] = []

        async def vb_handler(request: httpx.Request) -> httpx.Response:
            vb_reqs.append(str(request.url))
            return httpx.Response(200, text="<html><body></body></html>", request=request)

        async with httpx.AsyncClient(transport=httpx.MockTransport(vb_handler)) as vb_client:
            await fetch_forum_member("https://vipergirls.to/members/12345-user.2020/", client=vb_client)
        assert "search.php?do=finduser&userid=12345&contenttype=vBForum_Thread" in vb_reqs[0]

    asyncio.run(_run())


def test_related_container_with_inner_ul_container_is_still_excluded():
    desc = _make_hdpornpics_descriptor()
    html = (
        '<html><body>'
        '<ul id="container" class="container">'
        '<li><a href="https://www.hdpornpics.com/pics/own-1/"><img src="https://cdn.hdpornpics.com/1.jpg" alt="Own 1" /></a></li>'
        '</ul>'
        '<div class="related-galleries"><ul id="container" class="container">'
        '<li><a href="https://www.hdpornpics.com/pics/related-2/"><img src="https://cdn.hdpornpics.com/2.jpg" alt="Related 2" /></a></li>'
        '</ul></div>'
        '</body></html>'
    )
    items, _ = parse_catalog_html_items(html, desc, base_url="https://www.hdpornpics.com/pornstars/lexi-luna/")
    assert [it["albumUrl"] for it in items] == ["https://www.hdpornpics.com/pics/own-1/"]
