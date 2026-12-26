"""Comprehensive diagnostic & regression tests for:
1. xHamster iOS Safari MEDIA_ERR_DECODE (fMP4 HLS child/segment hijack + VideoSessionCache TTL/bypass)
2. Eporner Timeline Slow Startup on iOS Safari (Slot-0 4K/1080p promotion + _is_hls_url /hls/ match)
3. Permanent Deleted/Removed Source Detection & Automatic Broken/Deleted classification + recovery
"""
from __future__ import annotations

import asyncio
import json
import tempfile
import time
from pathlib import Path
from unittest import mock

import httpx
import pytest
from fastapi.testclient import TestClient

from src.core.network_profiles import rewrite_hls_playlist
from src.server import server
from src.server.video_playback_diagnostics import (
    SourceVideoUnavailableError,
    classify_source_failure,
    resolution_failure,
)
from src.server.video_service import VideoService
from src.server.video_session_cache import (
    VideoSessionCache,
    clear_video_session_cache,
    get_cached_video_chunk,
    put_cached_video_chunk,
)



def _make_isolated_video_service(tmp_path):
    """Create a VideoService strictly isolated in tmp_path without touching Hugging Face Cloud."""
    meta_path = tmp_path / "videos_metadata.json"
    if not meta_path.exists():
        meta_path.write_text("{}", encoding="utf-8")
    with mock.patch("src.server.video_service.cloud_storage.is_connected", return_value=False):
        return VideoService(base_dir=str(tmp_path))


class _PermissiveSafety:
    def is_enabled(self) -> bool:
        return False

    def get_revision(self) -> int:
        return 1

    def assert_url_allowed(self, url: str, *, allow_safe_asset_rescue: bool = False) -> None:
        return None

    def assert_ytdlp_info_allowed(self, info: dict, *, url: str = "") -> None:
        return None

    def is_url_rescued_by_safe_override(self, url: str) -> bool:
        return False


@pytest.fixture(autouse=True)
def _reset_caches():
    clear_video_session_cache()
    server._qualities_cache.clear()
    if isinstance(getattr(server, "_renewed_stream_cache", None), dict):
        server._renewed_stream_cache.clear()
    yield
    clear_video_session_cache()
    server._qualities_cache.clear()
    if isinstance(getattr(server, "_renewed_stream_cache", None), dict):
        server._renewed_stream_cache.clear()


@pytest.fixture
def client():
    return TestClient(server.app)


# ---------------------------------------------------------------------------
# Fix 1: xHamster iOS Safari MEDIA_ERR_DECODE + VideoSessionCache TTL/bypass
# ---------------------------------------------------------------------------


def test_rewrite_hls_media_playlist_appends_hls_child_to_map_key_media_and_fmp4_segments():
    media_playlist = "\n".join([
        "#EXTM3U",
        "#EXT-X-VERSION:7",
        "#EXT-X-TARGETDURATION:6",
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="eng",URI="audio/index.m3u8"',
        '#EXT-X-MAP:URI="init_720p.mp4",BYTERANGE="1024@0"',
        '#EXT-X-KEY:METHOD=AES-128,URI="keys/enc.key"',
        "#EXTINF:6.000,",
        "seg_0001.mp4",
        "#EXTINF:6.000,",
        "seg_0002.m4s",
        "#EXTINF:6.000,",
        "seg_0003.ts",
        "#EXT-X-ENDLIST",
    ])
    rewritten = rewrite_hls_playlist(
        media_playlist,
        "https://edge1.xhcdn.invalid/hls/abc123/720p.m3u8",
        referer="https://xhamster.invalid/videos/demo-abc123",
    )
    lines = rewritten.splitlines()
    map_line = next(l for l in lines if l.startswith("#EXT-X-MAP:"))
    key_line = next(l for l in lines if l.startswith("#EXT-X-KEY:"))
    media_line = next(l for l in lines if l.startswith("#EXT-X-MEDIA:"))
    seg_lines = [l for l in lines if l.startswith("/api/proxy-video-stream")]

    assert "&hls_child=1" in map_line
    assert "init_720p.mp4" in map_line
    assert "&hls_child=1" in key_line
    assert "enc.key" in key_line
    assert "&hls_child=1" in media_line
    assert "audio%2Findex.m3u8" in media_line
    assert len(seg_lines) == 3
    assert all("&hls_child=1" in s for s in seg_lines)


def test_proxy_video_stream_fmp4_hls_child_cross_host_redirect_returns_206(client):
    """Cross-host CDN redirect on an fMP4 .mp4 HLS segment with hls_child=1 must return 206 directly."""
    seg_bytes = b"\x00\x00\x00\x18ftypiso6\x00\x00\x00\x01iso6mp41"
    requested_url = "https://cdn-edge-a.xhcdn.invalid/hls/v1/720p/seg_0001.mp4"
    redirected_url = "https://cdn-edge-b.othercdn.invalid/storage/different_hash_999.mp4"

    class _RedirectedResponse:
        status_code = 206
        url = httpx.URL(redirected_url)
        headers = {
            "content-type": "video/mp4",
            "content-length": str(len(seg_bytes)),
            "content-range": f"bytes 0-{len(seg_bytes)-1}/4096",
            "accept-ranges": "bytes",
        }
        # Simulate an HTTP 302 redirect across different hosts/paths
        history = [httpx.Response(302, request=httpx.Request("GET", requested_url))]

        async def aiter_bytes(self, chunk_size=65536):
            yield seg_bytes

        async def aclose(self):
            return None

    class _FakePoolClient:
        def build_request(self, method, url, headers=None):
            return httpx.Request(method, url, headers=headers)

        async def send(self, req, stream=True):
            return _RedirectedResponse()

    with (
        mock.patch.object(server, "get_video_proxy_client", lambda: _FakePoolClient()),
        mock.patch.object(server, "get_content_safety_service", lambda: _PermissiveSafety()),
        mock.patch.object(server, "redirected_progressive_video", side_effect=AssertionError("Must not be called for hls_child")),
    ):
        resp = client.get(
            "/api/proxy-video-stream",
            params={
                "url": requested_url,
                "referer": "https://xhamster.invalid/videos/demo-abc123",
                "hls_child": 1,
            },
            headers={"Range": f"bytes=0-{len(seg_bytes)-1}"},
        )
    assert resp.status_code == 206
    assert resp.content == seg_bytes
    assert resp.headers.get("content-range") == f"bytes 0-{len(seg_bytes)-1}/4096"


