"""Regression tests for iOS H.264 HLS selection, proxy MIME-based HLS rewriting,
and full window.initials / /videos subpath artist profile pagination.
"""
from __future__ import annotations

import json
from unittest import mock

import httpx
import pytest
from fastapi.testclient import TestClient

from src.server import profile_hub_recent, server
from src.server.connector_registry import VideoPortalDescriptor
from src.server.video_portal_engine import extract_portal_stream_fallback


def _make_xhamster_descriptor(*, auto_discovered: bool = True) -> VideoPortalDescriptor:
    return VideoPortalDescriptor(
        id="xhamster_com",
        display_name="Sex Videos Tube",
        domains=("xhamster.com",),
        canonical_origin="https://xhamster.com",
        accent_color="#ffffff",
        enabled=True,
        auto_discovered=auto_discovered,
        content_rating="nsfw",
        icon_kind="video_portal",
        catalog_modes=("videos", "popular", "recent"),
        default_category="recent",
        search_categories=("all", "profiles", "videos"),
        capabilities=mock.Mock(
            archetype="video_portal",
            layout_mode="video_wall",
            supports_comments=False,
            supports_source_likes=False,
            supports_native_playback=True,
            supports_videos_tab=True,
            supports_playlists=False,
            supports_artist_profiles=True,
            supports_directories=False,
            supports_thread_reader=False,
            directory_kinds=(),
        ),
        url_hints={},
        routing={
            "videoIdRegex": r"/(?:video|videos|watch|clip|clips)/([A-Za-z0-9_-]+)",
            "videoPathPrefixes": ["/video/", "/videos/", "/watch/", "/clip/", "/clips/"],
            "creatorPrefixes": ["/creators/", "/artists/", "/profiles/", "/users/"],
            "channelPrefixes": ["/channels/"],
        },
        video_cards={
            "cardSelector": "div.container-88a92",
            "titleLinkSelector": "a[href]",
            "thumbSelector": "img",
            "thumbSrcAttrs": ["data-src", "src"],
            "paginationSelector": 'a[rel~="next"], .pagination a, .pager a',
            "pageHrefRegex": r"(?:/([0-9]+)|[?&](?:p|page)=([0-9]+))(?:$|[?#])",
            "pageBaseZero": False,
        },
        browse={"feeds": {"latest": "/", "popular": "/"}, "pageBaseZero": False, "directories": {}},
        search={"videosPathTemplate": "/search?q={query}&page={page}", "pageBaseZero": False},
        watch={"jsonLdSelector": 'script[type="application/ld+json"]', "titleSelector": "h1, h2"},
        stream_fallback={
            "hlsRegex": r"""(https?://[^\s"'<>]+?\.m3u8(?:\?[^\s"'<>]*)?)""",
            "hdMp4Regex": r"""(https?://[^\s"'<>]+?\.mp4(?:\?[^\s"'<>]*)?)""",
        },
    )


def test_extract_portal_stream_fallback_prefers_h264_and_rejects_truncated_m3u8():
    desc = _make_xhamster_descriptor()
    html = (
        '<script>window.x = {'
        '"av1": "https://video-nss-b.xhcdn.com/tok/media=hls4/026/299/096/_TPL_.av1.mp4.m3u8",'
        '"h264": "https://video-nss-b.xhcdn.com/tok/media=hls4/026/299/096/_TPL_.h264.mp4.m3u8"'
        '};</script>'
    )
    stream = extract_portal_stream_fallback(
        html, "https://xhamster.com/videos/demo-xhnlkKh", desc
    )
    assert stream["master_hls_url"].endswith("_TPL_.h264.mp4.m3u8")
    # hdMp4Regex must NOT truncate .mp4.m3u8 into a fake progressive .mp4
    non_auto = [q for q in stream["qualities"] if q["quality"].upper() != "AUTO"]
    assert non_auto == []


def test_extract_portal_stream_fallback_keeps_real_h264_mp4_over_av1():
    desc = _make_xhamster_descriptor()
    html = (
        '"av1_hls":"https://cdn.example/media=hls4/a/_TPL_.av1.mp4.m3u8",'
        '"h264_hls":"https://cdn.example/media=hls4/a/_TPL_.h264.mp4.m3u8",'
        '"av1_mp4":"https://cdn.example/a/720p.av1.mp4",'
        '"h264_mp4":"https://cdn.example/a/720p.h264.mp4"'
    )
    stream = extract_portal_stream_fallback(
        html, "https://xhamster.com/videos/demo-123", desc
    )
    assert stream["master_hls_url"].endswith("_TPL_.h264.mp4.m3u8")
    hd = [q for q in stream["qualities"] if q["quality"] == "HD"]
    assert len(hd) == 1
    assert hd[0]["url"].endswith("720p.h264.mp4")


