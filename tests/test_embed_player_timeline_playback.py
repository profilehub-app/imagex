"""Synthetic backend tests for embed-player XHR stream resolution, HLS rewrite, and redirect/cookie safety."""

import json
import sys
import types
from typing import Any, Dict, List, Optional

import httpx
import pytest
from fastapi import Request

from src.server import server
from src.server.content_safety_service import SafeModeBlockedError, get_content_safety_service


EMBED_PAGE_URL = "https://video-platform-b.example/video-AbCdEf12345/sample-clip/"
SAMPLE_HEX_HASH = "0123456789abcdef0123456789abcdef"


class _FakeHeaders:
    """Minimal case-insensitive headers wrapper supporting get_list('set-cookie')."""

    def __init__(self, data: Optional[Dict[str, Any]] = None, set_cookies: Optional[List[str]] = None):
        self._items: Dict[str, Any] = {k.lower(): v for k, v in (data or {}).items()}
        self._set_cookies: List[str] = list(set_cookies or [])

    def get(self, key: str, default: Any = None) -> Any:
        return self._items.get(key.lower(), default)

    def get_list(self, key: str) -> List[str]:
        if key.lower() == "set-cookie":
            return list(self._set_cookies)
        val = self._items.get(key.lower())
        if val is None:
            return []
        return list(val) if isinstance(val, (list, tuple)) else [str(val)]


class _FakeResponse:
    def __init__(
        self,
        status_code: int = 200,
        text: str = "",
        json_data: Optional[Dict[str, Any]] = None,
        headers: Optional[Dict[str, Any]] = None,
        set_cookies: Optional[List[str]] = None,
        url: str = "",
    ):
        self.status_code = status_code
        self.text = text
        self._json_data = json_data
        self.headers = _FakeHeaders(headers, set_cookies=set_cookies)
        self.url = url
        self.cookies: Dict[str, str] = {}

    def json(self) -> Dict[str, Any]:
        if self._json_data is not None:
            return self._json_data
        return json.loads(self.text)


class _RecordingAsyncClient:
    """AsyncClient stub that enforces follow_redirects=False and records every GET call."""

    def __init__(self, handler, recorded_calls: List[Dict[str, Any]], **kwargs):
        self._handler = handler
        self._recorded_calls = recorded_calls
        self.init_kwargs = kwargs
        self.cookies = {}

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        return False

    async def get(self, url: str, headers: Optional[Dict[str, str]] = None, follow_redirects: bool = False):
        self._recorded_calls.append({
            "url": url,
            "headers": dict(headers or {}),
            "follow_redirects": follow_redirects,
        })
        return await self._handler(url, dict(headers or {}), follow_redirects)


def _sample_embed_html() -> str:
    return (
        '<html><head>'
        '<meta property="og:image" content="https://cdn.video-platform-b.example/thumb.jpg" />'
        '</head><body>'
        f'<script>EP.video.player.hash = "{SAMPLE_HEX_HASH}"; '
        'var meta = {"duration": "PT2M15S"};</script>'
        '</body></html>'
    )


def _sample_xhr_payload() -> Dict[str, Any]:
    return {
        "available": True,
        "sources": {
            "hls": {
                "auto": {
                    "src": "https://cdn.video-platform-b.example/hls/AbCdEf12345/master.m3u8",
                }
            },
            "mp4": {
                "2160p 4K": {"src": "https://cdn.video-platform-b.example/mp4/2160p-h264.mp4", "vcodec": "avc1.640033"},
                "1440p QHD": {"src": "https://cdn.video-platform-b.example/mp4/1440p-h264.mp4", "vcodec": "avc1.64002a"},
                "1080p AV1": {"src": "https://cdn.video-platform-b.example/mp4/1080p-av1.mp4", "vcodec": "av01.0.08M.08"},
                "1080p HD": {"src": "https://cdn.video-platform-b.example/mp4/1080p-h264.mp4", "vcodec": "avc1.640028"},
                "720p HD": {"src": "https://cdn.video-platform-b.example/mp4/720p-h264.mp4", "vcodec": "avc1.4d401f"},
                "broken": {"src": "https://cdn.video-platform-b.example/mp4/na.mp4"},
            },
        },
    }


def _install_fake_ytdlp(monkeypatch, extract_fn):
    class _FakeCookieJar(list):
        def set_cookie(self, c):
            self.append(c)

    class _FakeYoutubeDL:
        def __init__(self, opts):
            self.opts = opts
            self.cookiejar = _FakeCookieJar()

        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc, tb):
            return False

        def extract_info(self, target, download=False):
            return extract_fn(target, download)

    fake_mod = types.ModuleType("yt_dlp")
    fake_mod.YoutubeDL = _FakeYoutubeDL
    monkeypatch.setitem(sys.modules, "yt_dlp", fake_mod)


@pytest.fixture(autouse=True)
def _clean_caches():
    from src.server.watch_html_cache import clear_watch_html_cache
    from src.server.video_session_cache import clear_video_session_cache
    server._qualities_cache.clear()
    server._qualities_inflight.clear()
    clear_watch_html_cache()
    clear_video_session_cache()
    yield
    server._qualities_cache.clear()
    server._qualities_inflight.clear()
    clear_watch_html_cache()
    clear_video_session_cache()


