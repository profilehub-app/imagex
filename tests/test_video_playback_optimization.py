"""Verification suite and benchmarks for backend video streaming & startup latency optimizations.

Run with:
    python3 -m unittest -v tests/test_video_playback_optimization.py
"""
from __future__ import annotations

import asyncio
import http.cookiejar
import importlib.util
import json
import os
import sys
import tempfile
import threading
import time
import types
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

import httpx
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


def _install_optional_stubs() -> None:
    """Stub optional scraping/browser packages only when absent in minimal test environments."""

    def _stub(mod_path: str, attrs: dict | None = None) -> None:
        root_pkg = mod_path.split(".")[0]
        if root_pkg not in sys.modules and importlib.util.find_spec(root_pkg) is not None:
            return
        parts = mod_path.split(".")
        for i in range(1, len(parts) + 1):
            sub = ".".join(parts[:i])
            if sub not in sys.modules:
                sys.modules[sub] = types.ModuleType(sub)
                if i > 1:
                    setattr(sys.modules[".".join(parts[: i - 1])], parts[i - 1], sys.modules[sub])
        for k, v in (attrs or {}).items():
            setattr(sys.modules[mod_path], k, v)

    class _StubLexbor:
        def __init__(self, html: str = ""):
            self.html = html

        def css(self, _sel: str):
            return []

        def css_first(self, _sel: str):
            return None

    _stub("selectolax.lexbor", {"LexborHTMLParser": _StubLexbor})
    _stub(
        "playwright.async_api",
        {"async_playwright": None, "Page": object, "Browser": object, "BrowserContext": object, "Error": Exception, "TimeoutError": TimeoutError},
    )
    _stub("playwright.sync_api", {"sync_playwright": None})
    import httpcore
    for _hc_attr in ("AsyncNetworkStream", "AsyncNetworkBackend"):
        if not hasattr(httpcore, _hc_attr):
            setattr(httpcore, _hc_attr, object)


_install_optional_stubs()

from src.core.network_profiles import (
    codec_compatibility_rank,
    normalize_video_codec,
    rewrite_hls_playlist,
    select_best_master_hls_url,
)
from src.server import server
from src.server.connector_registry import load_connector_bundle
from src.server.content_safety_service import SafeModeBlockedError
from src.server.watch_html_cache import (
    clear_watch_html_cache,
    get_cached_watch_html,
    put_cached_watch_html,
)


class _PermissiveSafety:
    def __init__(self, *, enabled: bool = False, revision: int = 0, block_urls: set[str] | None = None):
        self.enabled = enabled
        self.revision = revision
        self.block_urls = set(block_urls or ())

    def is_enabled(self) -> bool:
        return self.enabled

    def get_revision(self) -> int:
        return self.revision

    def is_url_rescued_by_safe_override(self, url: str) -> bool:
        return False

    def assert_url_allowed(self, url: str, *args, **kwargs) -> None:
        if self.enabled and url in self.block_urls:
            raise SafeModeBlockedError("blocked_by_test_safety")

    def assert_ytdlp_info_allowed(self, info: dict, *args, **kwargs) -> None:
        pass


class _DummyYDL:
    def __init__(self, fake_info: dict, counter: list[str], delay_s: float = 0.0):
        self._fake_info = fake_info
        self._counter = counter
        self._delay_s = delay_s
        self.cookiejar = http.cookiejar.CookieJar()

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def extract_info(self, url, download=False):
        self._counter.append(url)
        if self._delay_s > 0:
            time.sleep(self._delay_s)
        return self._fake_info


def _write_synthetic_portal_config(tmp_dir: Path) -> Path:
    cfg = {
        "catalogs": [],
        "forums": [],
        "imageHosts": [],
        "videoPortals": [
            {
                "id": "synthetic_portal",
                "displayName": "Synthetic Portal",
                "enabled": True,
                "domains": ["portal.example", "www.portal.example"],
                "canonicalOrigin": "https://portal.example",
                "routing": {
                    "videoPathPrefixes": ["/video."],
                    "videoIdRegex": r"/video\.([a-z0-9]+)/",
                },
                "streamFallback": {
                    "hlsRegex": r"portalPlayer\.setHLS\('([^']+)'\)",
                    "hdMp4Regex": r"portalPlayer\.setHD\('([^']+)'\)",
                    "sdMp4Regex": r"portalPlayer\.setSD\('([^']+)'\)",
                    "thumbRegex": r"portalPlayer\.setPoster\('([^']+)'\)",
                    "titleRegex": r"portalPlayer\.setTitle\('([^']+)'\)",
                },
            }
        ],
    }
    cfg_path = tmp_dir / "connectors.json"
    cfg_path.write_text(json.dumps(cfg), encoding="utf-8")
    return cfg_path