def _permissive_safety():
    class _Safety:
        def is_enabled(self):
            return False

        def get_revision(self):
            return 0

        def is_url_rescued_by_safe_override(self, url):
            return False

        def assert_url_allowed(self, url, **kwargs):
            return None

        def assert_ytdlp_info_allowed(self, info, **kwargs):
            return None

    return _Safety()


def test_proxy_video_stream_rewrites_extm3u_even_when_url_ends_with_mp4():
    playlist_body = (
        "#EXTM3U\n"
        '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"\n'
        "720p.h264.mp4.m3u8\n"
        '#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=426x240,CODECS="avc1.4d4015,mp4a.40.2"\n'
        "240p.h264.mp4.m3u8\n"
    ).encode("utf-8")

    class _FakeUpstreamResp:
        status_code = 200
        url = "https://video-nss-b.xhcdn.com/tok/026/299/096/_TPL_.av1.mp4"
        headers = {"content-type": "application/vnd.apple.mpegurl"}

        async def aiter_bytes(self, chunk_size=65536):
            yield playlist_body

        async def aclose(self):
            return None

    class _FakeClient:
        def build_request(self, method, url, headers=None):
            return {"method": method, "url": url, "headers": headers or {}}

        async def send(self, req, stream=True):
            return _FakeUpstreamResp()

        async def aclose(self):
            return None

    fake_safety = _permissive_safety()

    with (
        mock.patch.object(server, "get_content_safety_service", return_value=fake_safety),
        mock.patch.object(server, "get_video_proxy_client", return_value=_FakeClient()),
    ):
        client = TestClient(server.app)
        resp = client.get(
            "/api/proxy-video-stream",
            params={
                "url": "https://video-nss-b.xhcdn.com/tok/026/299/096/_TPL_.av1.mp4",
                "referer": "https://xhamster.com/videos/demo-xhnlkKh",
            },
        )
    assert resp.status_code == 200
    assert "mpegurl" in resp.headers.get("content-type", "").lower()
    assert "/api/proxy-video-stream?url=" in resp.text
    assert "hls_child=1" in resp.text
    assert "\n720p.h264.mp4.m3u8" not in resp.text


def test_video_stream_qualities_prefers_h264_initials_over_av1_portal_fallback():
    target_url = "https://xhamster.com/videos/im-late-for-work-think-we-can-make-it-quick-xhnlkKh"
    desc = _make_xhamster_descriptor(auto_discovered=True)

    av1_portal_payload = {
        "is_hls": True,
        "master_hls_url": (
            "/api/proxy-video-stream?url="
            "https%3A//video-nss-b.xhcdn.com/tok/026/299/096/_TPL_.av1.mp4.m3u8"
            "&referer=https%3A//xhamster.com/videos/im-late-for-work-think-we-can-make-it-quick-xhnlkKh"
        ),
        "target_page": target_url,
        "qualities": [],
        "current_height": None,
    }
    h264_initials_payload = {
        "is_hls": True,
        "master_hls_url": (
            "/api/proxy-video-stream?url="
            "https%3A//video-nss-h.xhcdn.com/tok/026/299/096/_TPL_.h264.mp4.m3u8"
            "&referer=https%3A//xhamster.com/videos/im-late-for-work-think-we-can-make-it-quick-xhnlkKh"
        ),
        "target_page": target_url,
        "qualities": [],
        "current_height": None,
    }

    fake_safety = _permissive_safety()

    with (
        mock.patch.object(server, "get_content_safety_service", return_value=fake_safety),
        mock.patch.object(server, "_qualities_cache", {}),
        mock.patch.object(server, "_qualities_inflight", {}),
        mock.patch("src.server.connector_registry.find_connector_for_url", return_value=desc),
        mock.patch.object(
            server,
            "_resolve_video_portal_stream_fallback",
            new=mock.AsyncMock(return_value=av1_portal_payload),
        ),
        mock.patch.object(
            server,
            "_resolve_window_initials_stream_fast",
            new=mock.AsyncMock(return_value=h264_initials_payload),
        ),
    ):
        client = TestClient(server.app)
        resp = client.get("/api/video-stream-qualities", params={"url": target_url, "nocache": 1})

    assert resp.status_code == 200
    data = resp.json()
    assert "_TPL_.h264.mp4.m3u8" in data["master_hls_url"]
    assert "_TPL_.av1.mp4" not in data["master_hls_url"]