@pytest.mark.asyncio
async def test_qualities_enriches_master_hls_via_embed_player_provider(monkeypatch):
    """For embed-player pages, fast-path XHR resolves adaptive master_hls_url BEFORE yt-dlp."""
    ytdlp_called = {"count": 0}

    def _fail_if_ytdlp(target, download=False):
        ytdlp_called["count"] += 1
        raise AssertionError("yt-dlp should not run when embed-player fast-path succeeds")

    _install_fake_ytdlp(monkeypatch, _fail_if_ytdlp)

    calls: List[Dict[str, Any]] = []

    async def handler(url: str, headers: Dict[str, str], follow_redirects: bool):
        assert follow_redirects is False
        if "/api/video/AbCdEf12345" in url or "/xhr/video/AbCdEf12345" in url:
            return _FakeResponse(200, json_data=_sample_xhr_payload(), url=url)
        return _FakeResponse(200, text=_sample_embed_html(), set_cookies=["sess_id=tok123; Path=/"], url=url)

    monkeypatch.setattr(server, "get_portal_fast_http_client", lambda: _RecordingAsyncClient(handler, calls))
    monkeypatch.setattr(server, "_get_video_download_headers", lambda u, r=None: {"User-Agent": "TestAgent", "Cookie": "age_verified=1"})

    resp = await server.get_video_stream_qualities(url=EMBED_PAGE_URL, referer=None, _t=None)
    assert resp.status_code == 200
    payload = json.loads(resp.body)
    assert ytdlp_called["count"] == 0
    assert payload["is_hls"] is True
    assert "master.m3u8" in (payload["master_hls_url"] or "")
    heights = [q["height"] for q in payload["qualities"]]
    assert heights == [2160, 1440, 1080, 720]
    assert len(calls) == 2
    assert "sess_id=tok123" in calls[1]["headers"].get("Cookie", "")


@pytest.mark.asyncio
async def test_qualities_falls_back_to_xhr_when_ytdlp_unavailable_without_unbound_raw_hdrs(monkeypatch):
    """When yt_dlp is unavailable (ImportError before raw_hdrs assignment), XHR fallback succeeds with 2160p/1440p/720p."""
    # Force ImportError on `import yt_dlp` so raw_hdrs would have raised UnboundLocalError if uninitialized.
    monkeypatch.setitem(sys.modules, "yt_dlp", None)

    calls: List[Dict[str, Any]] = []

    async def handler(url: str, headers: Dict[str, str], follow_redirects: bool):
        if "/api/video/AbCdEf12345" in url or "/xhr/video/AbCdEf12345" in url:
            return _FakeResponse(200, json_data=_sample_xhr_payload(), url=url)
        return _FakeResponse(200, text=_sample_embed_html(), url=url)

    monkeypatch.setattr(server.httpx, "AsyncClient", lambda **kw: _RecordingAsyncClient(handler, calls, **kw))
    monkeypatch.setattr(server, "_resolve_video_portal_stream_fallback", lambda target: _async_return(None))
    monkeypatch.setattr(server, "_get_video_download_headers", lambda u, r=None: {"User-Agent": "TestAgent"})

    resp = await server.get_video_stream_qualities(url=EMBED_PAGE_URL, referer=None, _t=None)
    assert resp.status_code == 200
    payload = json.loads(resp.body)
    assert payload["is_hls"] is True
    assert "master.m3u8" in (payload["master_hls_url"] or "")
    heights = [q["height"] for q in payload["qualities"]]
    assert heights == [2160, 1440, 1080, 720]
    labels = {q["height"]: q["label"] for q in payload["qualities"]}
    assert labels[2160] == "4K 2160p"
    assert labels[1440] == "2K 1440p"
    assert labels[720] == "720p HD"
    # Ensure H.264 won over AV1 for 1080p and raw_url is stripped from public payload
    q1080 = next(q for q in payload["qualities"] if q["height"] == 1080)
    assert "1080p-h264.mp4" in q1080["streamUrl"]
    assert "raw_url" not in q1080


@pytest.mark.asyncio
async def test_safe_mode_veto_before_and_after_await_blocks_fallback_and_cache(monkeypatch):
    """SafeModeBlockedError before or after await must propagate (403), skip fallbacks, and never populate cache."""
    # Case A: veto before await
    fallback_called = False

    async def _fail_if_called(*args, **kwargs):
        nonlocal fallback_called
        fallback_called = True
        return None

    class _PreBlockSafety:
        def is_enabled(self):
            return True

        def get_revision(self):
            return 1

        def assert_url_allowed(self, url, allow_safe_asset_rescue=True):
            raise SafeModeBlockedError("blocked_pre_await")

        def assert_ytdlp_info_allowed(self, info, url=""):
            raise SafeModeBlockedError("blocked_pre_await")

    orig_embed_resolver = server._resolve_embed_player_xhr_streams
    monkeypatch.setattr(server, "get_content_safety_service", lambda: _PreBlockSafety())
    monkeypatch.setattr(server, "_resolve_embed_player_xhr_streams", _fail_if_called)

    with pytest.raises(SafeModeBlockedError):
        await server.get_video_stream_qualities(url=EMBED_PAGE_URL, referer=None, _t=None)
    assert fallback_called is False
    assert len(server._qualities_cache) == 0

    # Case B: Safe Mode toggles ON during await inside XHR resolution
    state = {"blocked": False}

    class _ToggleSafety:
        def is_enabled(self):
            return state["blocked"]

        def get_revision(self):
            return 2 if state["blocked"] else 1

        def assert_url_allowed(self, url, allow_safe_asset_rescue=True):
            if state["blocked"]:
                raise SafeModeBlockedError("blocked_post_await")

        def assert_ytdlp_info_allowed(self, info, url=""):
            if state["blocked"]:
                raise SafeModeBlockedError("blocked_post_await")

    monkeypatch.setattr(server, "get_content_safety_service", lambda: _ToggleSafety())
    monkeypatch.setattr(server, "_resolve_embed_player_xhr_streams", orig_embed_resolver)
    monkeypatch.setitem(sys.modules, "yt_dlp", None)
    monkeypatch.setattr(server, "_resolve_video_portal_stream_fallback", lambda target: _async_return(None))
    monkeypatch.setattr(server, "_get_video_download_headers", lambda u, r=None: {"User-Agent": "TestAgent"})

    calls: List[Dict[str, Any]] = []

    async def toggle_handler(url: str, headers: Dict[str, str], follow_redirects: bool):
        if "/api/video/AbCdEf12345" in url or "/xhr/video/AbCdEf12345" in url:
            # Safe Mode flips ON while the XHR response is in flight
            state["blocked"] = True
            return _FakeResponse(200, json_data=_sample_xhr_payload(), url=url)
        return _FakeResponse(200, text=_sample_embed_html(), url=url)

    monkeypatch.setattr(server.httpx, "AsyncClient", lambda **kw: _RecordingAsyncClient(toggle_handler, calls, **kw))

    with pytest.raises(SafeModeBlockedError):
        await server.get_video_stream_qualities(url=EMBED_PAGE_URL, referer=None, _t=None)
    assert len(server._qualities_cache) == 0