class TestCodecAndHlsOptimization(unittest.TestCase):
    def setUp(self):
        server._qualities_cache.clear()
        clear_watch_html_cache()

    def test_codec_normalization_and_ranking(self):
        self.assertEqual(normalize_video_codec({"vcodec": "avc1.640028"}), "h264")
        self.assertEqual(codec_compatibility_rank({"vcodec": "avc1.640028"}), 3)

        self.assertEqual(normalize_video_codec({"vcodec": "hev1.1.6.L120.90"}), "hevc")
        self.assertEqual(normalize_video_codec({"vcodec": "hvc1.1.6.L120.90"}), "hevc")
        self.assertEqual(codec_compatibility_rank({"vcodec": "hvc1.1.6.L120.90"}), 1)

        self.assertEqual(normalize_video_codec({"vcodec": "vp09.00.41.08"}), "vp9")
        self.assertEqual(codec_compatibility_rank({"vcodec": "vp09.00.41.08"}), 1)

        self.assertEqual(normalize_video_codec({"vcodec": "av01.0.08M.08"}), "av1")
        self.assertEqual(codec_compatibility_rank({"vcodec": "av01.0.08M.08"}), 0)

        # Fallback to format_id / URL hints when vcodec is absent
        self.assertEqual(
            normalize_video_codec({"format_id": "hls-h265-1080p", "manifest_url": "https://cdn.example/h265/master.m3u8"}),
            "hevc",
        )
        self.assertEqual(
            normalize_video_codec({"format_id": "hls-h264-1080p", "manifest_url": "https://cdn.example/h264/master.m3u8"}),
            "h264",
        )
        self.assertIsNone(normalize_video_codec({"format_id": "mp4-720", "url": "https://cdn.example/720.mp4"}))
        self.assertEqual(codec_compatibility_rank({"format_id": "mp4-720", "url": "https://cdn.example/720.mp4"}), 2)

    def test_master_hls_selection_prefers_h264_over_hevc_and_av1(self):
        info = {
            "manifest_url": "https://cdn.example/stream/h265/master.m3u8",
            "formats": [
                {
                    "format_id": "hls-av1-2160p",
                    "vcodec": "av01.0.12M.08",
                    "acodec": "mp4a.40.2",
                    "height": 2160,
                    "manifest_url": "https://cdn.example/stream/av1/master.m3u8",
                },
                {
                    "format_id": "hls-h265-2160p",
                    "vcodec": "hvc1.1.6.L150.90",
                    "acodec": "mp4a.40.2",
                    "height": 2160,
                    "manifest_url": "https://cdn.example/stream/h265/master.m3u8",
                },
                {
                    "format_id": "hls-h264-1080p",
                    "vcodec": "avc1.640028",
                    "acodec": "mp4a.40.2",
                    "height": 1080,
                    "manifest_url": "https://cdn.example/stream/h264/master.m3u8",
                },
            ],
        }
        picked = select_best_master_hls_url(info, info["formats"])
        self.assertEqual(picked, "https://cdn.example/stream/h264/master.m3u8")

    def test_qualities_exposes_vcodec_and_prefers_h264_default_height(self):
        import yt_dlp

        fake_info = {
            "manifest_url": "https://cdn.example/hls/hevc_master.m3u8",
            "formats": [
                {
                    "format_id": "hls-hevc-2160p",
                    "height": 2160,
                    "ext": "mp4",
                    "vcodec": "hvc1.1.6.L150.90",
                    "acodec": "mp4a.40.2",
                    "tbr": 9000,
                    "url": "https://cdn.example/hls/hevc_2160.m3u8",
                    "manifest_url": "https://cdn.example/hls/hevc_master.m3u8",
                },
                {
                    "format_id": "mp4-av1-1440p",
                    "height": 1440,
                    "ext": "mp4",
                    "vcodec": "av01.0.08M.08",
                    "acodec": "mp4a.40.2",
                    "tbr": 5000,
                    "url": "https://cdn.example/mp4/av1_1440.mp4",
                },
                {
                    "format_id": "hls-h264-1080p",
                    "height": 1080,
                    "ext": "mp4",
                    "vcodec": "avc1.640028",
                    "acodec": "mp4a.40.2",
                    "tbr": 4200,
                    "url": "https://cdn.example/hls/h264_1080.m3u8",
                    "manifest_url": "https://cdn.example/hls/h264_master.m3u8",
                },
                {
                    "format_id": "mp4-h264-720p",
                    "height": 720,
                    "ext": "mp4",
                    "vcodec": "avc1.4d401f",
                    "acodec": "mp4a.40.2",
                    "tbr": 2100,
                    "url": "https://cdn.example/mp4/h264_720.mp4",
                },
            ],
        }
        calls: list[str] = []
        with (
            mock.patch.object(yt_dlp, "YoutubeDL", lambda *a, **kw: _DummyYDL(fake_info, calls)),
            mock.patch.object(server, "get_content_safety_service", lambda: _PermissiveSafety()),
        ):
            client = TestClient(server.app)
            resp = client.get("/api/video-stream-qualities", params={"url": "https://tube.example/watch/mixed-codecs"})
            self.assertEqual(resp.status_code, 200)
            data = resp.json()

        self.assertTrue(data["is_hls"])
        self.assertIn("h264_master.m3u8", data["master_hls_url"])
        # All resolutions remain selectable, sorted descending
        self.assertEqual([q["height"] for q in data["qualities"]], [2160, 1440, 1080, 720])
        # Additive vcodec and codec_rank fields are populated
        by_h = {q["height"]: q for q in data["qualities"]}
        self.assertEqual(by_h[2160]["vcodec"], "hevc")
        self.assertEqual(by_h[2160]["codec_rank"], 1)
        self.assertEqual(by_h[1440]["vcodec"], "av1")
        self.assertEqual(by_h[1440]["codec_rank"], 0)
        self.assertEqual(by_h[1080]["vcodec"], "h264")
        self.assertEqual(by_h[1080]["codec_rank"], 3)
        # Default current_height picks highest H.264 (1080p) rather than HEVC/AV1
        self.assertEqual(data["current_height"], 1080)

    def test_hls_master_rewrite_strips_incompat_when_avc1_present_and_rewrites_uris(self):
        master_m3u8 = "\n".join([
            "#EXTM3U",
            "#EXT-X-VERSION:7",
            '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",URI="audio/eng.m3u8"',
            '#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=3840x2160,CODECS="av01.0.12M.08,mp4a.40.2",AUDIO="aud"',
            "variants/2160_av1.m3u8",
            '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=2560x1440,CODECS="hev1.1.6.L150.90,mp4a.40.2",AUDIO="aud"',
            "variants/1440_hevc.m3u8",
            '#EXT-X-STREAM-INF:BANDWIDTH=3500000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud"',
            "variants/1080_h264.m3u8",
            '#EXT-X-STREAM-INF:BANDWIDTH=1800000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="aud"',
            "variants/720_h264.m3u8",
        ])
        rewritten = rewrite_hls_playlist(
            master_m3u8,
            "https://cdn.example/hls/clip1/master.m3u8",
            referer="https://tube.example/watch/clip1",
        )
        self.assertNotIn("2160_av1.m3u8", rewritten)
        self.assertNotIn("1440_hevc.m3u8", rewritten)
        self.assertIn("1080_h264.m3u8", rewritten)
        self.assertIn("720_h264.m3u8", rewritten)
        # #EXT-X-MEDIA URI rewritten cleanly to proxy URL
        self.assertIn("/api/proxy-video-stream?url=https%3A%2F%2Fcdn.example%2Fhls%2Fclip1%2Faudio%2Feng.m3u8", rewritten)
        self.assertIn("referer=https%3A%2F%2Ftube.example%2Fwatch%2Fclip1", rewritten)

    def test_hls_master_rewrite_keeps_all_variants_when_no_avc1_exists(self):
        hevc_only_master = "\n".join([
            "#EXTM3U",
            '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=2560x1440,CODECS="hvc1.1.6.L150.90,mp4a.40.2"',
            "1440_hevc.m3u8",
            '#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080,CODECS="av01.0.08M.08,mp4a.40.2"',
            "1080_av1.m3u8",
        ])
        rewritten = rewrite_hls_playlist(
            hevc_only_master,
            "https://cdn.example/hls/hevc_only/master.m3u8",
        )
        # Edge case: never strip everything when no avc1 variant exists
        self.assertIn("1440_hevc.m3u8", rewritten)
        self.assertIn("1080_av1.m3u8", rewritten)

    def test_hls_media_playlist_rewrites_ext_x_map_and_relative_m4s_segments(self):
        media_m3u8 = "\n".join([
            "#EXTM3U",
            "#EXT-X-VERSION:7",
            "#EXT-X-TARGETDURATION:4",
            '#EXT-X-MAP:URI="init/init.mp4",BYTERANGE="720@0"',
            '#EXT-X-KEY:METHOD=AES-128,URI="../keys/k1.bin"',
            "#EXTINF:4.000,",
            "../segments/seg001.m4s",
            "#EXT-X-ENDLIST",
        ])
        rewritten = rewrite_hls_playlist(
            media_m3u8,
            "https://cdn.example/hls/clip1/720p/index.m3u8",
            referer="https://tube.example/watch/clip1",
        )
        self.assertIn(
            '#EXT-X-MAP:URI="/api/proxy-video-stream?url=https%3A%2F%2Fcdn.example%2Fhls%2Fclip1%2F720p%2Finit%2Finit.mp4&referer=https%3A%2F%2Ftube.example%2Fwatch%2Fclip1",BYTERANGE="720@0"',
            rewritten,
        )
        self.assertIn("cdn.example%2Fhls%2Fclip1%2Fkeys%2Fk1.bin", rewritten)
        self.assertIn("cdn.example%2Fhls%2Fclip1%2Fsegments%2Fseg001.m4s", rewritten)

    def test_proxy_video_stream_fixes_m4s_and_ts_content_types(self):
        async def fake_send(self_client, req, **kwargs):
            u = str(req.url)
            if u.endswith(".m4s"):
                return httpx.Response(200, headers={"content-type": "application/octet-stream", "content-length": "8"}, content=b"\x00\x00\x00\x08moof")
            if u.endswith(".ts"):
                return httpx.Response(200, headers={"content-type": "application/octet-stream", "content-length": "4"}, content=b"\x47\x40\x00\x10")
            return httpx.Response(200, headers={"content-type": "video/mp4", "content-length": "4"}, content=b"mp4!")

        with (
            mock.patch.object(httpx.AsyncClient, "send", fake_send),
            mock.patch.object(server, "get_content_safety_service", lambda: _PermissiveSafety()),
        ):
            tc = TestClient(server.app)
            r_m4s = tc.get("/api/proxy-video-stream", params={"url": "https://cdn.example/hls/seg001.m4s"})
            r_ts = tc.get("/api/proxy-video-stream", params={"url": "https://cdn.example/hls/seg001.ts"})
            self.assertEqual(r_m4s.status_code, 200)
            self.assertEqual(r_m4s.headers["content-type"], "video/mp4")
            self.assertEqual(r_ts.status_code, 200)
            self.assertEqual(r_ts.headers["content-type"], "video/mp2t")