@pytest.mark.asyncio
async def test_read_recent_video_portal_users_profile_falls_back_to_videos_subpath_and_paginates():
    desc = _make_xhamster_descriptor(auto_discovered=True)

    root_initials = {
        "displayUserModel": {
            "name": "cumatozz",
            "thumbURL": "https://ic-ut-nss.xhcdn.com/avatar.jpg",
        },
        "counters": {"videos": 277, "moments": 143, "galleries": 0},
    }
    p1_initials = {
        "videoListComponent": {
            "videoThumbProps": [
                {
                    "id": 1001,
                    "title": "Page 1 Video",
                    "duration": 600,
                    "views": 1200,
                    "pageURL": "https://xhamster.com/videos/page-1-video-xh1",
                    "thumbURL": "https://ic-vt-nss.xhcdn.com/p1.jpg",
                    "isHD": True,
                }
            ]
        }
    }
    p2_initials = {
        "videoListComponent": {
            "videoThumbProps": [
                {
                    "id": 2002,
                    "title": "Page 2 Video",
                    "duration": 420,
                    "views": 3400,
                    "pageURL": "https://xhamster.com/videos/page-2-video-xh2",
                    "thumbURL": "https://ic-vt-nss.xhcdn.com/p2.jpg",
                    "isHD": True,
                }
            ]
        }
    }

    root_html = f"<html><script>window.initials={json.dumps(root_initials)};</script></html>"
    p1_html = (
        f"<html><script>window.initials={json.dumps(p1_initials)};</script>"
        '<a href="https://xhamster.com/users/cumatozz/videos/2">2</a>'
        '<a href="https://xhamster.com/users/cumatozz/videos/10">10</a></html>'
    )
    p2_html = (
        f"<html><script>window.initials={json.dumps(p2_initials)};</script>"
        '<a href="https://xhamster.com/users/cumatozz/videos/3">3</a>'
        '<a href="https://xhamster.com/users/cumatozz/videos/10">10</a></html>'
    )

    pages = {
        "https://xhamster.com/users/cumatozz": root_html,
        "https://xhamster.com/users/cumatozz/videos": p1_html,
        "https://xhamster.com/users/cumatozz/videos/2": p2_html,
    }

    class _FakeAsyncClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def get(self, url):
            body = pages.get(url)
            if body is None:
                return httpx.Response(404, request=httpx.Request("GET", url))
            return httpx.Response(200, text=body, request=httpx.Request("GET", url))

    with mock.patch.object(profile_hub_recent.httpx, "AsyncClient", _FakeAsyncClient):
        res_p1 = await profile_hub_recent._read_recent_video_portal(
            "https://xhamster.com/users/cumatozz", desc, page=1
        )
        res_p2 = await profile_hub_recent._read_recent_video_portal(
            "https://xhamster.com/users/cumatozz", desc, page=2
        )
        res_p2_from_url = await profile_hub_recent._read_recent_video_portal(
            "https://xhamster.com/users/cumatozz/videos/2", desc, page=1
        )

    assert res_p1["page"] == 1
    assert res_p1["hasMore"] is True
    assert res_p1["nextPage"] == 2
    assert res_p1["nextPageUrl"] == "https://xhamster.com/users/cumatozz/videos/2"
    assert res_p1["profile_data"]["stats"]["videos"] == 277
    assert [v["title"] for v in res_p1["canonical_videos"]] == ["Page 1 Video"]
    assert res_p1["canonical_videos"][0]["creatorUrl"] == "https://xhamster.com/users/cumatozz"

    assert res_p2["page"] == 2
    assert res_p2["hasMore"] is True
    assert res_p2["nextPage"] == 3
    assert [v["title"] for v in res_p2["canonical_videos"]] == ["Page 2 Video"]

    # Even if a client passes page=1 with a /videos/2 URL, page_num=2 is preserved
    assert res_p2_from_url["page"] == 2
    assert [v["title"] for v in res_p2_from_url["canonical_videos"]] == ["Page 2 Video"]