@pytest.mark.asyncio
async def test_resolve_best_video_stream_uses_real_embed_vid_and_preserves_same_origin_cookie(monkeypatch):
    """Passing vid_id='vid' must query XHR with the real embed_vid from target_page and keep same-origin session cookies."""
    calls: List[Dict[str, Any]] = []

    async def handler(url: str, headers: Dict[str, str], follow_redirects: bool):
        assert follow_redirects is False
        if "/api/video/" in url or "/xhr/video/" in url:
            assert "AbCdEf12345" in url
            assert "/vid?" not in url
            assert "session_tok=xyz789" in headers.get("Cookie", "")
            assert "age_verified=1" in headers.get("Cookie", "")
            assert headers.get("Referer") == EMBED_PAGE_URL
            return _FakeResponse(200, json_data=_sample_xhr_payload(), url=url)
        return _FakeResponse(
            200,
            text=_sample_embed_html(),
            set_cookies=["session_tok=xyz789; Path=/; HttpOnly"],
            url=url,
        )

    monkeypatch.setattr(server.httpx, "AsyncClient", lambda **kw: _RecordingAsyncClient(handler, calls, **kw))
    monkeypatch.setattr(
        server,
        "_get_video_download_headers",
        lambda u, r=None: {"User-Agent": "TestAgent", "Cookie": "age_verified=1"},
    )

    meta = await server._resolve_best_video_stream_with_meta("vid", EMBED_PAGE_URL)
    assert meta["stream_url"] == "https://cdn.video-platform-b.example/mp4/2160p-h264.mp4"
    assert meta["height"] == 2160
    assert meta["width"] == 3840
    assert meta["duration_seconds"] == 135.0
    assert meta["thumbnail_url"] == "https://cdn.video-platform-b.example/thumb.jpg"
    assert len(calls) == 2


@pytest.mark.asyncio
async def test_validated_http_get_strips_cookies_and_referer_cross_origin_and_blocks_disallowed_redirect():
    """Cross-origin redirects must strip Cookie and Referer, and redirects to blocked URLs must fail before fetching."""
    # Part 1: cross-origin redirect strips Cookie and Referer
    calls: List[Dict[str, Any]] = []

    async def redirect_handler(url: str, headers: Dict[str, str], follow_redirects: bool):
        assert follow_redirects is False
        if url == "https://origin-a.example/start":
            return _FakeResponse(
                302,
                headers={"Location": "https://origin-b.example/dest"},
                set_cookies=["secret_a=1; Path=/"],
                url=url,
            )
        return _FakeResponse(200, text="ok", set_cookies=["untrusted_b=2; Path=/"], url=url)

    client = _RecordingAsyncClient(redirect_handler, calls)
    origin_cookies = {"auth_tok": "topsecret"}
    safety = get_content_safety_service()

    resp, final_url = await server._validated_http_get(
        client,
        "https://origin-a.example/start",
        headers={"User-Agent": "TestAgent", "Referer": "https://origin-a.example/ref", "Cookie": "raw_leak=should_strip"},
        safety=safety,
        authorized_origin=("https", "origin-a.example"),
        origin_cookies=origin_cookies,
    )
    assert resp.status_code == 200
    assert final_url == "https://origin-b.example/dest"
    assert len(calls) == 2
    # First hop (authorized origin) gets origin_cookies, NOT raw_leak
    assert "auth_tok=topsecret" in calls[0]["headers"].get("Cookie", "")
    assert "raw_leak" not in calls[0]["headers"].get("Cookie", "")
    # Second hop (cross-origin) gets NEITHER Cookie NOR Referer
    assert "Cookie" not in calls[1]["headers"]
    assert "Referer" not in calls[1]["headers"]
    # origin_cookies learned secret_a from authorized origin, NOT untrusted_b from cross-origin
    assert origin_cookies.get("secret_a") == "1"
    assert "untrusted_b" not in origin_cookies

    # Part 2: redirect to Safe-Mode-blocked destination is rejected BEFORE requesting it
    blocked_calls: List[Dict[str, Any]] = []

    class _BlockDestSafety:
        def assert_url_allowed(self, url, allow_safe_asset_rescue=True):
            if "blocked-dest.example" in url:
                raise SafeModeBlockedError("blocked_redirect_target")

    async def blocked_redirect_handler(url: str, headers: Dict[str, str], follow_redirects: bool):
        if url == "https://origin-a.example/start":
            return _FakeResponse(302, headers={"Location": "https://blocked-dest.example/private"}, url=url)
        raise AssertionError("Blocked redirect destination must NEVER be requested!")

    blocked_client = _RecordingAsyncClient(blocked_redirect_handler, blocked_calls)
    with pytest.raises(SafeModeBlockedError):
        await server._validated_http_get(
            blocked_client,
            "https://origin-a.example/start",
            headers={"User-Agent": "TestAgent"},
            safety=_BlockDestSafety(),
        )
    assert len(blocked_calls) == 1
    assert blocked_calls[0]["url"] == "https://origin-a.example/start"


