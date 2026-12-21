"""Unit tests for proxy_video_stream resilience and timeout recovery."""
import asyncio
import ast
import logging
import os
import re
import time
import hashlib
import urllib
import urllib.parse
from types import SimpleNamespace
from typing import Optional
import httpx
import httpcore
import pytest
from fastapi import HTTPException, Query, Request, Response
from starlette.responses import StreamingResponse
from tests.test_local_data_safety import load_unit
from src.core.stream_identity import redirected_progressive_video
from src.server.content_safety_service import get_content_safety_service
from tests.test_local_data_safety import ROOT


def test_proxy_exception_dependency_is_imported_by_server():
    # Isolated endpoint tests inject globals; check the production binding too.
    tree = ast.parse((ROOT / 'src/server/server.py').read_text(encoding='utf-8'))
    assert any(isinstance(node, ast.Import) and any(
        alias.name == 'httpcore' and alias.asname in (None, 'httpcore')
        for alias in node.names) for node in tree.body)


class MockUpstream:
    def __init__(self, status=200, body=b"video_bytes", headers=None):
        self.status_code = status
        self.body = body
        self.headers = headers or {"content-type": "video/mp4", "content-length": str(len(body))}
        self.closed = False

    async def aiter_bytes(self, chunk_size=65536):
        yield self.body

    async def aclose(self):
        self.closed = True


def make_isolated_proxy(send_impl, re_resolve_impl=None, extract_info_impl=None):
    class Client:
        def __init__(self):
            self.closed = False

        def build_request(self, method, url, headers):
            return {"method": method, "url": url, "headers": headers}

        async def send(self, request, stream=True):
            return await send_impl(request, stream)

        async def aclose(self):
            self.closed = True

    client = Client()
    dummy_extract = extract_info_impl or (lambda url, ref: (None, None, None, None))
    async def no_resolution(page, height):
        return None, None
    async def no_best_resolution(video_id, page):
        return None
    dummy_resolve = re_resolve_impl or no_resolution

    namespace = dict(
        globals(),
        os=os,
        re=re,
        time=time,
        hashlib=hashlib,
        urllib=urllib,
        Query=Query,
        Request=Request,
        Response=Response,
        StreamingResponse=StreamingResponse,
        HTTPException=HTTPException,
        httpx=SimpleNamespace(
            AsyncClient=lambda **kwargs: client,
            Timeout=httpx.Timeout,
            ConnectTimeout=httpx.ConnectTimeout,
            ConnectError=httpx.ConnectError,
            ReadTimeout=httpx.ReadTimeout,
            PoolTimeout=httpx.PoolTimeout,
            RemoteProtocolError=httpx.RemoteProtocolError,
            ReadError=httpx.ReadError,
            TimeoutException=httpx.TimeoutException,
            NetworkError=httpx.NetworkError,
            HTTPError=httpx.HTTPError,
        ),
        httpcore=httpcore,
        get_content_safety_service=get_content_safety_service,
        _is_hls_url=load_unit("src/server/server.py", "_is_hls_url", {}),
        split_mux_audio_url=lambda url: (url, None),
        _get_video_download_headers=lambda url, referer: {"Referer": referer},
        _extract_video_info_from_url_or_albums=dummy_extract,
        _re_resolve_video_stream=dummy_resolve,
        _resolve_best_video_stream=no_best_resolution,
        logger=logging.getLogger("proxy-resilience-test"),
    )
    return load_unit("src/server/server.py", "proxy_video_stream", namespace), client


def test_persistent_connection_timeout_retries_and_closes_without_starting_backend():
    attempts = []
    async def timeout(request, stream):
        attempts.append(request)
        raise httpx.ConnectTimeout('source timed out')
    async def no_wait(_seconds):
        pass
    endpoint, client = make_isolated_proxy(timeout)
    endpoint.__globals__['asyncio'] = SimpleNamespace(sleep=no_wait, TimeoutError=asyncio.TimeoutError,
                                                       CancelledError=asyncio.CancelledError)
    request = Request({'type':'http', 'method':'GET', 'headers':[]})
    coroutine = endpoint(request, url='https://cdn.test/video.mp4', referer='https://source.test/watch',
                         download=False, filename=None, height=None)
    with pytest.raises(HTTPException) as error:
        coroutine.send(None)
    assert len(attempts) == 2
    assert error.value.status_code == 504
    assert client.closed


@pytest.mark.asyncio
async def test_proxy_video_stream_retries_on_transient_connect_timeout():
    """Verify that proxy_video_stream retries when upstream CDN times out on the first attempt."""
    attempts = 0
    upstream = MockUpstream(200, b"video_data")

    async def send_with_retry(request, stream):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise httpx.ConnectTimeout("")
        return upstream

    endpoint, client = make_isolated_proxy(send_with_retry)
    req = Request({"type": "http", "method": "GET", "headers": []})
    resp = await endpoint(req, url="https://cdn.test/video.mp4", referer="https://source.test/page", download=False, filename=None, height=None)

    assert attempts == 2, "Expected client.send to retry after initial ConnectTimeout"
    assert resp.status_code == 200
    assert client.closed is False


