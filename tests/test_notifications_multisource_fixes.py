"""Unit tests for multi-source notification fetching, URL normalization, and grid isolation."""
from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import json
from pathlib import Path
from typing import Any

import httpx
import pytest


def _write_auto_connectors(tmp_path: Path) -> Path:
    cfg = {
        "catalogs": [
            {
                "id": "pornpics_com",
                "displayName": "PornPics",
                "baseUrl": "https://www.pornpics.com",
                "domains": ["pornpics.com"],
                "autoDiscovered": True,
                "contentRating": "nsfw",
                "selectors": {"cardSelector": "li.thumbwook"},
            }
        ],
        "forums": [],
        "videoPortals": [
            {
                "id": "pornhub_com",
                "displayName": "Pornhub",
                "domains": ["pornhub.com"],
                "canonicalOrigin": "https://www.pornhub.com",
                "autoDiscovered": True,
                "routing": {
                    "videoIdRegex": "(?:[?&]viewkey=|/(?:video|videos|watch|clip|clips)[./])([A-Za-z0-9_-]+)",
                    "videoPathPrefixes": ["/view_video.php", "/video/", "/videos/", "/shorties/"],
                    "creatorPrefixes": ["/model/", "/pornstar/", "/users/"],
                    "channelPrefixes": ["/channels/"],
                },
                "videoCards": {
                    "cardSelector": "li.pcVideoListItem, div.videoblock, div.phimage",
                    "titleLinkSelector": ".title a[href], a.linkVideoThumb[href], a[href]",
                    "thumbSelector": "img",
                    "thumbSrcAttrs": ["data-src", "src"],
                },
            },
            {
                "id": "xhamster_com",
                "displayName": "xHamster",
                "domains": ["xhamster.com"],
                "canonicalOrigin": "https://xhamster.com",
                "autoDiscovered": True,
                "routing": {
                    "videoIdRegex": "/(?:video|videos|watch)/([A-Za-z0-9_-]+)",
                    "videoPathPrefixes": ["/videos/"],
                    "creatorPrefixes": ["/pornstars/", "/creators/", "/users/"],
                    "channelPrefixes": ["/channels/"],
                },
                "videoCards": {
                    "cardSelector": "div.container-88a92",
                    "titleLinkSelector": "a[href]",
                    "thumbSelector": "img",
                    "thumbSrcAttrs": ["data-src", "src"],
                },
            },
            {
                "id": "xvideos_com",
                "displayName": "XVideos",
                "domains": ["xvideos.com"],
                "canonicalOrigin": "https://www.xvideos.com",
                "autoDiscovered": True,
                "routing": {
                    "videoIdRegex": "/(?:video|videos|watch)[./]([A-Za-z0-9_-]+)",
                    "videoPathPrefixes": ["/video.", "/video/", "/videos/"],
                    "creatorPrefixes": ["/profiles/", "/pornstars/", "/models/", "/amateur-channels/", "/channels/"],
                    "channelPrefixes": ["/channels/", "/amateur-channels/"],
                },
                "videoCards": {
                    "cardSelector": "div.thumb-block",
                    "titleLinkSelector": ".thumb-under p.title a, .thumb-under a[href*=\"/video\"], a[href]",
                    "thumbSelector": "img",
                    "thumbSrcAttrs": ["data-src", "src"],
                },
            },
            {
                "id": "eporner_com",
                "displayName": "Eporner",
                "domains": ["eporner.com"],
                "canonicalOrigin": "https://www.eporner.com",
                "autoDiscovered": True,
                "routing": {
                    "videoIdRegex": "/(?:video|videos|watch)/([A-Za-z0-9_-]+)",
                    "videoPathPrefixes": ["/video/", "/videos/", "/watch/"],
                    "creatorPrefixes": ["/profile/", "/pornstar/", "/channel/"],
                    "channelPrefixes": ["/channels/"],
                },
                "videoCards": {
                    "cardSelector": "div.mbcontent",
                    "titleLinkSelector": "a[href]",
                    "thumbSelector": "img",
                    "thumbSrcAttrs": ["data-src", "src"],
                },
            },
        ],
        "imageHosts": [],
    }
    path = tmp_path / "connectors.local.json"
    path.write_text(json.dumps(cfg), encoding="utf-8")
    return path