@pytest.mark.asyncio
async def test_proxy_hls_rewrite_uses_validated_post_redirect_upstream_url(monkeypatch):
    """HLS #EXTM3U relative segment and URI= links must resolve against upstream_resp.url after redirect."""
    from tests.test_proxy_video_stream_resilience import make_isolated_proxy

    class _RedirectedHlsUpstream:
        def __init__(self, final_url: str, manifest_text: str):
            self.status_code = 200
            self.url = final_url
            self._body = manifest_text.encode("utf-8")
            self.headers = {"content-type": "application/vnd.apple.mpegurl"}
            self.closed = False

        async def aread(self):
            return self._body

        async def aclose(self):
            self.closed = True

    manifest = (
        "#EXTM3U\n"
        '#EXT-X-KEY:METHOD=AES-128,URI="keys/enc.key"\n'
        "#EXTINF:6.0,\n"
        "seg_001.ts\n"
    )
    upstream = _RedirectedHlsUpstream("https://edge-cdn.portal.example/hls/v2/master.m3u8", manifest)

    async def send_impl(request, stream):
        return upstream

    from urllib.parse import urljoin as _urljoin
    endpoint, client = make_isolated_proxy(send_impl)
    endpoint.__globals__["urljoin"] = _urljoin
    req = Request({"type": "http", "method": "GET", "headers": []})
    resp = await endpoint(
        req,
        url="https://origin.portal.example/hls/master.m3u8",
        referer="https://portal.example/watch/123",
        download=False,
        filename=None,
        height=None,
    )
    assert resp.status_code == 200
    body = resp.body.decode("utf-8")
    assert "edge-cdn.portal.example%2Fhls%2Fv2%2Fseg_001.ts" in body
    assert "edge-cdn.portal.example%2Fhls%2Fv2%2Fkeys%2Fenc.key" in body
    assert "origin.portal.example" not in body
    assert upstream.closed and client.closed

    # If redirected upstream_resp.url is vetoed by Safe Mode, it must raise SafeModeBlockedError (not 500)
    class _BlockRedirectHlsSafety:
        def assert_url_allowed(self, url, allow_safe_asset_rescue=True):
            if "blocked-edge.portal.example" in url:
                raise SafeModeBlockedError("blocked_hls_redirect")

        def is_url_rescued_by_safe_override(self, url):
            return False

    from src.server.video_session_cache import clear_video_session_cache
    clear_video_session_cache()
    blocked_upstream = _RedirectedHlsUpstream("https://blocked-edge.portal.example/hls/v2/master.m3u8", manifest)
    endpoint_blocked, _ = make_isolated_proxy(lambda req_, stream: _async_return(blocked_upstream))
    endpoint_blocked.__globals__["urljoin"] = _urljoin
    endpoint_blocked.__globals__["get_content_safety_service"] = lambda: _BlockRedirectHlsSafety()
    with pytest.raises(SafeModeBlockedError):
        await endpoint_blocked(
            req,
            url="https://origin.portal.example/hls/master.m3u8",
            referer="https://portal.example/watch/123",
            download=False,
            filename=None,
            height=None,
        )


@pytest.mark.asyncio
async def test_embed_xhr_resolver_short_circuits_direct_providers_without_http(monkeypatch):
    """Direct providers (youtube.com, viewkey=) must short-circuit with zero HTTP GET requests."""
    calls: List[Dict[str, Any]] = []

    async def fail_handler(url: str, headers: Dict[str, str], follow_redirects: bool):
        raise AssertionError(f"Unexpected HTTP call for direct provider: {url}")

    monkeypatch.setattr(server.httpx, "AsyncClient", lambda **kw: _RecordingAsyncClient(fail_handler, calls, **kw))

    assert await server._resolve_embed_player_xhr_streams("https://www.youtube.com/watch?v=dQw4w9WgXcQ") is None
    assert await server._resolve_embed_player_xhr_streams("https://portal.example/view_video.php?viewkey=abc123456") is None
    assert len(calls) == 0