class TestPooledClientAndFastPathOptimization(unittest.TestCase):
    def setUp(self):
        server._qualities_cache.clear()
        clear_watch_html_cache()

    def test_proxy_video_stream_reuses_shared_client_and_never_closes_it(self):
        seen_client_ids: list[int] = []
        client_close_calls = 0
        resp_close_calls = 0

        class _TrackedUpstream:
            def __init__(self, status_code: int, body: bytes, headers: dict[str, str], url: str):
                self.status_code = status_code
                self._body = body
                self.headers = headers
                self.url = url

            async def aiter_bytes(self, chunk_size: int = 65536):
                yield self._body

            async def aread(self):
                return self._body

            async def aclose(self):
                nonlocal resp_close_calls
                resp_close_calls += 1

        class _TrackedPooledClient:
            def __init__(self):
                self.is_closed = False

            def build_request(self, method: str, url: str, headers: dict):
                return {"method": method, "url": url, "headers": headers}

            async def send(self, req: dict, stream: bool = True):
                seen_client_ids.append(id(self))
                if req["url"].endswith(".m3u8"):
                    return _TrackedUpstream(
                        200,
                        b"#EXTM3U\nseg1.m4s\n",
                        {"content-type": "application/vnd.apple.mpegurl", "content-length": "17"},
                        req["url"],
                    )
                if req["headers"].get("Range") == "bytes=0-3":
                    return _TrackedUpstream(
                        206,
                        b"abcd",
                        {"content-type": "video/mp4", "content-length": "4", "content-range": "bytes 0-3/10", "accept-ranges": "bytes"},
                        req["url"],
                    )
                return _TrackedUpstream(
                    206,
                    b"efgh",
                    {"content-type": "video/mp4", "content-length": "4", "content-range": "bytes 4-7/10", "accept-ranges": "bytes"},
                    req["url"],
                )

            async def aclose(self):
                nonlocal client_close_calls
                client_close_calls += 1
                self.is_closed = True

        pooled = _TrackedPooledClient()
        with (
            mock.patch.object(server, "get_video_proxy_client", lambda: pooled),
            mock.patch.object(server, "get_content_safety_service", lambda: _PermissiveSafety()),
        ):
            tc = TestClient(server.app)
            r1 = tc.get("/api/proxy-video-stream", params={"url": "https://cdn.example/clip.mp4"}, headers={"Range": "bytes=0-3"})
            r2 = tc.get("/api/proxy-video-stream", params={"url": "https://cdn.example/clip.mp4"}, headers={"Range": "bytes=4-7"})
            r3 = tc.get("/api/proxy-video-stream", params={"url": "https://cdn.example/master.m3u8"})
            r4 = tc.head("/api/proxy-video-stream", params={"url": "https://cdn.example/clip.mp4"})

            self.assertEqual(r1.status_code, 206)
            self.assertEqual(r2.status_code, 206)
            self.assertEqual(r3.status_code, 200)
            self.assertEqual(r4.status_code, 200)

        # All 4 requests reused the exact same pooled client instance
        self.assertEqual(len(seen_client_ids), 4)
        self.assertEqual(set(seen_client_ids), {id(pooled)})
        # Shared client was NEVER closed, while every upstream_resp WAS closed
        self.assertEqual(client_close_calls, 0)
        self.assertFalse(pooled.is_closed)
        self.assertEqual(resp_close_calls, 4)

    def test_fast_path_portal_extractor_runs_before_ytdlp(self):
        import yt_dlp

        with tempfile.TemporaryDirectory() as td:
            cfg_path = _write_synthetic_portal_config(Path(td))
            with mock.patch.dict(os.environ, {"IMAGEX_CONNECTORS_FILE": str(cfg_path)}):
                load_connector_bundle(force_reload=True)
                watch_html = """
                <html><body><script>
                  portalPlayer.setTitle('Fast Portal Clip');
                  portalPlayer.setPoster('https://cdn.portal.example/p.jpg');
                  portalPlayer.setHLS('https://cdn.portal.example/hls/fast1/master.m3u8');
                  portalPlayer.setHD('https://cdn.portal.example/mp4/fast1_hd.mp4');
                  portalPlayer.setSD('https://cdn.portal.example/mp4/fast1_sd.mp4');
                </script></body></html>
                """
                http_calls: list[str] = []
                ytdlp_calls: list[str] = []

                def handler(request: httpx.Request) -> httpx.Response:
                    http_calls.append(str(request.url))
                    return httpx.Response(200, text=watch_html, headers={"content-type": "text/html"})

                mock_client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
                try:
                    with (
                        mock.patch.object(server, "get_portal_fast_http_client", lambda: mock_client),
                        mock.patch.object(yt_dlp, "YoutubeDL", lambda *a, **kw: _DummyYDL({"formats": []}, ytdlp_calls)),
                        mock.patch.object(server, "get_content_safety_service", lambda: _PermissiveSafety()),
                    ):
                        tc = TestClient(server.app)
                        resp = tc.get(
                            "/api/video-stream-qualities",
                            params={"url": "https://portal.example/video.fast1/demo"},
                        )
                        self.assertEqual(resp.status_code, 200)
                        body = resp.json()
                        self.assertTrue(body["is_hls"])
                        self.assertIn("master.m3u8", body["master_hls_url"])
                        self.assertEqual([q["height"] for q in body["qualities"]], [720, 360])
                        # yt-dlp MUST NOT be called when fast-path succeeds
                        self.assertEqual(ytdlp_calls, [])
                        self.assertEqual(len(http_calls), 1)
                finally:
                    asyncio.run(mock_client.aclose())
        load_connector_bundle(force_reload=True)

    def test_fast_path_window_initials_runs_before_ytdlp_and_falls_back_on_miss(self):
        import yt_dlp

        initials_payload = {
            "xplayerSettings": {
                "sources": {
                    "hls": {
                        "h265": {"url": "https://cdn.xh.example/hls/h265/master.m3u8"},
                        "h264": {"url": "https://cdn.xh.example/hls/h264/master.m3u8"},
                    },
                    "standard": {
                        "h264": [
                            {"label": "1080p", "url": "https://cdn.xh.example/mp4/1080_h264.mp4"},
                            {"label": "720p", "url": "https://cdn.xh.example/mp4/720_h264.mp4"},
                        ]
                    },
                }
            }
        }
        initials_html = f"<html><script>window.initials={json.dumps(initials_payload)};</script></html>"
        plain_html = "<html><body>No player JSON here</body></html>"

        ytdlp_calls: list[str] = []

        def handler(request: httpx.Request) -> httpx.Response:
            if "fast-hit" in str(request.url):
                return httpx.Response(200, text=initials_html, headers={"content-type": "text/html"})
            return httpx.Response(200, text=plain_html, headers={"content-type": "text/html"})

        fallback_info = {
            "formats": [
                {
                    "format_id": "mp4-720",
                    "height": 720,
                    "ext": "mp4",
                    "vcodec": "avc1.4d401f",
                    "acodec": "mp4a.40.2",
                    "tbr": 2000,
                    "url": "https://cdn.fallback.example/720.mp4",
                }
            ]
        }

        mock_client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        try:
            with (
                mock.patch.object(server, "get_portal_fast_http_client", lambda: mock_client),
                mock.patch.object(yt_dlp, "YoutubeDL", lambda *a, **kw: _DummyYDL(fallback_info, ytdlp_calls)),
                mock.patch.object(server, "get_content_safety_service", lambda: _PermissiveSafety()),
            ):
                tc = TestClient(server.app)

                # 1) Fast-path HIT: yt-dlp is NOT called, H.264 HLS + qualities returned
                r_hit = tc.get("/api/video-stream-qualities", params={"url": "https://xh.example/videos/fast-hit-123"})
                self.assertEqual(r_hit.status_code, 200)
                d_hit = r_hit.json()
                self.assertTrue(d_hit["is_hls"])
                self.assertIn("h264/master.m3u8", d_hit["master_hls_url"])
                self.assertEqual([q["height"] for q in d_hit["qualities"]], [1080, 720])
                self.assertEqual(d_hit["qualities"][0]["vcodec"], "h264")
                self.assertEqual(d_hit["qualities"][0]["codec_rank"], 3)
                self.assertEqual(ytdlp_calls, [])

                # 2) Fast-path MISS: automatically falls back to yt-dlp
                r_miss = tc.get("/api/video-stream-qualities", params={"url": "https://xh.example/videos/no-initials-456"})
                self.assertEqual(r_miss.status_code, 200)
                d_miss = r_miss.json()
                self.assertEqual(len(ytdlp_calls), 1)
                self.assertEqual([q["height"] for q in d_miss["qualities"]], [720])
        finally:
            asyncio.run(mock_client.aclose())

    def test_embed_xhr_skipped_when_clean_h264_mp4_already_available(self):
        import yt_dlp

        h264_info = {
            "formats": [
                {
                    "format_id": "mp4-720-h264",
                    "height": 720,
                    "ext": "mp4",
                    "vcodec": "avc1.4d401f",
                    "acodec": "mp4a.40.2",
                    "tbr": 1800,
                    "url": "https://cdn.example/720_h264.mp4",
                }
            ]
        }
        av1_only_info = {
            "formats": [
                {
                    "format_id": "mp4-720-av1",
                    "height": 720,
                    "ext": "mp4",
                    "vcodec": "av01.0.08M.08",
                    "acodec": "mp4a.40.2",
                    "tbr": 1500,
                    "url": "https://cdn.example/720_av1.mp4",
                }
            ]
        }

        xhr_calls: list[str] = []

        async def fake_xhr(target_page: str, raw_headers=None, timeout: float = 4.0):
            xhr_calls.append(target_page)
            return None

        with (
            mock.patch.object(server, "_resolve_embed_player_xhr_streams", fake_xhr),
            mock.patch.object(server, "get_content_safety_service", lambda: _PermissiveSafety()),
        ):
            tc = TestClient(server.app)

            # Clean H.264 MP4 available -> XHR MUST be skipped
            with mock.patch.object(yt_dlp, "YoutubeDL", lambda *a, **kw: _DummyYDL(h264_info, [])):
                r1 = tc.get("/api/video-stream-qualities", params={"url": "https://embed.example/watch/clean-h264"})
                self.assertEqual(r1.status_code, 200)
                self.assertEqual(xhr_calls, [])

            # Only AV1 available -> XHR SHOULD be attempted
            with mock.patch.object(yt_dlp, "YoutubeDL", lambda *a, **kw: _DummyYDL(av1_only_info, [])):
                r2 = tc.get("/api/video-stream-qualities", params={"url": "https://embed.example/watch/av1-only"})
                self.assertEqual(r2.status_code, 200)
                self.assertEqual(xhr_calls, ["https://embed.example/watch/av1-only"])

    def test_watch_html_cache_reuse_and_safety_enforcement(self):
        safety = _PermissiveSafety(enabled=False, revision=1, block_urls={"https://xh.example/videos/blocked-1"})
        with mock.patch("src.server.watch_html_cache.get_content_safety_service", lambda: safety):
            put_cached_watch_html("https://xh.example/videos/cached-1", "https://xh.example/videos/cached-1", "<html>ok</html>")
            hit = get_cached_watch_html("https://xh.example/videos/cached-1")
            self.assertEqual(hit, ("https://xh.example/videos/cached-1", "<html>ok</html>"))

            # Enabling Safe Mode changes cache namespace immediately (no stale leakage)
            safety.enabled = True
            self.assertIsNone(get_cached_watch_html("https://xh.example/videos/cached-1"))

            # Blocked URL raises SafeModeBlockedError on lookup
            with self.assertRaises(SafeModeBlockedError):
                get_cached_watch_html("https://xh.example/videos/blocked-1")