@pytest.mark.asyncio
async def test_proxy_video_stream_raises_504_on_persistent_timeout_with_detail():
    """Verify that proxy_video_stream raises 504 Gateway Timeout (not 500 with empty detail)."""
    async def always_timeout(request, stream):
        raise httpx.ConnectTimeout("")

    endpoint, client = make_isolated_proxy(always_timeout)
    req = Request({"type": "http", "method": "GET", "headers": []})

    with pytest.raises(HTTPException) as exc_info:
        await endpoint(req, url="https://cdn.test/video.mp4", referer="https://source.test/page", download=False, filename=None, height=None)

    assert exc_info.value.status_code == 504, f"Expected 504 Gateway Timeout, got {exc_info.value.status_code}"
    assert "timeout" in exc_info.value.detail.lower()
    assert len(exc_info.value.detail.strip()) > 0, "Detail must not be empty string"


@pytest.mark.asyncio
async def test_proxy_video_stream_re_resolves_when_cdn_times_out():
    """Verify that when the original CDN link fails to connect, proxy_video_stream attempts re-resolution."""
    calls = []
    upstream = MockUpstream(200, b"fresh_video_data")

    async def mock_send(request, stream):
        calls.append(request["url"])
        if request["url"] == "https://cdn.test/expired.mp4":
            raise httpx.ConnectTimeout("")
        return upstream

    async def mock_re_resolve(target_page, target_height):
        return "https://cdn.test/fresh_renewed.mp4", {"formats": []}

    def mock_extract(url, referer):
        return "https://source.test/video-page", 720, None, None

    endpoint, client = make_isolated_proxy(
        send_impl=mock_send,
        re_resolve_impl=mock_re_resolve,
        extract_info_impl=mock_extract,
    )
    req = Request({"type": "http", "method": "GET", "headers": []})
    resp = await endpoint(
        req,
        url="https://cdn.test/expired.mp4",
        referer="https://source.test/video-page",
        download=False,
        filename=None,
        height=720,
    )

    assert resp.status_code == 200
    assert "https://cdn.test/fresh_renewed.mp4" in calls
    assert calls[0] == "https://cdn.test/expired.mp4"


def _make_redirect_response(status_code: int, final_url: str, content_type: str = "video/mp4"):
    return SimpleNamespace(
        status_code=status_code,
        history=[SimpleNamespace(status_code=302)],
        url=final_url,
        headers={"content-type": content_type},
    )


def test_redirected_progressive_video_allows_cdn_edge_redirect_preserving_asset_path():
    requested = "https://video-h.cdn-a.example/key=1/030/603/948/720p.h264.mp4"
    edge = "https://ip107311891.cdn-b.example/key=2/ssd5/030/603/948/720p.h264.mp4"
    source_page = "https://portal.example/videos/sample-video-clip-abc123"

    assert redirected_progressive_video(_make_redirect_response(200, edge), requested, source_page) is False
    assert redirected_progressive_video(_make_redirect_response(206, edge), requested, source_page) is False


def test_redirected_progressive_video_allows_same_root_domain_and_high_entropy_filename():
    source_page = "https://portal.example/videos/sample-video-clip-abc123"

    # Same root domain (edge1.cdn.example -> edge2.cdn.example)
    assert redirected_progressive_video(
        _make_redirect_response(200, "https://edge2.cdn.example/b/720p.mp4"),
        "https://edge1.cdn.example/a/720p.mp4",
        source_page,
    ) is False

    # High-entropy asset filename stem (>= 16 chars)
    assert redirected_progressive_video(
        _make_redirect_response(200, "https://cdn-b.example/alt/9f86d081884c7d659a2feaa0c55ad015.mp4"),
        "https://cdn-a.example/orig/9f86d081884c7d659a2feaa0c55ad015.mp4",
        source_page,
    ) is False


def test_redirected_progressive_video_still_flags_different_asset_and_416_cross_host():
    requested = "https://cdn-a.example/030/603/948/720p.h264.mp4"
    source_page = "https://portal.example/videos/sample-video-clip-abc123"

    assert redirected_progressive_video(
        _make_redirect_response(200, "https://static.other.example/fallback/expired.mp4"),
        requested,
        source_page,
    ) is True
    assert redirected_progressive_video(
        _make_redirect_response(416, "https://ip107311891.cdn-b.example/key=2/ssd5/030/603/948/720p.h264.mp4"),
        requested,
        source_page,
    ) is True


@pytest.mark.asyncio
async def test_proxy_video_stream_streams_200_on_cdn_edge_redirect_without_re_resolve():
    requested = "https://video-h.cdn-a.example/key=1/030/603/948/720p.h264.mp4"
    edge = "https://ip107311891.cdn-b.example/key=2/ssd5/030/603/948/720p.h264.mp4"
    source_page = "https://portal.example/videos/sample-video-clip-abc123"
    upstream = MockUpstream(200, b"valid_mp4_bytes")
    upstream.history = [SimpleNamespace(status_code=302)]
    upstream.url = edge
    re_resolve_called = False

    async def mock_send(request, stream):
        return upstream

    async def mock_re_resolve(page, height):
        nonlocal re_resolve_called
        re_resolve_called = True
        return None, None

    endpoint, _client = make_isolated_proxy(
        send_impl=mock_send,
        re_resolve_impl=mock_re_resolve,
        extract_info_impl=lambda u, r: (source_page, 720, None, None),
    )
    req = Request({"type": "http", "method": "GET", "headers": []})
    resp = await endpoint(
        req,
        url=requested,
        referer=source_page,
        download=False,
        filename=None,
        height=720,
    )

    body = b""
    async for chunk in resp.body_iterator:
        body += chunk

    assert resp.status_code == 200
    assert body == b"valid_mp4_bytes"
    assert re_resolve_called is False
    assert upstream.closed is True