@pytest.mark.asyncio
async def test_xhr_aligns_www_vs_apex_origin_template_and_apex_to_www_redirect(monkeypatch):
    """When get_embed_xhr_url returns apex for a www. page (or after apex->www redirect), XHR aligns to final_page_url origin."""
    # Case 1: canonical www. page where template returns apex URL (same apex domain)
    www_page = "https://www.video-platform-b.example/video-AbCdEf12345/sample-clip/"
    calls_www: List[Dict[str, Any]] = []

    monkeypatch.setattr(
        server,
        "get_embed_xhr_url",
        lambda vid, enc_hash, page_url=None: f"https://video-platform-b.example/xhr/video/{vid}?hash={enc_hash}&device=desktop",
    )

    async def www_handler(url: str, headers: Dict[str, str], follow_redirects: bool):
        assert follow_redirects is False
        if "/xhr/video/AbCdEf12345" in url:
            assert url.startswith("https://www.video-platform-b.example/xhr/video/AbCdEf12345")
            assert "sess_www=ok1" in headers.get("Cookie", "")
            assert headers.get("Referer") == www_page
            return _FakeResponse(200, json_data=_sample_xhr_payload(), url=url)
        return _FakeResponse(200, text=_sample_embed_html(), set_cookies=["sess_www=ok1; Path=/"], url=url)

    monkeypatch.setattr(server.httpx, "AsyncClient", lambda **kw: _RecordingAsyncClient(www_handler, calls_www, **kw))
    monkeypatch.setattr(server, "_get_video_download_headers", lambda u, r=None: {"User-Agent": "TestAgent", "Cookie": "age=1"})

    data = await server._resolve_embed_player_xhr_streams(www_page)
    assert data is not None
    assert data["master_hls_url"] == "https://cdn.video-platform-b.example/hls/AbCdEf12345/master.m3u8"
    assert len(calls_www) == 2

    # Case 2: apex page redirects to www. page; initial apex cookies must NOT leak to www. XHR
    calls_redir: List[Dict[str, Any]] = []

    async def redir_handler(url: str, headers: Dict[str, str], follow_redirects: bool):
        assert follow_redirects is False
        if url == EMBED_PAGE_URL:
            return _FakeResponse(301, headers={"Location": www_page}, url=url)
        if url == www_page:
            assert "Cookie" not in headers
            return _FakeResponse(200, text=_sample_embed_html(), url=url)
        if "/xhr/video/AbCdEf12345" in url:
            assert url.startswith("https://www.video-platform-b.example/xhr/video/AbCdEf12345")
            assert "Cookie" not in headers
            assert headers.get("Referer") == www_page
            return _FakeResponse(200, json_data=_sample_xhr_payload(), url=url)
        raise AssertionError(f"Unexpected URL: {url}")

    monkeypatch.setattr(server.httpx, "AsyncClient", lambda **kw: _RecordingAsyncClient(redir_handler, calls_redir, **kw))
    data_redir = await server._resolve_embed_player_xhr_streams(EMBED_PAGE_URL)
    assert data_redir is not None
    assert data_redir["final_page_url"] == www_page
    assert data_redir["master_hls_url"] is not None
    assert len(calls_redir) == 3


@pytest.mark.asyncio
async def test_xhr_handles_malformed_json_shapes_non_numeric_bitrate_and_protocol_relative_urls(monkeypatch):
    """Non-dict hls field, non-numeric bitrate, and protocol-relative/invalid media URLs must not raise unhandled errors."""
    calls: List[Dict[str, Any]] = []

    weird_payload = {
        "available": True,
        "sources": {
            "hls": ["unexpected-list-shape"],
            "mp4": {
                "1080p HD": {
                    "src": "//cdn.video-platform-b.example/mp4/1080p-rel.mp4",
                    "bitrate": "2500 kbps",
                    "vcodec": "avc1.640028",
                },
                "bad_scheme": {
                    "src": "javascript:alert(1)",
                    "height": 720,
                },
                "720p": {
                    "src": "/cdn/720p-local.mp4",
                    "bitrate": "not-a-number",
                },
            },
        },
    }

    async def handler(url: str, headers: Dict[str, str], follow_redirects: bool):
        if "/xhr/video/AbCdEf12345" in url or "/api/video/AbCdEf12345" in url:
            return _FakeResponse(200, json_data=weird_payload, url=url)
        return _FakeResponse(200, text=_sample_embed_html(), url=url)

    monkeypatch.setattr(server.httpx, "AsyncClient", lambda **kw: _RecordingAsyncClient(handler, calls, **kw))
    monkeypatch.setattr(server, "_get_video_download_headers", lambda u, r=None: {"User-Agent": "TestAgent"})

    data = await server._resolve_embed_player_xhr_streams(EMBED_PAGE_URL)
    assert data is not None
    assert data["master_hls_url"] is None
    raw_urls = [q["raw_url"] for q in data["qualities"]]
    assert raw_urls == [
        "https://cdn.video-platform-b.example/mp4/1080p-rel.mp4",
        "https://video-platform-b.example/cdn/720p-local.mp4",
    ]
    assert all(q["bitrate"] == 0 for q in data["qualities"])