@pytest.mark.asyncio
async def test_read_recent_video_portal_extracts_real_avatar_and_full_metadata():
    desc = _make_xhamster_descriptor(auto_discovered=True)
    root_initials = {
        "displayUserModel": {
            "name": "cumatozz",
            "thumbURL": "https://ic-ut-nss.xhcdn.com/real-avatar.webp",
        },
        "pornstarSectionComponent": {
            "pornstar": {
                "name": "Comatozze",
                "subscriptionModel": {"subscribers": 704365},
                "isVerified": True,
                "viewsCount": 2509789380,
                "imageThumbUrl": "https://ic-tt-nss.xhcdn.com/banner.webp",
            }
        },
        "interests": {
            "interestsList": [
                {"name": "Anal Sex", "url": "https://xhamster.com/dating?f=3"}
            ]
        },
        "websiteLinkComponent": {
            "text": "https://fansly.com/comatozze/t4",
        },
        "profileEditableAboutMe": {"mailVerified": True},
        "counters": {"videos": 277, "moments": 143, "galleries": 0},
    }
    root_html = (
        f'<html><img src="https://static-ah.xhcdn.com/images/gift/110_300.png?1" />'
        f'<script>window.initials={json.dumps(root_initials)};</script></html>'
    )
    v_html = '<html><script>window.initials={"videoListComponent":{"videoThumbProps":[]}};</script></html>'

    class _FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return None

        async def get(self, url):
            if url.endswith("/videos"):
                return httpx.Response(200, text=v_html, request=httpx.Request("GET", url))
            return httpx.Response(200, text=root_html, request=httpx.Request("GET", url))

    with mock.patch.object(profile_hub_recent.httpx, "AsyncClient", _FakeClient):
        res = await profile_hub_recent._read_recent_video_portal(
            "https://xhamster.com/users/cumatozz", desc, page=1
        )

    pd = res["profile_data"]
    assert pd["avatarUrl"] == "https://ic-ut-nss.xhcdn.com/real-avatar.webp"
    assert "/images/gift/" not in pd["avatarUrl"]
    assert pd["bannerUrl"] == "https://ic-tt-nss.xhcdn.com/banner.webp"
    assert pd["verified"] is True
    assert pd["stats"]["subscribers"] == 704365
    assert pd["stats"]["views"] == 2509789380
    assert pd["stats"]["videos"] == 277
    assert pd["stats"]["shorts"] == 143
    assert pd["portalInfo"]["website"] == "https://fansly.com/comatozze/t4"
    assert pd["interests"][0]["name"] == "Anal Sex"


@pytest.mark.asyncio
async def test_resolve_progressive_video_prefers_h264_hls_over_av1():
    from src.server import timeline_video_save

    fake_info = {
        "duration": 917,
        "thumbnail": "https://cdn.example/thumb.jpg",
        "formats": [
            {
                "format_id": "hls-av1",
                "protocol": "m3u8_native",
                "vcodec": "av01.0.05M.08",
                "acodec": "mp4a.40.2",
                "url": "https://cdn.example/hls/_TPL_.av1.mp4.m3u8",
            },
            {
                "format_id": "hls-h264",
                "protocol": "m3u8_native",
                "vcodec": "avc1.4d401f",
                "acodec": "mp4a.40.2",
                "url": "https://cdn.example/hls/_TPL_.h264.mp4.m3u8",
            },
        ],
    }

    class _FakeYDL:
        def __init__(self, opts):
            self.cookiejar = None

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return None

        def extract_info(self, url, download=False):
            return fake_info

    master_m3u8 = (
        "#EXTM3U\n"
        '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"\n'
        "720p.h264.mp4.m3u8\n"
    )
    checked_urls = []

    async def _fake_fetch(url, headers=None, cookie_origin=None):
        checked_urls.append(url)
        return url, master_m3u8

    with (
        mock.patch.object(timeline_video_save, "get_content_safety_service", return_value=_permissive_safety()),
        mock.patch("yt_dlp.YoutubeDL", _FakeYDL),
        mock.patch.object(timeline_video_save, "fetch_hls_master", _fake_fetch),
    ):
        resolved = await timeline_video_save.resolve_progressive_video(
            "xhnlkKh",
            "https://xhamster.com/videos/demo-xhnlkKh",
            lambda u, r: {},
            lambda jar, c, u: None,
        )

    assert checked_urls[0].endswith("_TPL_.h264.mp4.m3u8")
    assert resolved["stream_url"].endswith("_TPL_.h264.mp4.m3u8")