def test_video_session_cache_ttl_eviction_and_proxy_nocache_bypass(client):
    cache = VideoSessionCache()
    manifest_url = "https://cdn.example/hls/live/master.m3u8"
    now_clock = [1000.0]

    with (
        mock.patch("src.server.video_session_cache.get_content_safety_service", lambda: _PermissiveSafety()),
        mock.patch("src.server.video_session_cache.time.monotonic", side_effect=lambda: now_clock[0]),
    ):
        ok = cache.put(
            manifest_url,
            "full",
            status_code=200,
            content_type="application/vnd.apple.mpegurl",
            content_range=None,
            accept_ranges=None,
            body_bytes=b"#EXTM3U\nseg1.ts",
        )
        assert ok is True
        entry = cache.get(manifest_url, "full", max_age_seconds=45.0)
        assert entry is not None
        assert entry.created_at == 1000.0

        # Advance past 45s TTL -> evicted and returns None
        now_clock[0] = 1046.0
        assert cache.get(manifest_url, "full", max_age_seconds=45.0) is None
        assert cache.stats()["entries"] == 0

    # Integration: proxy_video_stream bypasses cache on nocache=1 and _t=...
    fetch_count = [0]

    class _ManifestPoolClient:
        def build_request(self, method, url, headers=None):
            return httpx.Request(method, url, headers=headers)

        async def send(self, req, stream=True):
            fetch_count[0] += 1
            body = f"#EXTM3U\n#EXT-X-TARGETDURATION:4\nseg_{fetch_count[0]}.ts\n".encode("utf-8")
            return httpx.Response(
                200,
                headers={"content-type": "application/vnd.apple.mpegurl", "content-length": str(len(body))},
                content=body,
                request=req,
            )

    with (
        mock.patch.object(server, "get_video_proxy_client", lambda: _ManifestPoolClient()),
        mock.patch.object(server, "get_content_safety_service", lambda: _PermissiveSafety()),
        mock.patch("src.server.video_session_cache.get_content_safety_service", lambda: _PermissiveSafety()),
    ):
        r1 = client.get("/api/proxy-video-stream", params={"url": manifest_url})
        assert r1.status_code == 200
        assert r1.headers.get("X-ImageX-Video-Cache") == "MISS"
        assert b"seg_1.ts" in r1.content

        # Normal repeat hits cache
        r2 = client.get("/api/proxy-video-stream", params={"url": manifest_url})
        assert r2.status_code == 200
        assert r2.headers.get("X-ImageX-Video-Cache") == "HIT"
        assert fetch_count[0] == 1

        # nocache=1 bypasses cache and fetches fresh manifest
        r3 = client.get("/api/proxy-video-stream", params={"url": manifest_url, "nocache": 1})
        assert r3.status_code == 200
        assert r3.headers.get("X-ImageX-Video-Cache") == "MISS"
        assert b"seg_2.ts" in r3.content
        assert fetch_count[0] == 2

        # _t cache-buster also bypasses cache
        r4 = client.get("/api/proxy-video-stream", params={"url": manifest_url, "_t": "1734230000"})
        assert r4.status_code == 200
        assert r4.headers.get("X-ImageX-Video-Cache") == "MISS"
        assert b"seg_3.ts" in r4.content
        assert fetch_count[0] == 3


# ---------------------------------------------------------------------------
# Fix 2: Eporner Timeline Slow Startup on iOS Safari
# ---------------------------------------------------------------------------


def test_rewrite_hls_master_promotes_720p_when_slot0_is_2160p_or_1080p_or_144p():
    # Case 1: 2160p in slot 0 -> promote 720p, keep all 4 variants
    master_4k_first = "\n".join([
        "#EXTM3U",
        '#EXT-X-STREAM-INF:BANDWIDTH=12000000,RESOLUTION=3840x2160,CODECS="avc1.640033,mp4a.40.2"',
        "2160p.m3u8",
        '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"',
        "1080p.m3u8",
        '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2"',
        "720p.m3u8",
        '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=854x480,CODECS="avc1.4d401e,mp4a.40.2"',
        "480p.m3u8",
    ])
    rewritten_4k = rewrite_hls_playlist(master_4k_first, "https://cdn.eporner.invalid/hls/v1/master.m3u8")
    lines_4k = rewritten_4k.splitlines()
    assert "RESOLUTION=1280x720" in lines_4k[1]
    assert "720p.m3u8" in lines_4k[2]
    assert "RESOLUTION=3840x2160" in rewritten_4k
    assert "RESOLUTION=1920x1080" in rewritten_4k
    assert "RESOLUTION=854x480" in rewritten_4k

    # Case 2: 1080p in slot 0 with 480p available (no 720p) -> promote 480p
    master_1080_first = "\n".join([
        "#EXTM3U",
        '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080',
        "1080p.m3u8",
        '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=854x480',
        "480p.m3u8",
    ])
    rewritten_1080 = rewrite_hls_playlist(master_1080_first, "https://cdn.eporner.invalid/hls/v2/master.m3u8")
    lines_1080 = rewritten_1080.splitlines()
    assert "RESOLUTION=854x480" in lines_1080[1]
    assert "RESOLUTION=1920x1080" in rewritten_1080

    # Case 3: 144p in slot 0 -> promote 720p
    master_144_first = "\n".join([
        "#EXTM3U",
        '#EXT-X-STREAM-INF:BANDWIDTH=200000,RESOLUTION=256x144',
        "144p.m3u8",
        '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720',
        "720p.m3u8",
        '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080',
        "1080p.m3u8",
    ])
    rewritten_144 = rewrite_hls_playlist(master_144_first, "https://cdn.eporner.invalid/hls/v3/master.m3u8")
    lines_144 = rewritten_144.splitlines()
    assert "RESOLUTION=1280x720" in lines_144[1]
    assert "RESOLUTION=256x144" in rewritten_144
    assert "RESOLUTION=1920x1080" in rewritten_144