@pytest.mark.asyncio
async def test_origin_tuple_normalizes_default_ports_rejects_userinfo_and_expires_cookies():
    """_origin_tuple normalizes :443/:80 and rejects userinfo; Max-Age=0 / empty Set-Cookie deletes cookies."""
    assert server._origin_tuple("https://example.test:443/path") == ("https", "example.test")
    assert server._origin_tuple("http://example.test:80/path") == ("http", "example.test")
    assert server._origin_tuple("https://example.test:8443/path") == ("https", "example.test:8443")
    assert server._origin_tuple("https://user:pass@example.test/path") == ("", "")
    assert server._origin_tuple("https://example.test:badport/path") == ("", "")

    calls: List[Dict[str, Any]] = []

    async def cookie_handler(url: str, headers: Dict[str, str], follow_redirects: bool):
        if url == "https://origin-a.example/step1":
            return _FakeResponse(
                302,
                headers={"Location": "https://origin-a.example:443/step2"},
                set_cookies=["drop_me=old; Max-Age=0; Path=/", "clear_me=; Path=/", "keep_me=v2; Path=/"],
                url=url,
            )
        return _FakeResponse(200, text="ok", url=url)

    client = _RecordingAsyncClient(cookie_handler, calls)
    jar = {"drop_me": "1", "clear_me": "2", "untouched": "3"}
    resp, _ = await server._validated_http_get(
        client,
        "https://origin-a.example/step1",
        headers={"User-Agent": "TestAgent"},
        safety=get_content_safety_service(),
        authorized_origin=("https", "origin-a.example"),
        origin_cookies=jar,
    )
    assert resp.status_code == 200
    assert "drop_me" not in jar
    assert "clear_me" not in jar
    assert jar["keep_me"] == "v2"
    assert jar["untouched"] == "3"
    assert "drop_me=" not in calls[1]["headers"].get("Cookie", "")
    assert "keep_me=v2" in calls[1]["headers"].get("Cookie", "")


@pytest.mark.asyncio
async def test_qualities_does_not_duplicate_xhr_call_when_ytdlp_empty_and_xhr_mp4_only(monkeypatch):
    """When yt-dlp returns 0 formats and XHR returns MP4-only (no HLS), XHR must only be called once."""
    _install_fake_ytdlp(monkeypatch, lambda target, download=False: {"formats": []})

    xhr_calls = 0

    async def fake_xhr(target_page: str, raw_headers=None, timeout: float = 6.0):
        nonlocal xhr_calls
        xhr_calls += 1
        return {
            "embed_vid": "AbCdEf12345",
            "final_page_url": target_page,
            "master_hls_url": None,
            "qualities": [
                {
                    "height": 720,
                    "label": "720p HD",
                    "streamUrl": "/api/proxy-video-stream?url=https%3A%2F%2Fcdn.video-platform-b.example%2F720p.mp4&height=720",
                    "bitrate": 1500,
                    "format_id": "720p",
                    "ext": "mp4",
                    "has_audio": True,
                    "raw_url": "https://cdn.video-platform-b.example/720p.mp4",
                }
            ],
            "duration_seconds": 60.0,
            "thumbnail_url": None,
        }

    monkeypatch.setattr(server, "_resolve_embed_player_xhr_streams", fake_xhr)
    monkeypatch.setattr(server, "_resolve_video_portal_stream_fallback", lambda target: _async_return(None))
    monkeypatch.setattr(server, "_get_video_download_headers", lambda u, r=None: {"User-Agent": "TestAgent"})

    resp = await server.get_video_stream_qualities(url=EMBED_PAGE_URL, referer=None, _t=None)
    assert resp.status_code == 200
    payload = json.loads(resp.body)
    assert xhr_calls == 1
    assert payload["is_hls"] is False
    assert len(payload["qualities"]) == 1
    assert payload["qualities"][0]["height"] == 720


def test_embed_xhr_url_and_provider_regex_support_hls_and_query_urls():
    """get_embed_xhr_url emits device=generic, embed=0, supportedFormats=hls,mp4; regex handles query/fragment."""
    from src.core.network_profiles import get_embed_xhr_url, matches_embed_player_provider

    no_slash_query = "https://portal-media.example/video-AbCdEf12345?ref=feed#top"
    matched, vid_id, embed_url = matches_embed_player_provider(no_slash_query)
    assert matched is True
    assert vid_id == "AbCdEf12345"
    assert embed_url == "https://portal-media.example/embed/AbCdEf12345/"

    xhr_url = get_embed_xhr_url("AbCdEf12345", "b36hash", no_slash_query)
    assert xhr_url.startswith("https://portal-media.example/xhr/video/AbCdEf12345?")
    assert "device=generic" in xhr_url
    assert "embed=0" in xhr_url
    assert "supportedFormats=hls,mp4" in xhr_url


@pytest.mark.asyncio
async def test_reresolve_prefers_embed_xhr_before_ytdlp_and_falls_back(monkeypatch):
    """_re_resolve_video_stream uses embed XHR first (honoring target_height) and falls back to yt-dlp when None."""
    ytdlp_calls = 0

    def fail_if_ytdlp(target, download=False):
        nonlocal ytdlp_calls
        ytdlp_calls += 1
        return {
            "duration": 90,
            "formats": [
                {
                    "format_id": "mp4-720",
                    "url": "https://cdn.video-platform-b.example/mp4/ytdlp-720.mp4",
                    "ext": "mp4",
                    "height": 720,
                    "width": 1280,
                    "vcodec": "avc1.4d401f",
                    "acodec": "mp4a.40.2",
                }
            ],
        }

    _install_fake_ytdlp(monkeypatch, fail_if_ytdlp)
    monkeypatch.setattr(server, "_get_video_download_headers", lambda u, r=None: {"User-Agent": "TestAgent"})

    async def fake_xhr(target_page: str, raw_headers=None, timeout: float = 6.0):
        return {
            "embed_vid": "AbCdEf12345",
            "final_page_url": target_page,
            "master_hls_url": "https://cdn.video-platform-b.example/hls/master.m3u8",
            "qualities": [
                {"height": 1080, "raw_url": "https://cdn.video-platform-b.example/mp4/xhr-1080.mp4", "ext": "mp4", "format_id": "1080p"},
                {"height": 720, "raw_url": "https://cdn.video-platform-b.example/mp4/xhr-720.mp4", "ext": "mp4", "format_id": "720p"},
            ],
            "duration_seconds": 135.0,
        }

    monkeypatch.setattr(server, "_resolve_embed_player_xhr_streams", fake_xhr)
    fresh_url, info = await server._re_resolve_video_stream(EMBED_PAGE_URL, target_height=720)
    assert fresh_url == "https://cdn.video-platform-b.example/mp4/xhr-720.mp4"
    assert info["duration"] == 135.0
    assert ytdlp_calls == 0

    async def none_xhr(target_page: str, raw_headers=None, timeout: float = 6.0):
        return None

    monkeypatch.setattr(server, "_resolve_embed_player_xhr_streams", none_xhr)
    fb_url, _ = await server._re_resolve_video_stream(EMBED_PAGE_URL, target_height=720)
    assert fb_url == "https://cdn.video-platform-b.example/mp4/ytdlp-720.mp4"
    assert ytdlp_calls == 1