class TestPerformanceBenchmarks(unittest.TestCase):
    def test_benchmark_pooled_client_vs_cold_client_and_fast_vs_slow_path(self):
        """Real local loopback timing measurement comparing pooled vs cold client and fast-path vs slow-path."""
        payload = b"0123456789abcdef" * 4096  # 64 KB synthetic payload

        class _BenchHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"
            disable_nagle_algorithm = True

            def log_message(self, *args):
                pass

            def do_GET(self):
                if self.path.startswith("/videos/bench"):
                    initials = {
                        "xplayerSettings": {
                            "sources": {
                                "hls": {"h264": {"url": f"http://127.0.0.1:{self.server.server_port}/hls/master.m3u8"}},
                                "standard": {
                                    "h264": [{"label": "720p", "url": f"http://127.0.0.1:{self.server.server_port}/clip.mp4"}]
                                },
                            }
                        }
                    }
                    body = f"<html><script>window.initials={json.dumps(initials)};</script></html>".encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "text/html")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return

                chunk = payload[:4096]
                self.send_response(206)
                self.send_header("Content-Type", "video/mp4")
                self.send_header("Content-Range", f"bytes 0-4095/{len(payload)}")
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("Content-Length", str(len(chunk)))
                self.end_headers()
                self.wfile.write(chunk)

        httpd = ThreadingHTTPServer(("127.0.0.1", 0), _BenchHandler)
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        base_url = f"http://127.0.0.1:{httpd.server_port}"

        async def _run_client_bench():
            n_reqs = 15
            # Cold per-request client
            t0 = time.perf_counter()
            for _ in range(n_reqs):
                async with httpx.AsyncClient(verify=False, follow_redirects=True) as c:
                    r = await c.get(f"{base_url}/clip.mp4", headers={"Range": "bytes=0-4095"})
                    assert r.status_code == 206
            cold_ms = (time.perf_counter() - t0) * 1000.0

            # Shared pooled client
            pooled = httpx.AsyncClient(
                limits=httpx.Limits(max_connections=120, max_keepalive_connections=40, keepalive_expiry=30.0),
                verify=False,
                follow_redirects=True,
            )
            try:
                # Warm 1 connection
                await pooled.get(f"{base_url}/clip.mp4", headers={"Range": "bytes=0-4095"})
                t1 = time.perf_counter()
                for _ in range(n_reqs):
                    r = await pooled.get(f"{base_url}/clip.mp4", headers={"Range": "bytes=0-4095"})
                    assert r.status_code == 206
                pooled_ms = (time.perf_counter() - t1) * 1000.0
            finally:
                await pooled.aclose()
            return cold_ms, pooled_ms

        try:
            cold_ms, pooled_ms = asyncio.run(_run_client_bench())

            # Fast-path vs simulated slow yt-dlp path
            import yt_dlp

            server._qualities_cache.clear()
            clear_watch_html_cache()
            with mock.patch.object(server, "get_content_safety_service", lambda: _PermissiveSafety()):
                tc = TestClient(server.app)

                t_fast0 = time.perf_counter()
                r_fast = tc.get("/api/video-stream-qualities", params={"url": f"{base_url}/videos/bench-1"})
                fast_ms = (time.perf_counter() - t_fast0) * 1000.0
                self.assertEqual(r_fast.status_code, 200)
                self.assertTrue(r_fast.json()["is_hls"])

                # Slow path (non-fast-path URL invoking yt-dlp with realistic 120ms extraction delay)
                slow_info = {
                    "formats": [
                        {
                            "format_id": "mp4-720",
                            "height": 720,
                            "ext": "mp4",
                            "vcodec": "avc1.4d401f",
                            "acodec": "mp4a.40.2",
                            "url": f"{base_url}/clip.mp4",
                        }
                    ]
                }
                with mock.patch.object(yt_dlp, "YoutubeDL", lambda *a, **kw: _DummyYDL(slow_info, [], delay_s=0.12)):
                    t_slow0 = time.perf_counter()
                    r_slow = tc.get("/api/video-stream-qualities", params={"url": f"{base_url}/watch/slow-1"})
                    slow_ms = (time.perf_counter() - t_slow0) * 1000.0
                    self.assertEqual(r_slow.status_code, 200)

            print(
                f"\n[BENCHMARK] 15 Range requests: cold_client={cold_ms:.1f}ms vs pooled_client={pooled_ms:.1f}ms "
                f"({cold_ms / max(pooled_ms, 0.1):.2f}x faster)"
            )
            print(
                f"[BENCHMARK] Qualities startup: fast_path={fast_ms:.1f}ms vs slow_ytdlp={slow_ms:.1f}ms "
                f"({slow_ms / max(fast_ms, 0.1):.2f}x faster)"
            )
            self.assertLess(pooled_ms, cold_ms)
            self.assertLess(fast_ms, slow_ms)
        finally:
            httpd.shutdown()
            httpd.server_close()
            thread.join(timeout=5)