def test_is_hls_url_matches_hls_path_excludes_segments_and_strips_safari_range_probe(client):
    assert server._is_hls_url("https://g123.eporner.invalid/hls/abc123/index") is True
    assert server._is_hls_url("https://cdn.example/hls/v1/master.m3u8") is True
    assert server._is_hls_url("https://cdn.example/hls/v1/seg001.m4s") is False
    assert server._is_hls_url("https://cdn.example/hls/v1/seg001.ts") is False
    assert server._is_hls_url("https://cdn.example/hls/v1/init.mp4") is False
    assert server._is_hls_url("https://cdn.example/hls/v1/audio.aac") is False
    assert server._is_hls_url("https://cdn.example/hls/v1/enc.key") is False

    seen_requests = []

    class _ProbePoolClient:
        def build_request(self, method, url, headers=None):
            seen_requests.append({"method": method, "url": url, "headers": dict(headers or {})})
            return httpx.Request(method, url, headers=headers)

        async def send(self, req, stream=True):
            body = b"#EXTM3U\n#EXT-X-TARGETDURATION:4\nseg1.ts\n"
            return httpx.Response(
                200,
                headers={"content-type": "application/vnd.apple.mpegurl", "content-length": str(len(body))},
                content=body,
                request=req,
            )

    with (
        mock.patch.object(server, "get_video_proxy_client", lambda: _ProbePoolClient()),
        mock.patch.object(server, "get_content_safety_service", lambda: _PermissiveSafety()),
        mock.patch("src.server.video_session_cache.get_content_safety_service", lambda: _PermissiveSafety()),
    ):
        resp = client.get(
            "/api/proxy-video-stream",
            params={"url": "https://g123.eporner.invalid/hls/abc123/playlist"},
            headers={"Range": "bytes=0-1"},
        )
    assert resp.status_code == 200
    # Must only make 1 upstream request and MUST NOT forward Range: bytes=0-1
    assert len(seen_requests) == 1
    assert "Range" not in seen_requests[0]["headers"]


# ---------------------------------------------------------------------------
# Fix 3: Permanent Deleted/Removed Source Detection & Recovery
# ---------------------------------------------------------------------------


def test_classify_source_failure_permanent_vs_transient():
    # Permanent signals
    d404 = classify_source_failure(status_code=404)
    assert d404["permanent"] is True and d404["code"] == "source_unavailable" and d404["http_status"] == 404

    d410 = classify_source_failure(status_code=410)
    assert d410["permanent"] is True and d410["code"] == "source_unavailable" and d410["http_status"] == 410

    dxhr = classify_source_failure(xhr_payload={"available": False})
    assert dxhr["permanent"] is True and dxhr["code"] == "source_unavailable"

    dhtml = classify_source_failure(html_text="<html><body><h1>This video has been deleted by the uploader</h1></body></html>")
    assert dhtml["permanent"] is True and dhtml["code"] == "source_unavailable"

    dytdlp = classify_source_failure(exc=RuntimeError("ERROR: [XHamster] Video has been removed"))
    assert dytdlp["permanent"] is True and dytdlp["code"] == "source_unavailable"

    derr = classify_source_failure(exc=SourceVideoUnavailableError("Gone", status_code=410, source_url="https://site.invalid/v/1"))
    assert derr["permanent"] is True and derr["code"] == "source_unavailable" and derr["http_status"] == 410
    assert resolution_failure(SourceVideoUnavailableError("Gone")) == {"stage": "resolution", "code": "source_unavailable"}

    # Transient signals MUST NEVER be permanent
    d429 = classify_source_failure(status_code=429)
    assert d429["permanent"] is False and d429["code"] == "rate_limited"

    d502 = classify_source_failure(status_code=502)
    assert d502["permanent"] is False and d502["code"] == "extraction_failed"

    dtimeout = classify_source_failure(exc=httpx.ReadTimeout("timed out"))
    assert dtimeout["permanent"] is False and dtimeout["code"] == "resolution_timeout"

    dconn = classify_source_failure(exc=httpx.ConnectError("connection reset"))
    assert dconn["permanent"] is False and dconn["code"] == "extraction_failed"