@pytest.mark.asyncio
async def test_stream_video_direct_proxy_call_avoids_query_typeerror_and_preserves_referer(monkeypatch):
    """Direct call to stream_video / proxy_video_stream without download/filename/height must not crash on Query defaults."""
    monkeypatch.setattr(
        server,
        "_assert_video_safe_or_block",
        lambda vid: {
            "id": vid,
            "storage_location": "stream_url",
            "stream_url": "/api/proxy-video-stream?url=https%3A%2F%2Fcdn.example.test%2F720p.mp4&referer=https%3A%2F%2Fportal.example.test%2Fvideo-123&height=720",
            "source_url": None,
            "full_path": None,
            "cloud_url": None,
        },
    )

    captured = {}

    class _StreamFakeResp:
        def __init__(self, url: str):
            self.status_code = 206
            self.url = url
            self.history = []
            self.headers = {
                "content-type": "video/mp4",
                "content-length": "4",
                "content-range": "bytes 0-3/100",
            }

        async def aiter_bytes(self, chunk_size=65536):
            yield b"ftyp"

        async def aclose(self):
            pass

    class _StreamFakeClient:
        def __init__(self, **kw):
            pass

        def build_request(self, method, url, headers):
            captured["url"] = url
            captured["headers"] = dict(headers)
            return {"method": method, "url": url, "headers": headers}

        async def send(self, req, stream=True):
            return _StreamFakeResp(req["url"])

        async def aclose(self):
            pass

    monkeypatch.setattr(server.httpx, "AsyncClient", lambda **kw: _StreamFakeClient(**kw))
    req = Request({"type": "http", "method": "GET", "headers": [(b"range", b"bytes=0-3")]})
    resp = await server.stream_video("vid_test_1", req)
    assert resp.status_code == 206
    body = b"".join([chunk async for chunk in resp.body_iterator])
    assert body == b"ftyp"
    assert captured["url"] == "https://cdn.example.test/720p.mp4"
    assert captured["headers"].get("Referer") == "https://portal.example.test/video-123"


@pytest.mark.asyncio
async def test_proxy_caches_renewed_urls_and_evicts_stale_cached_url(monkeypatch):
    """Second Range seek reuses _renewed_stream_cache without re-resolving; if cached URL fails, it evicts and re-resolves."""
    server._renewed_stream_cache.clear()
    old_cdn = "https://cdn.video-platform-b.example/expired/720p.mp4"
    fresh_1 = "https://cdn.video-platform-b.example/fresh1/720p.mp4"
    fresh_2 = "https://cdn.video-platform-b.example/fresh2/720p.mp4"
    resolve_calls = 0
    fresh_1_broken = {"flag": False}
    upstream_hits: List[str] = []

    async def fake_reresolve(target_page: str, target_height: Optional[int] = None):
        nonlocal resolve_calls
        resolve_calls += 1
        return (fresh_1 if resolve_calls == 1 else fresh_2), {"formats": []}

    class _CacheResp:
        def __init__(self, status: int, url: str, body: bytes = b"ok"):
            self.status_code = status
            self.url = url
            self.history = []
            self._body = body
            self.headers = {"content-type": "video/mp4", "content-length": str(len(body))}

        async def aiter_bytes(self, chunk_size=65536):
            yield self._body

        async def aclose(self):
            pass

    class _CacheClient:
        def __init__(self, **kw):
            pass

        def build_request(self, method, url, headers):
            return {"method": method, "url": url, "headers": headers}

        async def send(self, req, stream=True):
            u = req["url"]
            upstream_hits.append(u)
            if u == old_cdn:
                return _CacheResp(403, u, b"")
            if u == fresh_1 and fresh_1_broken["flag"]:
                return _CacheResp(403, u, b"")
            return _CacheResp(206, u, b"data")

        async def aclose(self):
            pass

    monkeypatch.setattr(server.httpx, "AsyncClient", lambda **kw: _CacheClient(**kw))
    monkeypatch.setattr(server, "_re_resolve_video_stream", fake_reresolve)
    monkeypatch.setattr(server, "_extract_video_info_from_url_or_albums", lambda u, r=None: (EMBED_PAGE_URL, 720, None, None))
    monkeypatch.setattr(server, "_get_video_download_headers", lambda u, r=None: {"User-Agent": "TestAgent"})
    monkeypatch.setattr(server.video_service, "_load_metadata", lambda: {})

    try:
        req1 = Request({"type": "http", "method": "GET", "headers": [(b"range", b"bytes=0-3")]})
        r1 = await server.proxy_video_stream(req1, url=old_cdn, referer=EMBED_PAGE_URL, download=False, filename=None, height=720)
        assert b"".join([c async for c in r1.body_iterator]) == b"data"
        assert resolve_calls == 1

        # Second request (seek) skips old_cdn and hits fresh_1 directly via cache
        upstream_hits.clear()
        req2 = Request({"type": "http", "method": "GET", "headers": [(b"range", b"bytes=100-103")]})
        r2 = await server.proxy_video_stream(req2, url=old_cdn, referer=EMBED_PAGE_URL, download=False, filename=None, height=720)
        assert b"".join([c async for c in r2.body_iterator]) == b"data"
        assert resolve_calls == 1
        assert upstream_hits == [fresh_1]

        # If fresh_1 later expires, proxy evicts cache and resolves fresh_2
        fresh_1_broken["flag"] = True
        req3 = Request({"type": "http", "method": "GET", "headers": [(b"range", b"bytes=200-203")]})
        r3 = await server.proxy_video_stream(req3, url=old_cdn, referer=EMBED_PAGE_URL, download=False, filename=None, height=720)
        assert b"".join([c async for c in r3.body_iterator]) == b"data"
        assert resolve_calls == 2
        assert upstream_hits[-1] == fresh_2
    finally:
        server._renewed_stream_cache.clear()


