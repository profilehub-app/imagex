"""End-to-end mocked tests for zero-config auto-discovery, 4-layer change detection,
adaptive cadence, rich notifications, and canonical deep-link routing across all 9 archetypes.

Zero live network calls. All state (IMAGEX_DATA_DIR, IMAGEX_CONNECTORS_FILE, Safe Mode)
is strictly isolated per test using tmp_path + monkeypatch.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from fastapi import FastAPI
from fastapi.testclient import TestClient
import httpx
import pytest

from src.server import connector_autodiscover as cad
from src.server import connector_registry
from src.server import content_safety_service as css_mod
from src.server import creator_watch_adapters as cwa
from src.server import notifications_pollers as np_mod
from src.server import notifications_router as nr_mod
from src.server import x_watch_adapter as xwa
from src.server.gallery_catalog_engine import (
    clear_gallery_detail_cache,
    extract_gallery_entity_metadata,
    read_catalog_gallery_detail,
)
from src.server.notifications_router import create_notifications_router
from src.server.notifications_service import NotificationsService
from src.server.original_image_resolver import is_image_viewer_url
from src.server.profile_hub_publication_dates import normalize_portal_grid_added_to_utc
from src.server.profile_hub_recent import extract_portal_grid_albums_lexbor
from src.server.push_dispatchers import (
    _build_timeline_deep_link,
    build_external_push_payload,
)
from src.server.watch_change_detector import evaluate_target_changes


NOW = datetime(2026, 12, 25, 18, 0, 0, tzinfo=timezone.utc)


@pytest.fixture(autouse=True)
def _isolated_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    connectors_file = tmp_path / "connectors.local.json"

    monkeypatch.setenv("IMAGEX_DATA_DIR", str(data_dir))
    monkeypatch.setenv("IMAGEX_CONNECTORS_FILE", str(connectors_file))
    monkeypatch.setenv("IMAGEX_TEST_ALLOW_LOCALHOST", "1")

    prev_safety = css_mod._SINGLETON
    css_mod.reset_content_safety_service_for_tests(tmp_path / "safe_mode.json")

    connector_registry.clear_connector_cache()
    clear_gallery_detail_cache()
    cwa.HOST_BACKOFF.clear()
    xwa.clear_passive_x_cache()
    np_mod._AUTODISCOVER_FAIL_COOLDOWN.clear()
    np_mod._AUTODISCOVER_INFLIGHT.clear()

    yield

    connector_registry.clear_connector_cache()
    clear_gallery_detail_cache()
    cwa.HOST_BACKOFF.clear()
    xwa.clear_passive_x_cache()
    np_mod._AUTODISCOVER_FAIL_COOLDOWN.clear()
    np_mod._AUTODISCOVER_INFLIGHT.clear()
    with css_mod._SINGLETON_LOCK:
        css_mod._SINGLETON = prev_safety


def _make_service(tmp_path: Path) -> NotificationsService:
    svc = NotificationsService(data_dir=tmp_path / "notif_data")
    svc.update_config({"creatorWatchEnabled": True, "language": "pt-BR"})
    return svc


# ---------------------------------------------------------------------------
# 1. Rich HTML5 Tube Portal (mozaique + HTML5Player -> JSON /videos/new/0 + ETag 304 + numeric_id + shorts)
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_archetype_1_rich_html5_tube_autodiscover_json_etag_and_shorts(tmp_path: Path):
    base = "https://tube-html5.example"
    profile_url = f"{base}/channels/studio-alpha"
    root_html = f"""<!doctype html><html><head><title>Tube HTML5</title></head><body>
      <a href="/channels-index">Channels</a>
      <a href="/pornstars-index">Creators</a>
      <a href="/shorts">Shorts</a>
      <div class="mozaique">
        <div class="thumb-block" data-id="1001" data-eid="e1001">
          <div class="thumb"><a href="/video.e1001/clip-one"><img data-src="{base}/t/1001.jpg"/></a></div>
          <p class="title"><a href="/video.e1001/clip-one">Clip One</a></p>
          <span class="duration">04:12</span><span class="video-hd-mark">1080p</span>
        </div>
      </div>
      <script>
        var video_related = [];
        var html5player = {{}};
        html5player.setVideoHLS('{base}/hls/1001/master.m3u8');
        html5player.setIdVideo('1001');
      </script>
    </body></html>"""

    state = {"step": 1}

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if url.endswith("/videos/new/0"):
            if state["step"] == 2 and request.headers.get("if-none-match") == '"v1"':
                return httpx.Response(304, headers={"ETag": '"v1"'})
            videos = [
                {
                    "id": 2002 if state["step"] == 3 else 2001,
                    "eid": "e2002" if state["step"] == 3 else "e2001",
                    "t": "Brand New Clip" if state["step"] == 3 else "Baseline Clip",
                    "u": "/video.e2002/brand-new-clip" if state["step"] == 3 else "/video.e2001/baseline-clip",
                    "i": f"{base}/t/2002.jpg" if state["step"] == 3 else f"{base}/t/2001.jpg",
                    "d": "5 min",
                    "r": "1080p",
                },
                {
                    "id": 2000,
                    "eid": "e2000",
                    "t": "Older Clip",
                    "u": "/video.e2000/older-clip",
                    "i": f"{base}/t/2000.jpg",
                    "d": "3 min",
                },
            ]
            if state["step"] == 3:
                videos.insert(
                    1,
                    {
                        "id": 2001,
                        "eid": "e2001",
                        "t": "Baseline Clip",
                        "u": "/video.e2001/baseline-clip",
                        "i": f"{base}/t/2001.jpg",
                        "d": "5 min",
                    },
                )
            tag = '"v2"' if state["step"] == 3 else '"v1"'
            return httpx.Response(200, json={"videos": videos, "nb_videos": len(videos)}, headers={"ETag": tag})
        if url.endswith("/shorts/new/0"):
            if state["step"] == 2:
                return httpx.Response(304, headers={"ETag": '"sv1"'})
            shorts = [
                {
                    "id": 9002 if state["step"] == 3 else 9001,
                    "eid": "s9002" if state["step"] == 3 else "s9001",
                    "t": "Fresh Short" if state["step"] == 3 else "Base Short",
                    "u": "/video.s9002/fresh-short" if state["step"] == 3 else "/video.s9001/base-short",
                    "i": f"{base}/t/s9002.jpg" if state["step"] == 3 else f"{base}/t/s9001.jpg",
                    "d": "30 sec",
                }
            ]
            return httpx.Response(200, json={"videos": shorts, "nb_videos": len(shorts)}, headers={"ETag": '"sv2"' if state["step"] == 3 else '"sv1"'})
        return httpx.Response(200, text=root_html, headers={"Content-Type": "text/html"})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        # Clean-install zero-config auto-discovery
        assert connector_registry.find_connector_for_url(profile_url) is None
        r1 = await cwa.fetch_creator_recent_items(profile_url, client=client, now=NOW)
        assert connector_registry.find_connector_for_url(profile_url) is not None
        assert r1.tier == "tier_a"
        assert r1.resolved_feed_url == f"{profile_url}/videos/new/0"
        assert r1.section_orders == {"videos": "verified_latest", "shorts": "verified_latest"}
        assert any(it.kind == "video" and it.numeric_id == 2001 for it in r1.items)
        assert any(it.kind == "short" and it.numeric_id == 9001 for it in r1.items)

        # Silent baseline
        rep1 = evaluate_target_changes(r1.items, seen_ids_by_section={}, section_orders=r1.section_orders, now=NOW)
        assert rep1.is_first_scan is True
        assert rep1.fresh_items == []

        # ETag 304 conditional check
        state["step"] = 2
        r2 = await cwa.fetch_creator_recent_items(
            profile_url,
            etag=r1.etag,
            known_feed_url=r1.resolved_feed_url,
            client=client,
            now=NOW + timedelta(minutes=2),
        )
        assert r2.not_modified is True
        assert r2.http_status == 304

        # New video + short detected via monotonic numeric_id / verified_latest
        state["step"] = 3
        r3 = await cwa.fetch_creator_recent_items(
            profile_url,
            etag=r1.etag,
            known_feed_url=r1.resolved_feed_url,
            client=client,
            now=NOW + timedelta(minutes=5),
        )
        seen_by_sec: dict[str, set[str]] = {}
        for iid, _pub, sec, _nid in rep1.items_to_mark_seen:
            seen_by_sec.setdefault(sec, set()).add(iid)
        rep3 = evaluate_target_changes(
            r3.items,
            seen_ids_by_section=seen_by_sec,
            section_orders=r3.section_orders,
            previous_head_anchors=rep1.updated_head_anchors,
            previous_max_numeric_id=rep1.updated_max_numeric_id,
            now=NOW + timedelta(minutes=5),
        )
        fresh_pairs = {(it.kind, it.numeric_id) for it in rep3.fresh_items}
        assert ("video", 2002) in fresh_pairs
        assert ("short", 9002) in fresh_pairs


# ---------------------------------------------------------------------------
# 2. Grid Video Portal (portal_grid auto-discovery + sub-tab normalization + .photosgrid + CET/CEST -> UTC)
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_archetype_2_grid_portal_autodiscover_subtab_photosgrid_and_cet_cest(monkeypatch: pytest.MonkeyPatch):
    base = "https://grid-portal.example"
    subtab_url = f"{base}/pornstar/alice-demo/videos"
    html = f"""<!doctype html><html><head><title>Grid Portal</title></head><body>
      <a href="/pornstar-list/">List</a>
      <div class="mb"><div class="mbcontent"><a href="/video-100/demo-one">Demo One</a></div><p class="mbtit">Demo One</p></div>
      <div class="photosgrid">
        <div class="mbphoto2">
          <a href="/gallery/777"><img src="{base}/img/a777.jpg"/></a>
          <div class="mbtitphoto2">Studio Set</div>
          <div class="mbphoto2_galleryico">15</div>
        </div>
      </div>
    </body></html>"""

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text=html, headers={"Content-Type": "text/html"})

    transport = httpx.MockTransport(handler)
    disc = await cad.autodiscover_connector_for_url(subtab_url, transport=transport)
    assert disc["ok"] is True
    assert disc["sourceId"] == "portal_grid"

    # Sub-tab URL normalized before calling read_recent_profile
    seen_profile_urls: list[str] = []

    async def _fake_recent(url: str, page: int = 1, sort: str | None = None):
        seen_profile_urls.append(url)
        return {
            "profile_data": {"activeSort": "latest", "avatarUrl": f"{base}/avatar.jpg"},
            "canonical_videos": [
                {
                    "id": "v100",
                    "title": "Grid Clip",
                    "originalUrl": f"{base}/video-100/demo-one",
                    "publishedAt": normalize_portal_grid_added_to_utc("2026-12-25 18:00:00")["published_at"],
                }
            ],
            "canonical_albums": extract_portal_grid_albums_lexbor(f"{base}/pornstar/alice-demo", html)[0],
        }

    monkeypatch.setattr(cwa, "read_recent_profile", _fake_recent)
    res = await cwa.fetch_generic_portal_head(subtab_url, now=NOW)
    assert seen_profile_urls == [f"{base}/pornstar/alice-demo"]
    assert res.tier == "tier_b"
    assert any(it.kind == "video" and it.item_id == "v100" for it in res.items)
    assert any(it.kind == "album" and "/gallery/777" in it.url for it in res.items)

    # CET (winter +01:00) & CEST (summer +02:00) -> UTC normalization
    cet = normalize_portal_grid_added_to_utc("2026-01-15 12:00:00")
    cest = normalize_portal_grid_added_to_utc("2026-07-15 12:00:00")
    assert cet["published_at"] == "2026-01-15T11:00:00Z" and cet["precision"] == "exact"
    assert cest["published_at"] == "2026-07-15T10:00:00Z" and cest["precision"] == "exact"


# ---------------------------------------------------------------------------
# 3. Tube Video Portal (portal_tube auto-discovery + /model/... videos + /photos/public + watch-page date verification)
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_archetype_3_tube_portal_autodiscover_photos_and_watch_date_verify(monkeypatch: pytest.MonkeyPatch):
    base = "https://tube-portal.example"
    model_url = f"{base}/model/demo-star/videos"
    portal_html = f"""<!doctype html><html><head><title>Tube Portal</title></head><body>
      <div class="phimage"><a href="/view_video.php?viewkey=vk12345">Watch</a></div>
      <ul><li class="pcVideoListItem" data-video-vkey="vk12345">Item</li></ul>
      <script>var flashvars_1 = {{}};</script>
    </body></html>"""

    watch_html = """<!doctype html><html><head>
      <script type="application/ld+json">
        {"@context":"https://schema.org","@type":"VideoObject","name":"Verified Clip","uploadDate":"2026-12-25T16:30:00Z"}
      </script>
    </head><body><h1>Verified Clip</h1></body></html>"""

    def handler(request: httpx.Request) -> httpx.Response:
        if "view_video.php" in str(request.url):
            return httpx.Response(200, text=watch_html, headers={"Content-Type": "text/html"})
        return httpx.Response(200, text=portal_html, headers={"Content-Type": "text/html"})

    disc = await cad.autodiscover_connector_for_url(model_url, transport=httpx.MockTransport(handler))
    assert disc["ok"] is True
    assert disc["sourceId"] == "portal_tube"

    seen_urls: list[str] = []

    async def _fake_recent(url: str, page: int = 1, sort: str | None = None):
        seen_urls.append(url)
        return {
            "profile_data": {"activeSort": "newest"},
            "recent_capabilities": {"videos": "source_latest", "albums": "source_latest"},
            "canonical_videos": [
                {
                    "id": "vk12345",
                    "title": "Latest Tube Video",
                    "originalUrl": f"{base}/view_video.php?viewkey=vk12345",
                }
            ],
            "canonical_albums": [
                {
                    "id": "alb-public-1",
                    "title": "Public Photos",
                    "originalUrl": f"{base}/model/demo-star/photos/public/alb-public-1",
                }
            ],
        }

    monkeypatch.setattr(cwa, "read_recent_profile", _fake_recent)
    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        res = await cwa.fetch_generic_portal_head(model_url, client=client, now=NOW)

    assert seen_urls == [f"{base}/model/demo-star"]
    vid = next(it for it in res.items if it.kind == "video")
    alb = next(it for it in res.items if it.kind == "album")
    assert vid.published_at == datetime(2026, 12, 25, 16, 30, 0, tzinfo=timezone.utc)
    assert vid.date_precision in ("exact", "day")
    assert "/photos/public/" in alb.url


# ---------------------------------------------------------------------------
# 4. State Video Portal (portal_state window.initials -> /creators/.../newest)
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_archetype_4_state_portal_window_initials_and_newest_chronological(monkeypatch: pytest.MonkeyPatch):
    base = "https://state-portal.example"
    creator_url = f"{base}/creators/creator-one/newest"
    state_html = """<!doctype html><html><head><title>State Portal</title></head><body>
      <div class="thumb-list"><div class="video-thumb" data-video-id="st101"></div></div>
      <script>window.initials = {"videoModel":{"id":"st101"},"xplayerPlugin":{}};</script>
    </body></html>"""

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text=state_html, headers={"Content-Type": "text/html"})

    disc = await cad.autodiscover_connector_for_url(creator_url, transport=httpx.MockTransport(handler))
    assert disc["ok"] is True
    assert disc["sourceId"] == "portal_state"

    seen_urls: list[str] = []

    async def _fake_recent(url: str, page: int = 1, sort: str | None = None):
        seen_urls.append(url)
        return {
            "profile_data": {"activeSort": "newest"},
            "canonical_videos": [
                {
                    "id": "st102",
                    "title": "Newest State Upload",
                    "originalUrl": f"{base}/videos/st102",
                    "publishedAt": (NOW - timedelta(hours=1)).isoformat(),
                },
                {
                    "id": "st101",
                    "title": "Baseline State Upload",
                    "originalUrl": f"{base}/videos/st101",
                    "publishedAt": (NOW - timedelta(days=5)).isoformat(),
                },
            ],
        }

    monkeypatch.setattr(cwa, "read_recent_profile", _fake_recent)
    res = await cwa.fetch_generic_portal_head(creator_url, now=NOW)
    assert seen_urls == [f"{base}/creators/creator-one"]
    assert res.is_chronological is True
    assert res.section_orders["videos"] == "verified_latest"

    rep = evaluate_target_changes(
        res.items,
        seen_ids_by_section={"videos": {"st101"}},
        section_orders=res.section_orders,
        previous_head_anchors={"videos": ["st101"]},
        now=NOW,
    )
    assert [it.item_id for it in rep.fresh_items] == ["st102"]


# ---------------------------------------------------------------------------
# 5. Gallery Catalog API (api_list / .thumbwook /galleries/ -> Layer 3 album + photo count + full-res detail)
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_archetype_5_gallery_catalog_api_layer3_photo_count_and_detail():
    base = "https://gallery-api.example"
    model_url = f"{base}/pornstars/maya-api"
    root_html = f"""<!doctype html><html><head><title>Gallery API</title></head><body>
      <a href="/pornstars/">Models</a>
      <ul id="tiles">
        <li class="thumbwook"><a href="/galleries/1001-first-set"><img src="{base}/460/1001.jpg"/></a><span class="photo-count">24 photos</span></li>
        <li class="thumbwook"><a href="/galleries/1002-second-set"><img src="{base}/460/1002.jpg"/></a><span class="photo-count">18 photos</span></li>
        <li class="thumbwook"><a href="/galleries/1003-third-set"><img src="{base}/460/1003.jpg"/></a><span class="photo-count">12 photos</span></li>
      </ul>
      <script>fetch('/search/srch.php?q=test');</script>
    </body></html>"""

    model_html_v1 = f"""<!doctype html><html><body>
      <ul id="tiles">
        <li class="thumbwook"><a href="/galleries/1002-second-set"><img src="{base}/460/1002.jpg"/></a><span class="photo-count">18 photos</span></li>
        <li class="thumbwook"><a href="/galleries/1001-first-set"><img src="{base}/460/1001.jpg"/></a><span class="photo-count">24 photos</span></li>
      </ul>
    </body></html>"""

    model_html_v2 = f"""<!doctype html><html><body>
      <ul id="tiles">
        <li class="thumbwook"><a href="/galleries/1003-third-set"><img src="{base}/460/1003.jpg"/></a><span class="photo-count">30 photos</span></li>
        <li class="thumbwook"><a href="/galleries/1002-second-set"><img src="{base}/460/1002.jpg"/></a><span class="photo-count">18 photos</span></li>
        <li class="thumbwook"><a href="/galleries/1001-first-set"><img src="{base}/460/1001.jpg"/></a><span class="photo-count">24 photos</span></li>
      </ul>
    </body></html>"""

    detail_html = f"""<!doctype html><html><body>
      <h1>Third Set</h1>
      <div class="gallery">
        <a href="{base}/1280/p1.jpg"><img src="{base}/460/p1.jpg"/></a>
        <a href="{base}/1280/p2.jpg"><img src="{base}/460/p2.jpg"/></a>
      </div>
    </body></html>"""

    state = {"v": 1}

    def handler(request: httpx.Request) -> httpx.Response:
        path = urlsplit(str(request.url)).path
        if path == "/":
            return httpx.Response(200, text=root_html)
        if path == "/pornstars/maya-api":
            return httpx.Response(200, text=model_html_v1 if state["v"] == 1 else model_html_v2)
        if path == "/galleries/1003-third-set":
            return httpx.Response(200, text=detail_html)
        if path == "/search/srch.php":
            return httpx.Response(200, json=[])
        return httpx.Response(404)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        r1 = await cwa.fetch_creator_recent_items(model_url, client=client, now=NOW)
        conn = connector_registry.find_connector_for_url(model_url)
        assert conn is not None and conn.root_mode == "api_list"
        assert r1.adapter == "catalog_entity"
        assert r1.section_orders["albums"] == "non_chronological"

        rep1 = evaluate_target_changes(r1.items, seen_ids_by_section={}, section_orders=r1.section_orders, now=NOW)
        assert rep1.is_first_scan is True

        # Undated Layer 3 structural head-diff (2-scan confirmation)
        state["v"] = 2
        r2 = await cwa.fetch_creator_recent_items(model_url, client=client, now=NOW + timedelta(minutes=2))
        seen = {"albums": {it.item_id for it in r1.items}}
        rep2 = evaluate_target_changes(
            r2.items,
            seen_ids_by_section=seen,
            section_orders=r2.section_orders,
            previous_head_anchors=rep1.updated_head_anchors,
            previous_max_numeric_id=rep1.updated_max_numeric_id,
            previous_pending_candidates=rep1.updated_pending_candidates,
            now=NOW + timedelta(minutes=2),
        )
        # Either immediately confirmed via Layer 2 numeric_id (1003 > 1002) OR pending fast-recheck
        if rep2.needs_fast_recheck and not rep2.fresh_items:
            r3 = await cwa.fetch_creator_recent_items(model_url, client=client, now=NOW + timedelta(minutes=4))
            rep3 = evaluate_target_changes(
                r3.items,
                seen_ids_by_section=seen,
                section_orders=r3.section_orders,
                previous_head_anchors=rep2.updated_head_anchors,
                previous_max_numeric_id=rep2.updated_max_numeric_id,
                previous_pending_candidates=rep2.updated_pending_candidates,
                now=NOW + timedelta(minutes=4),
            )
            fresh = rep3.fresh_items
        else:
            fresh = rep2.fresh_items
        assert len(fresh) == 1
        assert fresh[0].media_count == 30
        assert "1003-third-set" in fresh[0].url

        detail = await read_catalog_gallery_detail(client, conn, f"{base}/galleries/1003-third-set")
        assert detail["count"] == 2
        assert detail["photos"][0]["originalUrl"] == f"{base}/1280/p1.jpg"


# ---------------------------------------------------------------------------
# 6. Gallery Catalog WordPress/HTML (latest_feed / root-slug + Layer 1 dated & Layer 3 undated + WP -1024x683.jpg)
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_archetype_6_gallery_wp_latest_feed_layer1_layer3_and_fullres_strip():
    base = "https://gallery-wp.example"
    model_url = f"{base}/model/nora-wp/"
    root_html = f"""<!doctype html><html><head><title>WP Gallery</title></head><body>
      <a href="/model/nora-wp/">Nora</a>
      <article class="gallery-item"><a href="/set-1/"><img src="{base}/wp-content/uploads/a1-400x300.jpg"/></a><time datetime="2026-12-20">2026-12-20</time></article>
      <article class="gallery-item"><a href="/set-2/"><img src="{base}/wp-content/uploads/a2-400x300.jpg"/></a><time datetime="2026-12-21">2026-12-21</time></article>
      <article class="gallery-item"><a href="/set-3/"><img src="{base}/wp-content/uploads/a3-400x300.jpg"/></a><time datetime="2026-12-22">2026-12-22</time></article>
      <article class="gallery-item"><a href="/set-4/"><img src="{base}/wp-content/uploads/a4-400x300.jpg"/></a><time datetime="2026-12-23">2026-12-23</time></article>
      <a href="/page/2/">Next</a>
    </body></html>"""

    model_html = f"""<!doctype html><html><body>
      <article class="gallery-item"><a href="/set-dated-new/"><img src="{base}/wp-content/uploads/new-1024x683.jpg"/></a><time datetime="2026-12-25T17:00:00Z">2026-12-25</time><span class="pic-count">14 pics</span></article>
      <article class="gallery-item"><a href="/set-undated-new/"><img src="{base}/wp-content/uploads/u-1024x683.jpg"/></a></article>
      <article class="gallery-item"><a href="/set-base/"><img src="{base}/wp-content/uploads/b-1024x683.jpg"/></a><time datetime="2026-12-10T12:00:00Z">2026-12-10</time></article>
    </body></html>"""

    detail_html = f"""<!doctype html><html><body>
      <h1>Dated New</h1>
      <div class="wp-block-gallery">
        <figure><img src="{base}/wp-content/uploads/2026/12/photo-alpha-1024x683.jpg"/></figure>
        <figure><img src="{base}/wp-content/uploads/2026/12/photo-beta-1024x683.jpg"/></figure>
      </div>
    </body></html>"""

    def handler(request: httpx.Request) -> httpx.Response:
        path = urlsplit(str(request.url)).path
        if path == "/":
            return httpx.Response(200, text=root_html)
        if path == "/model/nora-wp/":
            return httpx.Response(200, text=model_html)
        if path == "/set-dated-new/":
            return httpx.Response(200, text=detail_html)
        return httpx.Response(404)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        res = await cwa.fetch_creator_recent_items(model_url, client=client, now=NOW)
        conn = connector_registry.find_connector_for_url(model_url)
        assert conn is not None and conn.root_mode == "latest_feed"
        assert res.adapter == "catalog_entity"
        assert res.section_orders["albums"] == "verified_latest"

        # Dated new item triggers Layer 1; undated new item above baseline triggers Layer 3 immediately on verified_latest
        base_item = next(it for it in res.items if "set-base" in it.url)
        rep = evaluate_target_changes(
            res.items,
            seen_ids_by_section={"albums": {base_item.item_id}},
            section_orders=res.section_orders,
            previous_head_anchors={"albums": [base_item.item_id]},
            now=NOW,
        )
        fresh_urls = [it.url for it in rep.fresh_items]
        assert f"{base}/set-dated-new/" in fresh_urls
        assert f"{base}/set-undated-new/" in fresh_urls

        meta = extract_gallery_entity_metadata(detail_html, f"{base}/set-dated-new/", conn)
        assert f"{base}/wp-content/uploads/2026/12/photo-alpha.jpg" in meta["photos"]
        assert f"{base}/wp-content/uploads/2026/12/photo-beta.jpg" in meta["photos"]

        detail = await read_catalog_gallery_detail(client, conn, f"{base}/set-dated-new/")
        assert detail["count"] == 2
        assert len(detail["photos"]) == 2


# ---------------------------------------------------------------------------
# 7. Forum Board vBulletin (autodiscover with .mp4 links + last_known_page reply + bump-immune subforum + member + /i/<id>)
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_archetype_7_forum_vbulletin_mp4_links_thread_subforum_member_and_viewer():
    base = "https://board-vb.example"
    root_html = f"""<!doctype html><html><head>
      <meta name="generator" content="vBulletin 4.2.5"/>
      <title>Demo Board</title>
    </head><body>
      <ol id="forums">
        <li><a href="/forumdisplay.php?f=12">Releases</a></li>
        <li><a href="/showthread.php?t=500">Video clip https://cdn.example/sample.mp4</a></li>
      </ol>
    </body></html>"""

    thread_p2_html = f"""<!doctype html><html><body>
      <div class="pagenav"><span>Page 2 of 2</span><a href="/threads/500-demo/page2">2</a></div>
      <li class="postbitlegacy" id="post_1001">
        <span class="date">2026-12-24 10:00</span>
        <a class="username">Alice</a>
        <div class="postcontent"><img src="{base}/uploads/old.jpg"/></div>
      </li>
      <li class="postbitlegacy" id="post_1002">
        <span class="date">2026-12-25 17:30</span>
        <a class="username">Bob</a>
        <div class="postcontent"><img src="{base}/uploads/new-reply-thumb.jpg"/></div>
      </li>
    </body></html>"""

    subforum_v1 = """<!doctype html><html><body>
      <li class="threadbit" id="thread_500"><a class="title" href="/threads/500-old">Old Thread</a><span class="threadlastpost">2026-12-25 17:00</span></li>
      <li class="threadbit" id="thread_400"><a class="title" href="/threads/400-older">Older Thread</a></li>
    </body></html>"""

    subforum_v2 = """<!doctype html><html><body>
      <li class="threadbit" id="thread_400"><a class="title" href="/threads/400-older">Older Thread BUMPED</a><span class="threadlastpost">2026-12-25 17:59</span></li>
      <li class="threadbit" id="thread_501"><a class="title" href="/threads/501-brand-new">Brand New Thread</a></li>
      <li class="threadbit" id="thread_500"><a class="title" href="/threads/500-old">Old Thread</a></li>
    </body></html>"""

    member_html = """<!doctype html><html><body>
      <li class="threadbit" id="thread_700"><a class="title" href="/threads/700-by-uploader">Uploader Release</a></li>
    </body></html>"""

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        path = urlsplit(url).path
        if path == "/":
            return httpx.Response(200, text=root_html)
        if "/threads/500-demo/page2" in url:
            return httpx.Response(200, text=thread_p2_html)
        if "forumdisplay.php" in url:
            return httpx.Response(200, text=subforum_v2 if "v2" in url else subforum_v1)
        if "search.php" in url and "userid=123" in url:
            return httpx.Response(200, text=member_html)
        return httpx.Response(404)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        # Must auto-discover as forum even with .mp4 URL in post text!
        disc = await cad.autodiscover_connector_for_url(f"{base}/", transport=client._transport)
        assert disc["ok"] is True
        assert disc["bundleKey"] == "forums"

        # forum_thread last_known_page reply with inline image thumbnail
        thr = await cwa.fetch_forum_thread(
            f"{base}/threads/500-demo",
            last_known_page=2,
            client=client,
            now=NOW,
        )
        assert thr.adapter == "forum_thread"
        assert thr.last_known_page == 2
        latest_reply = next(it for it in thr.items if it.numeric_id == 1002)
        assert latest_reply.thumbnail_url == f"{base}/uploads/new-reply-thumb.jpg"

        # forum_subforum bump-immune thread_id new thread (thread 400 bumped to top MUST NOT alert!)
        sf1 = cwa.parse_forum_subforum_threads_html(subforum_v1, f"{base}/forumdisplay.php?f=12", now=NOW)
        sf_rep1 = evaluate_target_changes(sf1, seen_ids_by_section={}, section_orders={"threads": "unverified_top"}, now=NOW)
        sf2 = cwa.parse_forum_subforum_threads_html(subforum_v2, f"{base}/forumdisplay.php?f=12", now=NOW)
        sf_rep2 = evaluate_target_changes(
            sf2,
            seen_ids_by_section={"threads": {it.item_id for it in sf1}},
            section_orders={"threads": "unverified_top"},
            previous_head_anchors=sf_rep1.updated_head_anchors,
            previous_max_numeric_id=sf_rep1.updated_max_numeric_id,
            now=NOW,
        )
        assert [it.numeric_id for it in sf_rep2.fresh_items] == [501]

        # forum_member uploader watch URL detection for both member.php?u= and /members/123-user
        assert cwa.detect_creator_adapter(f"{base}/member.php?u=123") == "forum_member"
        assert cwa.detect_creator_adapter(f"{base}/members/123-uploader") == "forum_member"
        mem = await cwa.fetch_forum_member(f"{base}/member.php?u=123", client=client, now=NOW)
        assert mem.adapter == "forum_member"
        assert mem.items[0].numeric_id == 700

    # /i/<id> viewer URL recognition
    assert is_image_viewer_url("https://img-host.example/i/ab12cd34") is True


# ---------------------------------------------------------------------------
# 8. YouTube (/@handle -> persisted UC... channel ID -> Atom XML video & short + 304)
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_archetype_8_youtube_handle_persisted_channel_id_atom_and_304():
    cid = "UCabcdefghijklmnopqrst"
    handle_url = "https://www.youtube.com/@NineSourceYT"
    html_calls = {"count": 0}
    atom_calls = {"count": 0}
    atom_xml = f"""<?xml version="1.0" encoding="UTF-8"?>
    <feed xmlns="http://www.w3.org/2005/Atom"
          xmlns:yt="http://www.youtube.com/xml/schemas/2015">
      <entry>
        <yt:videoId>ytVid01</yt:videoId>
        <title>New Video</title>
        <link rel="alternate" href="https://www.youtube.com/watch?v=ytVid01"/>
        <published>2026-12-25T17:00:00+00:00</published>
      </entry>
      <entry>
        <yt:videoId>ytShort01</yt:videoId>
        <title>New Short</title>
        <link rel="alternate" href="https://www.youtube.com/shorts/ytShort01"/>
        <published>2026-12-25T17:30:00+00:00</published>
      </entry>
    </feed>"""

    def handler(request: httpx.Request) -> httpx.Response:
        url = str(request.url)
        if "feeds/videos.xml" in url:
            atom_calls["count"] += 1
            if request.headers.get("if-none-match") == '"yt-etag"':
                return httpx.Response(304, headers={"ETag": '"yt-etag"'})
            return httpx.Response(200, content=atom_xml.encode("utf-8"), headers={"ETag": '"yt-etag"'})
        html_calls["count"] += 1
        return httpx.Response(200, text=f'<link rel="canonical" href="https://www.youtube.com/channel/{cid}"/>')

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        r1 = await cwa.fetch_creator_recent_items(handle_url, source="youtube", client=client, now=NOW)
        assert r1.resolved_channel_id == cid
        assert r1.tier == "tier_a"
        assert html_calls["count"] == 1
        assert {it.kind for it in r1.items} == {"video", "short"}

        # Subsequent call with persisted UC... ID skips HTML scraping and receives 304
        r2 = await cwa.fetch_creator_recent_items(
            handle_url,
            source="youtube",
            known_channel_id=r1.resolved_channel_id,
            etag=r1.etag,
            client=client,
            now=NOW + timedelta(minutes=2),
        )
        assert html_calls["count"] == 1
        assert r2.not_modified is True
        assert r2.http_status == 304


# ---------------------------------------------------------------------------
# 9. X (x_public fallback + Snowflake 64-bit monotonic Layer 2 + pinned immunity + x_session tier_b)
# ---------------------------------------------------------------------------
@pytest.mark.asyncio
async def test_archetype_9_x_public_snowflake_pinned_immunity_and_x_session_tier(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(xwa, "get_x_session_status", lambda: {"connected": False, "hasSavedProfile": False, "tier": "tier_c"})
    assert cwa.adapter_honesty_tier("x_public", has_x_session=False) == "tier_c"
    assert cwa.adapter_honesty_tier("x_public", has_x_session=True) == "tier_b"

    pinned_id = 1800000000000000001
    base_id = 1900000000000000100
    new_id = 1900000000000000200
    old_id = 1899999999999999900

    base_entries = [
        {"content": {"tweet": {"id_str": str(base_id), "full_text": "Baseline post", "created_at": "Sun Dec 20 12:00:00 +0000 2026"}}},
        {"content": {"tweet": {"id_str": str(old_id), "full_text": "Older post", "created_at": "Sat Dec 19 12:00:00 +0000 2026"}}},
    ]
    updated_entries = [
        {"content": {"tweet": {"id_str": str(new_id), "full_text": "Fresh snowflake post", "created_at": "Fri Dec 25 17:45:00 +0000 2026"}}},
        {"content": {"tweet": {"id_str": str(base_id), "full_text": "Baseline post", "created_at": "Sun Dec 20 12:00:00 +0000 2026"}}},
    ]

    state = {"v": 1}

    def handler(request: httpx.Request) -> httpx.Response:
        if "syndication.twitter.com" in str(request.url):
            entries = base_entries if state["v"] == 1 else updated_entries
            next_data = {"props": {"pageProps": {"timeline": {"entries": entries}}}}
            html_body = f'<script id="__NEXT_DATA__" type="application/json">{json.dumps(next_data)}</script>'
            return httpx.Response(200, text=html_body, headers={"Content-Type": "text/html"})
        return httpx.Response(404)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        r1 = await cwa.fetch_x_profile("https://x.com/demo_handle", x_authenticated=False, client=client, now=NOW)
        assert r1.adapter == "x_public"
        assert r1.tier == "tier_c"
        assert r1.section_orders == {"posts": "unverified_top"}
        rep1 = evaluate_target_changes(r1.items, seen_ids_by_section={}, section_orders=r1.section_orders, now=NOW)
        assert rep1.is_first_scan is True

        state["v"] = 2
        r2 = await cwa.fetch_x_profile("https://x.com/demo_handle", x_authenticated=False, client=client, now=NOW + timedelta(minutes=2))
        seen_posts = {it.item_id for it in r1.items} | {str(pinned_id)}
        # Include an older pinned item to verify pinned immunity alongside new Snowflake detection
        pinned_item = cwa.WatchedContentItem(
            item_id=str(pinned_id),
            title="Pinned intro",
            url=f"https://x.com/demo_handle/status/{pinned_id}",
            published_at=datetime(2026, 1, 1, tzinfo=timezone.utc),
            kind="post",
            section="posts",
            date_precision="exact",
            numeric_id=pinned_id,
            is_pinned=True,
        )
        rep2 = evaluate_target_changes(
            [pinned_item, *r2.items],
            seen_ids_by_section={"posts": seen_posts},
            section_orders=r2.section_orders,
            previous_head_anchors=rep1.updated_head_anchors,
            previous_max_numeric_id=rep1.updated_max_numeric_id,
            now=NOW + timedelta(minutes=2),
        )
        # Only new Snowflake post alerts; pinned post is immune
        assert [it.numeric_id for it in rep2.fresh_items] == [new_id]

    # When local authenticated X session is connected -> x_session / tier_b
    monkeypatch.setattr(xwa, "get_x_session_status", lambda: {"connected": True, "hasSavedProfile": True, "tier": "tier_b"})
    async def _fake_auth_fetch(_handle: str, **_kw):
        return (
            [
                cwa.WatchedContentItem(
                    item_id=str(new_id),
                    title="Auth",
                    url=f"https://x.com/demo_handle/status/{new_id}",
                    published_at=NOW,
                    kind="post",
                    section="posts",
                    numeric_id=new_id,
                )
            ],
            "https://pbs.example/avatar.jpg",
            False,
        )
    monkeypatch.setattr(xwa, "fetch_x_authenticated_profile", _fake_auth_fetch)
    r_auth = await cwa.fetch_x_profile("https://x.com/demo_handle", x_authenticated=True, now=NOW)
    assert r_auth.adapter == "x_session"
    assert r_auth.tier == "tier_b"


# ---------------------------------------------------------------------------
# Zero-config /api/notifications/creator-watchable + canonical deep links
# ---------------------------------------------------------------------------
def test_creator_watchable_endpoint_autodiscovers_unconfigured_url(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    svc = _make_service(tmp_path)
    app = FastAPI()
    app.include_router(create_notifications_router(service=svc, current_version="6.6.0"))

    called: list[str] = []

    async def _fake_ensure(raw_url: str, source: str = "") -> bool:
        called.append(raw_url)
        return raw_url.startswith("https://unconfigured-portal.example/")

    monkeypatch.setattr(nr_mod, "ensure_watchable_connector_for_url", _fake_ensure)
    client = TestClient(app)

    res = client.get("/api/notifications/creator-watchable", params={"url": "https://unconfigured-portal.example/models/new"})
    assert res.status_code == 200
    assert res.json() == {"watchable": True}
    assert called == ["https://unconfigured-portal.example/models/new"]


def test_build_timeline_deep_link_and_push_payload_canonical_urls():
    cases = [
        ("video", "https://tube-html5.example/video.e1/clip", "video"),
        ("short", "https://youtube.com/shorts/abc", "video"),
        ("album", "https://gallery-api.example/galleries/10", "album"),
        ("forum_thread", "https://board-vb.example/threads/501-new", "forum_thread"),
    ]
    for content_kind, watch_url, expected_open in cases:
        item = {
            "id": f"n-{content_kind}",
            "title": "Creator Name",
            "message": "New update",
            "category": "creator",
            "contentKind": content_kind,
            "watchUrl": watch_url,
            "creatorUrl": "https://tube-html5.example/channels/creator",
            "itemTitle": "Sample Item",
            "sourceId": "demo",
            "thumbnailUrl": "https://cdn.example/thumb.jpg",
        }
        dl = _build_timeline_deep_link(item)
        assert dl.startswith("/#/timeline-preview?")
        qs = parse_qs(dl.split("?", 1)[1])
        assert qs["open"] == [expected_open]
        assert qs["url"] == [watch_url]

        push = build_external_push_payload(item, discreet=False, language="pt-BR")
        assert push["url"] == dl
        assert push["image"] == "https://cdn.example/thumb.jpg"

        discreet = build_external_push_payload(item, discreet=True, language="pt-BR")
        assert discreet["title"] == "ImageX"
        assert discreet["url"] == "/#/timeline-preview"
        assert "image" not in discreet