def test_video_service_mark_stream_status_by_source_thread_safe_and_normalized(tmp_path):
    vs = _make_isolated_video_service(tmp_path)
    meta = {
        "vid_1": {
            "id": "vid_1",
            "title": "Demo Video",
            "source_url": "https://Example.Invalid/videos/demo-123/",
            "stream_status": "ok",
            "stream_error": None,
        },
        "vid_2": {
            "id": "vid_2",
            "title": "Other Video",
            "source_url": "https://example.invalid/videos/other-456",
            "stream_status": "ok",
            "stream_error": None,
        },
    }
    vs._save_metadata(meta)

    updated = vs.mark_stream_status_by_source(
        "https://example.invalid/videos/demo-123",
        "deleted_on_source",
        "Watch page returned HTTP 404",
    )
    assert updated == 1
    reloaded = vs._load_metadata()
    assert reloaded["vid_1"]["stream_status"] == "deleted_on_source"
    assert reloaded["vid_1"]["stream_error"] == "Watch page returned HTTP 404"
    assert reloaded["vid_2"]["stream_status"] == "ok"

    # Recovery back to ok
    recovered = vs.mark_stream_status_by_source(
        "https://example.invalid/videos/demo-123",
        "ok",
        "",
        only_if_status=("deleted_on_source", "expired"),
    )
    assert recovered == 1
    reloaded2 = vs._load_metadata()
    assert reloaded2["vid_1"]["stream_status"] == "ok"
    assert reloaded2["vid_1"]["stream_error"] is None


def test_video_stream_qualities_marks_deleted_on_source_and_recovers_to_ok(client, tmp_path):
    vs = _make_isolated_video_service(tmp_path)
    source_url = "https://xhamster.invalid/videos/removed-video-999"
    vs._save_metadata({
        "vid_999": {
            "id": "vid_999",
            "title": "Removed Video",
            "source_url": source_url,
            "stream_status": "ok",
            "stream_error": None,
        }
    })

    async def fake_initials_deleted(target_page, *, timeout=5.0, bypass_cache=False):
        raise SourceVideoUnavailableError("Watch page returned HTTP 404", status_code=404, source_url=target_page)

    with (
        mock.patch.object(server, "video_service", vs),
        mock.patch.object(server, "get_content_safety_service", lambda: _PermissiveSafety()),
        mock.patch.object(server, "_resolve_video_portal_stream_fallback", new=mock.AsyncMock(return_value=None)),
        mock.patch.object(server, "_resolve_window_initials_stream_fast", new=fake_initials_deleted),
    ):
        resp = client.get("/api/video-stream-qualities", params={"url": source_url})
    assert resp.status_code == 200
    data = resp.json()
    assert data["stream_status"] == "deleted_on_source"
    assert data["diagnostic"] == {"stage": "resolution", "code": "source_unavailable"}
    assert vs._load_metadata()["vid_999"]["stream_status"] == "deleted_on_source"

    # Now simulate recovery: source resolves successfully -> stream_status resets to "ok"
    async def fake_initials_recovered(target_page, *, timeout=5.0, bypass_cache=False):
        return {
            "is_hls": True,
            "master_hls_url": "/api/proxy-video-stream?url=https%3A%2F%2Fcdn.invalid%2Fmaster.m3u8",
            "target_page": target_page,
            "qualities": [{"height": 720, "label": "720p HD", "streamUrl": "/api/proxy-video-stream?url=https%3A%2F%2Fcdn.invalid%2F720.mp4"}],
            "current_height": 720,
        }

    with (
        mock.patch.object(server, "video_service", vs),
        mock.patch.object(server, "get_content_safety_service", lambda: _PermissiveSafety()),
        mock.patch.object(server, "_resolve_video_portal_stream_fallback", new=mock.AsyncMock(return_value=None)),
        mock.patch.object(server, "_resolve_window_initials_stream_fast", new=fake_initials_recovered),
    ):
        resp_ok = client.get("/api/video-stream-qualities", params={"url": source_url, "_t": "retry1"})
    assert resp_ok.status_code == 200
    assert resp_ok.json()["is_hls"] is True
    assert vs._load_metadata()["vid_999"]["stream_status"] == "ok"
    assert vs._load_metadata()["vid_999"]["stream_error"] is None


def test_proxy_video_stream_returns_410_and_diagnostic_header_on_deleted_source(client, tmp_path):
    vs = _make_isolated_video_service(tmp_path)
    source_url = "https://eporner.invalid/video-abc123/deleted-demo/"
    expired_cdn_url = "https://cdn.eporner.invalid/expired/video_720p.mp4"
    vs._save_metadata({
        "vid_ep1": {
            "id": "vid_ep1",
            "title": "Deleted Eporner Video",
            "source_url": source_url,
            "stream_status": "ok",
            "stream_error": None,
        }
    })

    class _ExpiredCdnClient:
        def build_request(self, method, url, headers=None):
            return httpx.Request(method, url, headers=headers)

        async def send(self, req, stream=True):
            return httpx.Response(403, headers={"content-type": "text/plain"}, content=b"Forbidden", request=req)

    async def fake_reresolve_unavailable(target_page, target_height=None):
        raise SourceVideoUnavailableError("Source embed reported video unavailable", status_code=200, source_url=target_page)

    with (
        mock.patch.object(server, "video_service", vs),
        mock.patch.object(server, "get_video_proxy_client", lambda: _ExpiredCdnClient()),
        mock.patch.object(server, "get_content_safety_service", lambda: _PermissiveSafety()),
        mock.patch.object(server, "_re_resolve_video_stream", new=fake_reresolve_unavailable),
    ):
        resp = client.get(
            "/api/proxy-video-stream",
            params={"url": expired_cdn_url, "referer": source_url},
        )
    assert resp.status_code == 410
    assert resp.headers.get("X-Imagex-Diagnostic") == "source_unavailable"
    assert vs._load_metadata()["vid_ep1"]["stream_status"] == "deleted_on_source"