@pytest.mark.asyncio
async def test_proxy_renews_expired_hls_via_embed_xhr_without_mp4_substitution_and_rejects_na_mp4(monkeypatch):
    """Expired HLS renews via embed XHR master_hls_url (never progressive MP4); /na.mp4 triggers re-resolution."""
    expired_hls = "https://cdn.video-platform-b.example/hls/old/master.m3u8"
    fresh_hls = "https://cdn.video-platform-b.example/hls/new/master.m3u8"
    mp4_reresolve_called = False

    async def fail_if_mp4_reresolve(*args, **kwargs):
        nonlocal mp4_reresolve_called
        mp4_reresolve_called = True
        return "https://cdn.video-platform-b.example/mp4/720p.mp4", {}

    async def fake_xhr(target_page: str, raw_headers=None, timeout: float = 6.0):
        return {"master_hls_url": fresh_hls, "qualities": []}

    class _HlsProxyResp:
        def __init__(self, status: int, url: str, body: bytes, ct: str):
            self.status_code = status
            self.url = url
            self.history = []
            self._body = body
            self.headers = {"content-type": ct}

        async def aread(self):
            return self._body

        async def aiter_bytes(self, chunk_size=65536):
            yield self._body

        async def aclose(self):
            pass

    class _HlsProxyClient:
        def __init__(self, **kw):
            pass

        def build_request(self, method, url, headers):
            return {"method": method, "url": url, "headers": headers}

        async def send(self, req, stream=True):
            if req["url"] == expired_hls:
                return _HlsProxyResp(403, expired_hls, b"", "text/plain")
            if req["url"] == fresh_hls:
                return _HlsProxyResp(200, fresh_hls, b"#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\n720.m3u8\n", "application/vnd.apple.mpegurl")
            if req["url"] == "https://cdn.video-platform-b.example/old/720p.mp4":
                return _HlsProxyResp(200, "https://static.video-platform-b.example/na.mp4", b"placeholder", "video/mp4")
            return _HlsProxyResp(206, req["url"], b"real-mp4", "video/mp4")

        async def aclose(self):
            pass

    monkeypatch.setattr(server.httpx, "AsyncClient", lambda **kw: _HlsProxyClient(**kw))
    monkeypatch.setattr(server, "_re_resolve_video_stream", fail_if_mp4_reresolve)
    monkeypatch.setattr(server, "_resolve_embed_player_xhr_streams", fake_xhr)
    monkeypatch.setattr(server, "_extract_video_info_from_url_or_albums", lambda u, r=None: (EMBED_PAGE_URL, 720, None, None))
    monkeypatch.setattr(server, "_get_video_download_headers", lambda u, r=None: {"User-Agent": "TestAgent"})

    req = Request({"type": "http", "method": "GET", "headers": []})
    resp = await server.proxy_video_stream(req, url=expired_hls, referer=EMBED_PAGE_URL, download=False, filename=None, height=None)
    assert resp.status_code == 200
    assert mp4_reresolve_called is False
    assert "720.m3u8" in resp.body.decode("utf-8")

    # Now test /na.mp4 placeholder path triggers progressive re-resolution even on 200
    server._renewed_stream_cache.clear()
    na_resolved = []

    async def ok_mp4_reresolve(target_page: str, target_height: Optional[int] = None):
        na_resolved.append(target_page)
        return "https://cdn.video-platform-b.example/fresh/720p.mp4", {"formats": []}

    monkeypatch.setattr(server, "_re_resolve_video_stream", ok_mp4_reresolve)
    resp_na = await server.proxy_video_stream(
        req,
        url="https://cdn.video-platform-b.example/old/720p.mp4",
        referer=EMBED_PAGE_URL,
        download=False,
        filename=None,
        height=720,
    )
    assert na_resolved == [EMBED_PAGE_URL]
    assert b"".join([c async for c in resp_na.body_iterator]) == b"real-mp4"
    server._renewed_stream_cache.clear()


async def _async_return(value):
    return value