class TestAuditEdgeCases(unittest.TestCase):
    def test_hls_byterange_ext_x_map_and_is_hls_url_segment_exclusion(self):
        playlist = (
            "#EXTM3U\n"
            "#EXT-X-VERSION:7\n"
            '#EXT-X-MAP:URI="init.mp4",BYTERANGE="720@0"\n'
            "#EXTINF:4.000,\n"
            "#EXT-X-BYTERANGE:50000@720\n"
            "seg001.m4s\n"
        )
        base = "https://cdn.example.com/hls_variant/720p/index.m3u8"
        out = rewrite_hls_playlist(playlist, base, referer="https://portal.example.com/videos/1")
        self.assertIn('BYTERANGE="720@0"', out)
        self.assertIn('/api/proxy-video-stream?url=https%3A%2F%2Fcdn.example.com%2Fhls_variant%2F720p%2Finit.mp4', out)
        self.assertIn('/api/proxy-video-stream?url=https%3A%2F%2Fcdn.example.com%2Fhls_variant%2F720p%2Fseg001.m4s', out)
        # Segment URLs under /hls_variant/ must NOT be classified as HLS playlists (so Range header is forwarded)
        self.assertFalse(server._is_hls_url("https://cdn.example.com/hls_variant/720p/init.mp4"))
        self.assertFalse(server._is_hls_url("https://cdn.example.com/hls_playlist/720p/seg001.m4s"))
        self.assertTrue(server._is_hls_url("https://cdn.example.com/hls_variant/720p/index.m3u8"))

    def test_proxy_video_stream_closes_upstream_resp_on_cancelled_error_without_closing_pool(self):
        class _CancellingResp:
            status_code = 200
            headers = {"content-type": "application/vnd.apple.mpegurl"}
            url = "https://cdn.example.com/live/master.m3u8"

            def __init__(self):
                self.closed = False

            async def aread(self):
                raise asyncio.CancelledError()

            async def aclose(self):
                self.closed = True

        resp_obj = _CancellingResp()

        class _FakePoolClient:
            def __init__(self):
                self.closed = False

            def build_request(self, method, url, headers=None):
                return (method, url, headers)

            async def send(self, req, stream=True):
                return resp_obj

            async def aclose(self):
                self.closed = True

        fake_pool = _FakePoolClient()

        class _FakeReq:
            method = "GET"
            headers = {}

        async def _run():
            with (
                mock.patch.object(server, "get_content_safety_service", lambda: _PermissiveSafety()),
                mock.patch.object(server, "get_video_proxy_client", lambda: fake_pool),
            ):
                await server.proxy_video_stream(
                    request=_FakeReq(),
                    url="https://cdn.example.com/live/master.m3u8",
                    referer="https://portal.example.com/videos/1",
                    download=False,
                    filename=None,
                    height=None,
                )

        with self.assertRaises(asyncio.CancelledError):
            asyncio.run(_run())
        self.assertTrue(resp_obj.closed, "upstream_resp must be closed on CancelledError")
        self.assertFalse(fake_pool.closed, "shared pooled client must NEVER be closed on CancelledError")

    def test_window_initials_hevc_av1_only_without_h264_prefers_hevc_and_sets_honest_codec(self):
        clear_watch_html_cache()
        html = (
            '<html><script>window.initials = {"xplayerSettings": {"sources": {'
            '"hls": {"av1": {"url": "https://cdn.example.com/av1/master.m3u8"}, '
            '"h265": {"url": "https://cdn.example.com/h265/master.m3u8"}}, '
            '"standard": {"av1": [{"url": "https://cdn.example.com/720_av1.mp4", "label": "720p"}], '
            '"h265": [{"url": "https://cdn.example.com/720_h265.mp4", "label": "720p"}]}}}};</script></html>'
        )
        page_url = "https://portal.example.com/videos/hevc-only-99"

        class _Resp:
            status_code = 200
            text = html
            url = page_url

        class _FakeClient:
            async def get(self, u, headers=None, timeout=None):
                return _Resp()

        with (
            mock.patch.object(server, "get_content_safety_service", lambda: _PermissiveSafety()),
            mock.patch.object(server, "get_portal_fast_http_client", lambda: _FakeClient()),
        ):
            res = asyncio.run(server._resolve_window_initials_stream_fast(page_url, bypass_cache=True))

        self.assertIsNotNone(res)
        self.assertIn("h265/master.m3u8", res["master_hls_url"])
        self.assertEqual(len(res["qualities"]), 1)
        self.assertEqual(res["qualities"][0]["vcodec"], "hevc")
        self.assertEqual(res["qualities"][0]["codec_rank"], 1)


if __name__ == "__main__":
    unittest.main(verbosity=2)