def test_renew_streams_transient_errors_never_mark_expired_or_deleted_while_permanent_marks_deleted(client, tmp_path):
    vs = _make_isolated_video_service(tmp_path)
    vs._save_metadata({
        "vid_timeout": {
            "id": "vid_timeout",
            "title": "Timeout Video",
            "source_url": "https://site.invalid/videos/timeout-1",
            "storage_location": "stream_url",
            "stream_status": "ok",
            "stream_error": None,
        },
        "vid_429": {
            "id": "vid_429",
            "title": "Rate Limited Video",
            "source_url": "https://site.invalid/videos/ratelimit-2",
            "storage_location": "stream_url",
            "stream_status": "ok",
            "stream_error": None,
        },
        "vid_502": {
            "id": "vid_502",
            "title": "Upstream 502 Video",
            "source_url": "https://site.invalid/videos/servererr-3",
            "storage_location": "stream_url",
            "stream_status": "ok",
            "stream_error": None,
        },
        "vid_deleted": {
            "id": "vid_deleted",
            "title": "Deleted Video",
            "source_url": "https://site.invalid/videos/deleted-4",
            "storage_location": "stream_url",
            "stream_status": "ok",
            "stream_error": None,
        },
    })

    async def fake_re_resolve(target_page, target_h=None):
        if "timeout-1" in target_page:
            raise asyncio.TimeoutError("socket timeout")
        if "ratelimit-2" in target_page:
            raise RuntimeError("HTTP Error 429: Too Many Requests")
        if "servererr-3" in target_page:
            raise RuntimeError("HTTP Error 502: Bad Gateway")
        if "deleted-4" in target_page:
            raise SourceVideoUnavailableError("Watch page returned HTTP 404", status_code=404, source_url=target_page)
        return None, None

    async def fake_best_stream(kind, target_page):
        if "timeout-1" in target_page:
            raise asyncio.TimeoutError("fallback timeout")
        return None

    with (
        mock.patch("src.server.video_service.video_service", vs),
        mock.patch.object(server, "video_service", vs),
        mock.patch.object(server, "get_content_safety_service", lambda: _PermissiveSafety()),
        mock.patch.object(server, "_re_resolve_video_stream", new=fake_re_resolve),
        mock.patch.object(server, "_resolve_best_video_stream", new=fake_best_stream),
    ):
        resp = client.post(
            "/api/videos/renew-streams",
            json={"video_ids": ["vid_timeout", "vid_429", "vid_502", "vid_deleted"]},
        )

    assert resp.status_code == 200
    body = resp.json()
    assert body["deleted_on_source"] == 1
    assert body["failed"] == 4

    final_meta = vs._load_metadata()
    # Transient errors MUST NOT be marked expired or deleted_on_source
    assert final_meta["vid_timeout"]["stream_status"] == "ok"
    assert final_meta["vid_429"]["stream_status"] == "ok"
    assert final_meta["vid_502"]["stream_status"] == "ok"
    # Confirmed permanent removal MUST be marked deleted_on_source
    assert final_meta["vid_deleted"]["stream_status"] == "deleted_on_source"


@pytest.mark.asyncio
async def test_resolvers_raise_source_video_unavailable_error_on_404_xhr_false_and_ytdlp_deleted():
    # 1. _resolve_embed_player_xhr_streams raises on xhr available: false
    target_embed = "https://www.eporner.com/video-abc12345678/demo-clip/"
    watch_html = "<html><script>EP.video.player.hash = '0123456789abcdef0123456789abcdef';</script></html>"

    async def fake_validated_get(client, url, **kwargs):
        if "xhr" in url or "video" in url and url != target_embed:
            return httpx.Response(200, json={"available": False}), url
        return httpx.Response(200, text=watch_html), target_embed

    with (
        mock.patch.object(server, "get_content_safety_service", lambda: _PermissiveSafety()),
        mock.patch.object(server, "matches_direct_extractor_provider", lambda u: (False, None, None)),
        mock.patch.object(server, "matches_embed_player_provider", lambda u: (True, "abc12345678", "eporner")),
        mock.patch.object(server, "get_embed_xhr_url", lambda vid, h, base: f"https://www.eporner.com/xhr/video/{vid}?hash={h}"),
        mock.patch.object(server, "_encode_b36_hash", lambda h: "encodedhash"),
        mock.patch.object(server, "_validated_http_get", new=fake_validated_get),
    ):
        with pytest.raises(SourceVideoUnavailableError):
            await server._resolve_embed_player_xhr_streams(target_embed, bypass_cache=True)

    # 2. _resolve_window_initials_stream_fast raises only when BOTH plain httpx AND curl_cffi confirm 404
    target_xh = "https://xhamster.invalid/videos/deleted-clip-12345"

    class _404Client:
        async def get(self, url, headers=None, timeout=5.0):
            return httpx.Response(404, text="Not Found", request=httpx.Request("GET", url))

    class _FakeCurl404Session:
        def __init__(self, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        async def get(self, url, allow_redirects=True):
            return httpx.Response(404, text="Not Found", request=httpx.Request("GET", url))

    import sys
    import types
    fake_curl_mod = types.ModuleType("curl_cffi")
    fake_curl_req = types.ModuleType("curl_cffi.requests")
    fake_curl_req.AsyncSession = _FakeCurl404Session
    fake_curl_mod.requests = fake_curl_req

    with (
        mock.patch.dict(sys.modules, {"curl_cffi": fake_curl_mod, "curl_cffi.requests": fake_curl_req}),
        mock.patch.object(server, "get_content_safety_service", lambda: _PermissiveSafety()),
        mock.patch.object(server, "matches_embed_player_provider", lambda u: (False, None, None)),
        mock.patch.object(server, "matches_direct_extractor_provider", lambda u: (False, None, None)),
        mock.patch("src.server.connector_registry.find_connector_for_url", lambda u: None),
        mock.patch.object(server, "get_portal_fast_http_client", lambda: _404Client()),
    ):
        with pytest.raises(SourceVideoUnavailableError) as exc_info:
            await server._resolve_window_initials_stream_fast(target_xh, bypass_cache=True)
        assert exc_info.value.status_code == 404

    # 3. _re_resolve_video_stream_impl re-raises SourceVideoUnavailableError on permanent yt-dlp deleted error
    class _FakeYDL:
        def __init__(self, opts):
            self.cookiejar = []

        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc, tb):
            return False

        def extract_info(self, url, download=False):
            raise RuntimeError("ERROR: [generic] HTTP Error 410: Gone - video has been deleted")

    import yt_dlp

    with (
        mock.patch.object(server, "get_content_safety_service", lambda: _PermissiveSafety()),
        mock.patch.object(server, "_resolve_embed_player_xhr_streams", new=mock.AsyncMock(return_value=None)),
        mock.patch.object(server, "_resolve_window_initials_stream_fast", new=mock.AsyncMock(return_value=None)),
        mock.patch.object(yt_dlp, "YoutubeDL", _FakeYDL),
    ):
        with pytest.raises(SourceVideoUnavailableError):
            await server._re_resolve_video_stream_impl("https://generic.invalid/watch?v=gone123")