def _load_auto_connectors(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    cfg_path = _write_auto_connectors(tmp_path)
    monkeypatch.setenv("IMAGEX_CONNECTORS_FILE", str(cfg_path))
    from src.server.connector_registry import load_connector_bundle

    load_connector_bundle(force_reload=True)


class _MockTransport(httpx.AsyncBaseTransport):
    def __init__(self, handler):
        self._handler = handler

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        return self._handler(request)


# ── Issue 1: _normalize_url_key identity query-param preservation ────────────


def test_normalize_url_key_preserves_identity_params_and_strips_tracking():
    from src.server.creator_watch_adapters import _normalize_url_key

    assert _normalize_url_key(
        "https://www.pornhub.com/view_video.php?viewkey=6b302c7d5c8d3"
    ) != _normalize_url_key(
        "https://www.pornhub.com/view_video.php?viewkey=6b3018d5b57a2"
    )
    assert _normalize_url_key(
        "https://www.pornhub.com/view_video.php?utm_source=x&viewkey=abc123&fbclid=zzz"
    ) == "https://www.pornhub.com/view_video.php?viewkey=abc123"
    assert _normalize_url_key(
        "https://www.youtube.com/watch?si=track&v=dQw4w9WgXcQ&feature=share"
    ) == "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
    assert _normalize_url_key(
        "https://forum.example/showthread.php?p=99&t=42&utm_medium=email"
    ) == "https://forum.example/showthread.php?p=99&t=42"
    assert _normalize_url_key(
        "https://site.example/watch?clip_id=c2&video_id=v1&id=99&ref=home&pp=1&pkey=2"
    ) == "https://site.example/watch?clip_id=c2&id=99&video_id=v1"


def test_extract_watched_items_from_manifest_keeps_all_pornhub_viewkeys():
    from src.server.creator_watch_adapters import extract_watched_items_from_manifest

    manifest = {
        "canonical_videos": [
            {"id": "", "originalUrl": "https://www.pornhub.com/view_video.php?viewkey=6b302c7d5c8d3", "title": "V1"},
            {"id": "", "originalUrl": "https://www.pornhub.com/view_video.php?viewkey=6b3018d5b57a2", "title": "V2"},
            {"id": "", "originalUrl": "https://www.pornhub.com/view_video.php?viewkey=6b3018d5b57a2&utm_source=dup", "title": "V2 dup"},
            {"id": "6b2fc929aaa10", "originalUrl": "https://www.pornhub.com/view_video.php?viewkey=6b2fc929aaa10", "title": "V3"},
        ]
    }
    items = extract_watched_items_from_manifest(manifest, base_url="https://www.pornhub.com/model/demo")
    assert [it.url.split("viewkey=")[1].split("&")[0] for it in items] == [
        "6b302c7d5c8d3",
        "6b3018d5b57a2",
        "6b2fc929aaa10",
    ]


# ── Issue 2: Pornhub chronological fetching & main-grid isolation ────────────


def test_pornhub_main_grid_isolation_drops_promos_and_profile_links(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    _load_auto_connectors(tmp_path, monkeypatch)
    from src.server.connector_registry import get_connector_descriptor
    from src.server.video_portal_engine import parse_portal_video_cards

    desc = get_connector_descriptor("pornhub_com")
    assert desc is not None

    html = """
    <html><body>
      <header>
        <ul id="hottestMenuSection" class="dropdownHottestVideos videos">
          <li class="pcVideoListItem"><a class="linkVideoThumb" href="/view_video.php?viewkey=6ac00ea64d008"><img src="https://cdn.example/p1.jpg" /></a></li>
        </ul>
        <ul id="recommMenuSection" class="dropdownReccomendedVideos videos">
          <li class="pcVideoListItem"><a class="linkVideoThumb" href="/view_video.php?viewkey=6ab555bc1ce3d"><img src="https://cdn.example/p2.jpg" /></a></li>
        </ul>
      </header>
      <div class="videoUList">
        <li class="pcVideoListItem"><a class="linkVideoThumb" href="/view_video.php?viewkey=pinned000"><img src="https://cdn.example/pin.jpg" /></a></li>
      </div>
      <div class="sidebar">
        <div class="phimage"><a href="/view_video.php?viewkey=6b169fce3a292"><img src="https://cdn.example/ad.jpg" /></a></div>
      </div>
      <ul id="mostRecentVideosSection" class="videos">
        <li class="pcVideoListItem" data-video-id="1">
          <div class="phimage"><a class="linkVideoThumb" href="/view_video.php?viewkey=6b2f2f659e0e7"><img data-src="https://cdn.example/v1.jpg" /></a></div>
          <span class="title"><a href="/view_video.php?viewkey=6b2f2f659e0e7" title="Real Video 1">Real Video 1</a></span>
        </li>
        <li class="pcVideoListItem" data-video-id="2">
          <div class="phimage"><a href="/model/someone-else"><img data-src="https://cdn.example/m1.jpg" /></a></div>
          <span class="title"><a href="/model/someone-else">Model Card</a></span>
        </li>
        <li class="pcVideoListItem" data-video-id="3">
          <div class="phimage"><a href="/users/random-user"><img data-src="https://cdn.example/u1.jpg" /></a></div>
        </li>
        <li class="pcVideoListItem" data-video-id="4">
          <div class="phimage"><a class="linkVideoThumb" href="/view_video.php?viewkey=6b2f2964e7e90"><img data-src="https://cdn.example/v2.jpg" /></a></div>
          <span class="title"><a href="/view_video.php?viewkey=6b2f2964e7e90" title="Real Video 2">Real Video 2</a></span>
        </li>
      </ul>
    </body></html>
    """
    cards = parse_portal_video_cards(html, "https://www.pornhub.com/pornstar/demo/videos?o=cm", desc)
    assert [c["id"] for c in cards] == ["6b2f2f659e0e7", "6b2f2964e7e90"]


def test_pornhub_chronological_tab_routing_and_chrome131_ua(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    _load_auto_connectors(tmp_path, monkeypatch)
    from src.server import profile_hub_recent as phr

    seen_requests: list[tuple[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_requests.append((str(request.url), request.headers.get("user-agent", "")))
        u = str(request.url)
        if u == "https://www.pornhub.com/channels/brazzers":
            return httpx.Response(200, text="<html><body><h1>Brazzers</h1></body></html>")
        if u == "https://www.pornhub.com/channels/brazzers/videos?o=da":
            body = """
            <html><body>
              <ul id="moreData">
                <li class="pcVideoListItem"><a class="linkVideoThumb" href="/view_video.php?viewkey=6b2cf549761b9"><img src="https://cdn.example/1.jpg"/></a><span class="title"><a href="/view_video.php?viewkey=6b2cf549761b9">Chan Latest</a></span></li>
              </ul>
              <li class="page_number"><a href="/channels/brazzers/videos?o=da&page=2">2</a></li>
            </body></html>
            """
            return httpx.Response(200, text=body)
        if u == "https://www.pornhub.com/model/valentinashowtime":
            return httpx.Response(200, text="<html><body><h1>Valentina</h1></body></html>")
        if u == "https://www.pornhub.com/model/valentinashowtime/videos?o=cm":
            body = """
            <html><body>
              <ul id="mostRecentVideosSection">
                <li class="pcVideoListItem"><a class="linkVideoThumb" href="/view_video.php?viewkey=6b0b643106353"><img src="https://cdn.example/2.jpg"/></a><span class="title"><a href="/view_video.php?viewkey=6b0b643106353">Model Latest</a></span></li>
              </ul>
              <a class="orangeButton" href="?o=cm&page=2">2</a>
              <div class="pagination3"><a href="/model/valentinashowtime/videos?o=cm&page=2">2</a></div>
            </body></html>
            """
            return httpx.Response(200, text=body)
        if u == "https://www.pornhub.com/users/oopsfamily":
            return httpx.Response(200, text="<html><body><h1>OopsFamily</h1></body></html>")
        if u == "https://www.pornhub.com/users/oopsfamily/videos?o=cm":
            body = """
            <html><body>
              <ul id="favouriteVideoSection"><li class="pcVideoListItem"><a href="/view_video.php?viewkey=fav999"><img src="https://cdn.example/f.jpg"/></a></li></ul>
              <ul class="videos row-3-thumbs gap-row-15">
                <li class="pcVideoListItem"><a class="linkVideoThumb" href="/view_video.php?viewkey=6b302c7d5c8d3"><img src="https://cdn.example/u1.jpg"/></a><span class="title"><a href="/view_video.php?viewkey=6b302c7d5c8d3">User Upload</a></span></li>
              </ul>
            </body></html>
            """
            return httpx.Response(200, text=body)
        return httpx.Response(404)

    monkeypatch.setattr(phr, "PublicHTTPSHttpxTransport", lambda: _MockTransport(handler))

    async def run():
        m_ch = await phr.read_recent_profile("https://www.pornhub.com/channels/brazzers", sort="new", skip_playlists=True)
        m_md = await phr.read_recent_profile("https://www.pornhub.com/model/valentinashowtime", sort="new", skip_playlists=True)
        m_us = await phr.read_recent_profile("https://www.pornhub.com/users/oopsfamily", sort="new", skip_playlists=True)
        return m_ch, m_md, m_us

    m_ch, m_md, m_us = asyncio.run(run())
    assert m_ch["sortVerified"] is True
    assert [v["id"] for v in m_ch["canonical_videos"]] == ["6b2cf549761b9"]
    assert m_md["sortVerified"] is True
    assert [v["id"] for v in m_md["canonical_videos"]] == ["6b0b643106353"]
    assert m_us["sortVerified"] is True
    assert [v["id"] for v in m_us["canonical_videos"]] == ["6b302c7d5c8d3"]
    assert any("o=da" in u for u, _ in seen_requests)
    assert any("o=cm" in u for u, _ in seen_requests)
    assert all("Chrome/131" in ua for _, ua in seen_requests)


# ── Issue 3: xHamster /newest & /videos fallback ─────────────────────────────


def test_xhamster_newest_and_users_videos_fallback(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    _load_auto_connectors(tmp_path, monkeypatch)
    from src.server import profile_hub_recent as phr

    def _initials_html(title: str, video_id: int, page_url: str, *, include_more_url: bool = False) -> str:
        payload: dict[str, Any] = {
            "pornstarSectionComponent": {"pornstar": {"name": title}},
            "videoModel": {},
            "layoutPage": {
                "videoListProps": {
                    "videoThumbProps": [
                        {
                            "id": video_id,
                            "title": f"{title} clip",
                            "pageURL": page_url,
                            "thumbURL": f"https://ic-vt-nss.xhcdn.com/{video_id}.jpg",
                            "duration": 600,
                        }
                    ]
                }
            },
        }
        if include_more_url:
            payload["newestVideoSectionComponent"] = {"moreUrl": "https://xhamster.com/pornstars/leana-lovings/newest"}
        return f"<html><body><script>window.initials={json.dumps(payload)};</script></body></html>"

    def handler(request: httpx.Request) -> httpx.Response:
        u = str(request.url)
        if u == "https://xhamster.com/pornstars/leana-lovings":
            return httpx.Response(200, text="<html><body><script>window.initials={\"pornstarSectionComponent\":{\"pornstar\":{\"name\":\"Leana Lovings\"}}};</script></body></html>")
        if u == "https://xhamster.com/pornstars/leana-lovings/newest":
            return httpx.Response(200, text=_initials_html("Leana Lovings", 32112262, "https://xhamster.com/videos/leana-clip-xh32112262"))
        if u == "https://xhamster.com/users/HomegrownVideoFH":
            return httpx.Response(200, text="<html><body><script>window.initials={\"displayUserModel\":{\"name\":\"HomegrownVideoFH\"}};</script></body></html>")
        if u == "https://xhamster.com/users/HomegrownVideoFH/videos":
            return httpx.Response(200, text=_initials_html("HomegrownVideoFH", 555001, "https://xhamster.com/videos/homegrown-xh555001"))
        return httpx.Response(404)

    monkeypatch.setattr(phr, "PublicHTTPSHttpxTransport", lambda: _MockTransport(handler))

    async def run():
        m_ps = await phr.read_recent_profile("https://xhamster.com/pornstars/leana-lovings", sort="new", skip_playlists=True)
        m_us = await phr.read_recent_profile("https://xhamster.com/users/HomegrownVideoFH", sort="new", skip_playlists=True)
        m_direct = await phr.read_recent_profile("https://xhamster.com/pornstars/leana-lovings/newest", sort="new", skip_playlists=True)
        return m_ps, m_us, m_direct

    m_ps, m_us, m_direct = asyncio.run(run())
    assert m_ps["sortVerified"] is True
    assert any("32112262" in str(v.get("id")) for v in m_ps["canonical_videos"])
    assert m_us["sortVerified"] is True
    assert any("555001" in str(v.get("id")) for v in m_us["canonical_videos"])
    assert m_direct["sortVerified"] is True
    assert any("32112262" in str(v.get("id")) for v in m_direct["canonical_videos"])


# ── Issue 4: XVideos JSON /videos/new/0 support ──────────────────────────────


def test_xvideos_json_bare_slug_dict_payload_and_prof_video_click(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    _load_auto_connectors(tmp_path, monkeypatch)
    from src.server.creator_watch_adapters import fetch_generic_portal_head

    fixed_now = datetime(2026, 12, 26, 21, 0, tzinfo=timezone.utc)
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        u = str(request.url)
        seen.append(u)
        if u == "https://www.xvideos.com/cum4k-1/videos/new/0":
            return httpx.Response(404)
        if u == "https://www.xvideos.com/channels/cum4k-1/videos/new/0":
            return httpx.Response(
                200,
                json={
                    "nb_videos": 391,
                    "nb_per_page": 36,
                    "videos": [
                        {
                            "id": 92916459,
                            "eid": "olvcaebdb60",
                            "u": "/prof-video-click/upload/cum4k-1/olvcaebdb60/sample_clip",
                            "tf": "Sample Clip",
                            "i": "https://thumb-cdn77.xvideos-cdn.com/sample.jpg",
                            "d": "22 min",
                            "ut": "2 days ago",
                        }
                    ],
                },
                headers={"ETag": '"xv-cum4k-v1"'},
            )
        if u == "https://www.xvideos.com/profiles/linanakamura1/videos/new/0":
            return httpx.Response(
                200,
                json={
                    "nb_videos": 379,
                    "nb_per_page": 36,
                    "videos": {
                        "1": {
                            "id": 92600001,
                            "eid": "older001",
                            "u": "/video.older001/older_clip",
                            "tf": "Older Clip",
                            "i": "https://thumb-cdn77.xvideos-cdn.com/old.jpg",
                            "d": "10 min",
                            "ut": "5 days ago",
                        },
                        "0": {
                            "id": 92620114,
                            "eid": "olouooi1032",
                            "u": "/prof-video-click/pornstar/linanakamura1/olouooi1032/investing_in_you",
                            "tf": "Newest Dict Clip",
                            "i": "https://thumb-cdn77.xvideos-cdn.com/new.jpg",
                            "d": "15 min",
                            "ut": "1 day ago",
                        },
                    },
                },
            )
        if u == "https://www.xvideos.com/models/angel-wicky2/videos/new/0":
            if request.headers.get("if-none-match") == '"xv-304"':
                return httpx.Response(304, headers={"ETag": '"xv-304"'})
            return httpx.Response(404)
        return httpx.Response(404)

    async def run():
        async with httpx.AsyncClient(transport=_MockTransport(handler)) as client:
            r_bare = await fetch_generic_portal_head("https://www.xvideos.com/cum4k-1", client=client, now=fixed_now)
            r_dict = await fetch_generic_portal_head("https://www.xvideos.com/profiles/linanakamura1", client=client, now=fixed_now)
            r_304 = await fetch_generic_portal_head(
                "https://www.xvideos.com/models/angel-wicky2",
                etag='"xv-304"',
                known_feed_url="https://www.xvideos.com/models/angel-wicky2/videos/new/0",
                client=client,
                now=fixed_now,
            )
            return r_bare, r_dict, r_304

    r_bare, r_dict, r_304 = asyncio.run(run())
    assert r_bare.is_chronological is True
    assert r_bare.tier == "tier_a"
    assert r_bare.resolved_feed_url == "https://www.xvideos.com/channels/cum4k-1/videos/new/0"
    assert r_bare.items[0].item_id == "olvcaebdb60"
    assert r_bare.items[0].numeric_id == 92916459
    assert r_bare.items[0].url == "https://www.xvideos.com/video.olvcaebdb60/sample_clip"

    assert r_dict.is_chronological is True
    assert [it.item_id for it in r_dict.items] == ["olouooi1032", "older001"]
    assert r_dict.items[0].url == "https://www.xvideos.com/video.olouooi1032/investing_in_you"

    assert r_304.not_modified is True
    assert r_304.http_status == 304
    assert r_304.tier == "tier_a"
    assert "https://www.xvideos.com/cum4k-1/videos/new/0" in seen
    assert "https://www.xvideos.com/channels/cum4k-1/videos/new/0" in seen


def test_xvideos_read_recent_profile_html_fallback_on_404(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    _load_auto_connectors(tmp_path, monkeypatch)
    from src.server import profile_hub_recent as phr

    def handler(request: httpx.Request) -> httpx.Response:
        u = str(request.url)
        if "/videos/new/" in u:
            return httpx.Response(404)
        if u == "https://www.xvideos.com/profiles/nojsonuser":
            html = """
            <html><body>
              <div class="thumb-block" data-eid="html001">
                <div class="thumb"><a href="/video.html001/html_clip"><img data-src="https://thumb.example/h.jpg"/></a></div>
                <div class="thumb-under"><p class="title"><a href="/video.html001/html_clip">HTML Fallback Clip</a></p></div>
              </div>
            </body></html>
            """
            return httpx.Response(200, text=html)
        return httpx.Response(404)

    monkeypatch.setattr(phr, "PublicHTTPSHttpxTransport", lambda: _MockTransport(handler))
    manifest = asyncio.run(phr.read_recent_profile("https://www.xvideos.com/profiles/nojsonuser", sort="new", skip_playlists=True))
    assert manifest["sortVerified"] is False
    assert [v["id"] for v in manifest["canonical_videos"]] == ["html001"]


# ── Issue 5: Eporner main-grid isolation & empty channel ─────────────────────


def test_eporner_main_grid_isolation_and_empty_channel(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    _load_auto_connectors(tmp_path, monkeypatch)
    from src.server.connector_registry import get_connector_descriptor
    from src.server import profile_hub_recent as phr
    from src.server.video_portal_engine import parse_portal_video_cards

    desc = get_connector_descriptor("eporner_com")
    assert desc is not None

    for container_id in ("vidresults", "vidresultstop", "pf-shelf-videos"):
        html = f"""
        <html><body>
          <div class="sidebar">
            <div class="mbcontent"><a href="/video-PROMO123/trending_ad"><img src="https://static.eporner.com/ad.jpg"/></a></div>
          </div>
          <div id="{container_id}" class="showall">
            <div class="mb hdy" data-id="11528678">
              <div class="mbimg"><div class="mbcontent">
                <a href="/video-u6Vam7AXdzX/real-clip/"><img src="https://static.eporner.com/15_240.jpg" alt="Real Clip"/></a>
              </div></div>
              <div class="mbunder">
                <p class="mbtit"><a href="/video-u6Vam7AXdzX/real-clip/">Real Clip Full Title</a></p>
                <p class="mbstats"><span class="mbtim">12:34</span><span class="mbvie">99,000</span></p>
              </div>
            </div>
          </div>
        </body></html>
        """
        cards = parse_portal_video_cards(html, "https://www.eporner.com/channel/blackedraw/", desc)
        assert len(cards) == 1
        assert cards[0]["id"] == "11528678"
        assert cards[0]["title"] == "Real Clip Full Title"
        assert cards[0]["duration"] == "12:34"

    def handler(request: httpx.Request) -> httpx.Response:
        if str(request.url).rstrip("/") == "https://www.eporner.com/channel/drilled":
            return httpx.Response(200, text="<html><body><h1>Drilled</h1><p>No videos yet.</p></body></html>")
        return httpx.Response(404)

    monkeypatch.setattr(phr, "PublicHTTPSHttpxTransport", lambda: _MockTransport(handler))
    manifest = asyncio.run(phr.read_recent_profile("https://www.eporner.com/channel/drilled/", sort="new", skip_playlists=True))
    assert manifest["success"] is True
    assert manifest["canonical_videos"] == []


def test_pornhub_retries_on_tiny_stub_response_and_drops_origin_header(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    _load_auto_connectors(tmp_path, monkeypatch)
    from src.server import profile_hub_recent as phr

    calls: dict[str, int] = {}
    seen_origin: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        u = str(request.url)
        calls[u] = calls.get(u, 0) + 1
        if "origin" in request.headers:
            seen_origin.append(request.headers["origin"])
        if u == "https://www.pornhub.com/pornstar/steve-rickz":
            if calls[u] == 1:
                return httpx.Response(200, text="<html><body>stub</body></html>")
            return httpx.Response(200, text="<html><body><h1>Steve Rickz</h1></body></html>")
        if u == "https://www.pornhub.com/pornstar/steve-rickz/videos?o=cm":
            if calls[u] == 1:
                return httpx.Response(200, text="<html><body>tiny</body></html>")
            return httpx.Response(
                200,
                text="""
                <html><body>
                  <ul id="mostRecentVideosSection">
                    <li class="pcVideoListItem"><a class="linkVideoThumb" href="/view_video.php?viewkey=6b2f2964e7e90"><img src="https://cdn.example/s1.jpg"/></a><span class="title"><a href="/view_video.php?viewkey=6b2f2964e7e90">Steve Upload</a></span></li>
                  </ul>
                </body></html>
                """ + (" " * 4200),
            )
        return httpx.Response(404)

    monkeypatch.setattr(phr, "PublicHTTPSHttpxTransport", lambda: _MockTransport(handler))
    manifest = asyncio.run(phr.read_recent_profile("https://www.pornhub.com/pornstar/steve-rickz", sort="new", skip_playlists=True))
    assert seen_origin == []
    assert calls["https://www.pornhub.com/pornstar/steve-rickz/videos?o=cm"] == 2
    assert manifest["sortVerified"] is True
    assert [v["id"] for v in manifest["canonical_videos"]] == ["6b2f2964e7e90"]


def test_pornhub_next_page_url_preserves_sort_query(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    _load_auto_connectors(tmp_path, monkeypatch)
    from src.server import profile_hub_recent as phr

    def handler(request: httpx.Request) -> httpx.Response:
        u = str(request.url)
        if u == "https://www.pornhub.com/model/page-demo":
            return httpx.Response(200, text="<html><body><h1>Demo</h1></body></html>" + (" " * 4200))
        if u == "https://www.pornhub.com/model/page-demo/videos?o=cm":
            return httpx.Response(
                200,
                text="""
                <html><body>
                  <ul id="mostRecentVideosSection">
                    <li class="pcVideoListItem"><a class="linkVideoThumb" href="/view_video.php?viewkey=6b0b643106353"><img src="https://cdn.example/1.jpg"/></a><span class="title"><a href="/view_video.php?viewkey=6b0b643106353">V1</a></span></li>
                  </ul>
                  <div class="pagination"><a href="/model/page-demo/videos?o=cm&page=2">2</a></div>
                </body></html>
                """ + (" " * 4200),
            )
        return httpx.Response(404)

    monkeypatch.setattr(phr, "PublicHTTPSHttpxTransport", lambda: _MockTransport(handler))
    manifest = asyncio.run(phr.read_recent_profile("https://www.pornhub.com/model/page-demo", sort="new", skip_playlists=True))
    assert manifest["hasMore"] is True
    assert manifest["nextPageUrl"] == "https://www.pornhub.com/model/page-demo/videos?o=cm&page=2"

