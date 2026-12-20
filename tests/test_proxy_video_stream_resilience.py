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