def test_live_html_page_with_nav_private_videos_and_script_i18n_errors_is_not_marked_deleted():
    """Live HTTP-200 pages with 'Private Videos' in <nav>, 'removed due to' in <footer>, and
    error strings inside <script>/<style>/<template>/<noscript> must NEVER trigger source_unavailable."""
    live_html = """<!doctype html>
    <html>
      <head>
        <title>Watch Amazing Clip - Portal</title>
        <style>.err { content: "Video has been deleted"; }</style>
        <script>
          window.__I18N__ = {
            err404: "404 Not Found",
            notFound: "Video not found",
            deleted: "This video has been deleted",
            unavailable: "Video is unavailable",
            removed: "Removed due to copyright claim"
          };
        </script>
      </head>
      <body>
        <nav>
          <a href="/private">Private Videos</a>
          <a href="/categories">Categories</a>
        </nav>
        <template id="error-tpl"><p>This video has been removed</p></template>
        <noscript><p>Video has been deleted or JS disabled</p></noscript>
        <main>
          <h1>Amazing Live Video Title</h1>
          <div class="player-box">Loading player...</div>
          <p>Some descriptions mention private video collections or removed due to filters.</p>
        </main>
        <footer>
          <p>Content may be removed due to DMCA. 404 Not Found help center.</p>
        </footer>
      </body>
    </html>
    """
    diag = classify_source_failure(status_code=200, html_text=live_html)
    assert diag["permanent"] is False
    assert diag["code"] == "extraction_failed"

    # Genuine deleted page with <h1>Video not found</h1> or visible body removal message still triggers
    deleted_heading_html = "<html><head><title>404 Not Found</title></head><body><h1>Video not found</h1></body></html>"
    diag_h1 = classify_source_failure(status_code=200, html_text=deleted_heading_html)
    assert diag_h1["permanent"] is True
    assert diag_h1["code"] == "source_unavailable"

    deleted_body_html = "<html><body><main><div class='notice'>This video has been deleted by the uploader.</div></main></body></html>"
    diag_body = classify_source_failure(status_code=200, html_text=deleted_body_html)
    assert diag_body["permanent"] is True
    assert diag_body["code"] == "source_unavailable"


def test_unable_to_extract_hash_and_private_video_title_are_not_marked_deleted():
    # 1. "Unable to extract hash" (Cloudflare / interstitial) must NOT be permanent
    diag_hash = classify_source_failure(exc=RuntimeError("ERROR: [Eporner] abc123: Unable to extract hash"))
    assert diag_hash["permanent"] is False
    assert diag_hash["code"] == "extraction_failed"

    # 2. Legitimate title containing "Private Video" in <h1> / <title> must NOT be permanent
    live_title_html = """<!doctype html>
    <html>
      <head><title>My Private Video 2026 - Portal</title></head>
      <body><main><h1>My Private Video 2026</h1><p>Watch in HD</p></main></body>
    </html>"""
    diag_title = classify_source_failure(status_code=200, html_text=live_title_html)
    assert diag_title["permanent"] is False
    assert diag_title["code"] == "extraction_failed"

    # 3. Specific private-video lockout headings still trigger permanent source_unavailable
    for phrase in ("This is a private video", "This video is private"):
        locked_html = f"<html><body><h1>{phrase}</h1></body></html>"
        diag_locked = classify_source_failure(status_code=200, html_text=locked_html)
        assert diag_locked["permanent"] is True
        assert diag_locked["code"] == "source_unavailable"


@pytest.mark.asyncio
async def test_window_initials_plain_httpx_404_recovers_via_curl_cffi_200():
    """Plain httpx returning 404 (e.g. bot-wall) must fall back to curl_cffi Chrome impersonation
    and succeed when curl_cffi returns 200 with valid window.initials."""
    import sys
    import types

    target_xh = "https://xhamster.invalid/videos/botwalled-live-clip-777"
    valid_initials = {
        "xplayerSettings": {
            "sources": {
                "hls": {
                    "h264": {"url": "https://cdn.xhcdn.invalid/hls/live777/master.m3u8"}
                }
            }
        }
    }
    valid_html = f"<html><script>window.initials={json.dumps(valid_initials)};</script></html>"

    class _Plain404Client:
        async def get(self, url, headers=None, timeout=5.0):
            return httpx.Response(404, text="Bot blocked", request=httpx.Request("GET", url))

    class _FakeCurl200Session:
        def __init__(self, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        async def get(self, url, allow_redirects=True):
            return httpx.Response(200, text=valid_html, request=httpx.Request("GET", url))

    fake_curl_mod = types.ModuleType("curl_cffi")
    fake_curl_req = types.ModuleType("curl_cffi.requests")
    fake_curl_req.AsyncSession = _FakeCurl200Session
    fake_curl_mod.requests = fake_curl_req

    with (
        mock.patch.dict(sys.modules, {"curl_cffi": fake_curl_mod, "curl_cffi.requests": fake_curl_req}),
        mock.patch.object(server, "get_content_safety_service", lambda: _PermissiveSafety()),
        mock.patch.object(server, "matches_embed_player_provider", lambda u: (False, None, None)),
        mock.patch.object(server, "matches_direct_extractor_provider", lambda u: (False, None, None)),
        mock.patch("src.server.connector_registry.find_connector_for_url", lambda u: None),
        mock.patch.object(server, "get_portal_fast_http_client", lambda: _Plain404Client()),
    ):
        res = await server._resolve_window_initials_stream_fast(target_xh, bypass_cache=True)

    assert res is not None
    assert res["is_hls"] is True
    assert "master.m3u8" in (res["master_hls_url"] or "")


def test_four_source_auto_discovered_precedence_and_xvideos_hls_upgrade(client):
    """Regression: auto_discovered generic regex connectors must not hijack Eporner/Pornhub/xHamster,
    and _timeline_offline_resolve must upgrade low-res xVideos 360p MP4 to compatible HLS."""
    from types import SimpleNamespace

    auto_conn = SimpleNamespace(auto_discovered=True)

    # 1. Eporner: skips portal_fast (gvideo 403) and uses embed-player XHR
    portal_calls = []

    async def _fake_portal(*a, **kw):
        portal_calls.append(a[0])
        return {
            "is_hls": False,
            "master_hls_url": None,
            "qualities": [{"height": 720, "label": "720p HD", "streamUrl": "https://gvideo.eporner.com/xyz/xyz.mp4", "codec_rank": 3}],
        }

    async def _fake_embed_xhr(page_url, raw_hdrs, timeout=9.0, **kw):
        return {
            "master_hls_url": "https://vid-s1.eporner.com/hls/xyz/master.m3u8",
            "duration_seconds": 612,
            "qualities": [{"height": 1080, "label": "1080p", "streamUrl": "/api/proxy-video-stream?url=https%3A%2F%2Fvid-s1.eporner.com%2F1080.mp4&referer=x", "codec_rank": 3}],
        }

    with (
        mock.patch.object(server, "get_content_safety_service", lambda: _PermissiveSafety()),
        mock.patch("src.server.connector_registry.find_connector_for_url", lambda u: auto_conn),
        mock.patch.object(server, "matches_direct_extractor_provider", lambda u: (False, None, None)),
        mock.patch.object(server, "matches_embed_player_provider", lambda u: (True, "xyz", "eporner")),
        mock.patch.object(server, "_resolve_video_portal_stream_fallback", _fake_portal),
        mock.patch.object(server, "_resolve_embed_player_xhr_streams", _fake_embed_xhr),
    ):
        ep_res = asyncio.run(server.get_video_stream_qualities(url="https://www.eporner.com/video-xyz/test/", referer=None, _t="1"))
        ep_body = json.loads(ep_res.body)
        assert portal_calls == []
        assert ep_body["duration_seconds"] == 612.0
        assert "vid-s1.eporner.com" in (ep_body["master_hls_url"] or "")

    # 2. xHamster: auto_discovered portal_fast returning AV1+480p triggers window.initials H.264
    async def _fake_xh_portal(*a, **kw):
        return {
            "is_hls": True,
            "master_hls_url": "/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xhcdn.invalid%2F_TPL_.av1.mp4.m3u8",
            "qualities": [{"height": 720, "label": "720p HD", "streamUrl": "/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xhcdn.invalid%2F480p.h264.mp4", "codec_rank": 3}],
        }

    async def _fake_xh_initials(*a, **kw):
        return {
            "is_hls": True,
            "master_hls_url": "/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xhcdn.invalid%2Fh264.m3u8",
            "qualities": [
                {"height": 1080, "label": "1080p HD", "streamUrl": "/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xhcdn.invalid%2F1080p.h264.mp4", "codec_rank": 3},
                {"height": 720, "label": "720p HD", "streamUrl": "/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xhcdn.invalid%2F720p.h264.mp4", "codec_rank": 3},
            ],
        }

    with (
        mock.patch.object(server, "get_content_safety_service", lambda: _PermissiveSafety()),
        mock.patch("src.server.connector_registry.find_connector_for_url", lambda u: auto_conn),
        mock.patch.object(server, "matches_direct_extractor_provider", lambda u: (False, None, None)),
        mock.patch.object(server, "matches_embed_player_provider", lambda u: (False, None, None)),
        mock.patch.object(server, "_resolve_video_portal_stream_fallback", _fake_xh_portal),
        mock.patch.object(server, "_resolve_window_initials_stream_fast", _fake_xh_initials),
    ):
        xh_res = asyncio.run(server.get_video_stream_qualities(url="https://xhamster.com/videos/demo-123", referer=None, _t="1"))
        xh_body = json.loads(xh_res.body)
        assert "h264.m3u8" in (xh_body["master_hls_url"] or "")
        assert xh_body["qualities"][0]["height"] == 1080

    # 3. _timeline_offline_resolve: auto upgrades 360p MP4 to compatible HLS; explicit 360p cap keeps 360p MP4
    async def _fake_xv_qualities(url=None, referer=None, _t=None):
        return server.Response(
            content=json.dumps({
                "is_hls": True,
                "master_hls_url": "/api/proxy-video-stream?url=https%3A%2F%2Fhls-cdn77.xvideos-cdn.com%2Fhls.m3u8",
                "qualities": [
                    {"height": 360, "label": "360p", "streamUrl": "/api/proxy-video-stream?url=https%3A%2F%2Fcdn.xvideos-cdn.com%2Fvideo_360p.mp4", "codec_rank": 3},
                ],
            }),
            media_type="application/json",
        )

    with mock.patch.object(server, "get_video_stream_qualities", _fake_xv_qualities):
        auto_pick = asyncio.run(server._timeline_offline_resolve("xv1", "https://www.xvideos.com/video.abc/clip", quality_mode="auto"))
        assert "hls.m3u8" in auto_pick["stream_url"]
        cap360_pick = asyncio.run(server._timeline_offline_resolve("xv1", "https://www.xvideos.com/video.abc/clip", preferred_height=360, quality_mode="cap"))
        assert "video_360p.mp4" in cap360_pick["stream_url"]

    # 4. _timeline_offline_resolve: supports 2K/4K direct MP4 (including HEVC) and upgrades 720p MP4 to HLS when 1080p is requested
    async def _fake_ep_4k_qualities(url=None, referer=None, _t=None):
        return server.Response(
            content=json.dumps({
                "is_hls": True,
                "master_hls_url": "/api/proxy-video-stream?url=https%3A%2F%2Fvid-s1.eporner.invalid%2Fhls.m3u8",
                "qualities": [
                    {"height": 2160, "label": "4K", "streamUrl": "/api/proxy-video-stream?url=https%3A%2F%2Fvid-s1.eporner.invalid%2F2160p_hevc.mp4", "vcodec": "hvc1"},
                    {"height": 1440, "label": "2K", "streamUrl": "/api/proxy-video-stream?url=https%3A%2F%2Fvid-s1.eporner.invalid%2F1440p_hevc.mp4", "vcodec": "hvc1"},
                    {"height": 720, "label": "720p", "streamUrl": "/api/proxy-video-stream?url=https%3A%2F%2Fvid-s1.eporner.invalid%2F720p_h264.mp4", "vcodec": "avc1"},
                ],
            }),
            media_type="application/json",
        )

    with mock.patch.object(server, "get_video_stream_qualities", _fake_ep_4k_qualities):
        pick_4k = asyncio.run(server._timeline_offline_resolve("ep1", "https://www.eporner.com/video-xyz/clip/", preferred_height=2160, quality_mode="cap"))
        assert "2160p_hevc.mp4" in pick_4k["stream_url"]
        pick_2k = asyncio.run(server._timeline_offline_resolve("ep1", "https://www.eporner.com/video-xyz/clip/", preferred_height=1440, quality_mode="cap"))
        assert "1440p_hevc.mp4" in pick_2k["stream_url"]
        pick_1080 = asyncio.run(server._timeline_offline_resolve("ep1", "https://www.eporner.com/video-xyz/clip/", preferred_height=1080, quality_mode="cap"))
        assert "hls.m3u8" in pick_1080["stream_url"]


def test_proxy_video_stream_preserves_range_on_reresolved_progressive_url(client):
    """When an expired progressive MP4 re-resolves to a fresh URL, Range header MUST be preserved."""
    captured_ranges: list[str | None] = []
    chunk = b"0123456789"

    class _FakeUpstream:
        def __init__(self, status_code: int, url: str, headers: dict, body: bytes = b""):
            self.status_code = status_code
            self.url = httpx.URL(url)
            self.headers = headers
            self.history = []
            self._body = body

        async def aiter_bytes(self, chunk_size=65536):
            if self._body:
                yield self._body

        async def aclose(self):
            return None

    class _FakePool:
        def __init__(self):
            self.calls = 0

        def build_request(self, method, url, headers=None):
            return httpx.Request(method, url, headers=headers)

        async def send(self, req, stream=True):
            self.calls += 1
            captured_ranges.append(req.headers.get("Range"))
            if self.calls == 1:
                return _FakeUpstream(403, str(req.url), {"content-type": "text/html"})
            return _FakeUpstream(
                206,
                str(req.url),
                {"content-type": "video/mp4", "content-range": "bytes 100-109/1000", "content-length": "10"},
                chunk,
            )

    async def _fake_re_resolve(target_page, target_height):
        return ("https://fresh-cdn.eporner.invalid/video_720p.mp4", None)

    with (
        mock.patch.object(server, "get_video_proxy_client", lambda: _FakePool()),
        mock.patch.object(server, "get_content_safety_service", lambda: _PermissiveSafety()),
        mock.patch.object(server, "_re_resolve_video_stream", _fake_re_resolve),
    ):
        resp = client.get(
            "/api/proxy-video-stream",
            params={
                "url": "https://old-cdn.eporner.invalid/video_720p.mp4",
                "referer": "https://www.eporner.com/video-abc/test/",
            },
            headers={"Range": "bytes=100-109"},
        )
    assert resp.status_code == 206
    assert resp.content == chunk
    assert captured_ranges == ["bytes=100-109", "bytes=100-109"]
