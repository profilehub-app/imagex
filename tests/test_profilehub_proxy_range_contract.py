"""Actual legacy proxy function, AST-isolated: no app import/library/network."""
import asyncio
import logging
import re
from types import SimpleNamespace
from typing import Optional
import urllib.parse
from urllib.parse import urljoin

import httpcore
import httpx
import pytest
from fastapi import HTTPException, Query, Request, Response
from starlette.responses import StreamingResponse
from tests.test_local_data_safety import load_unit
from src.core.stream_identity import redirected_progressive_video
from src.server.content_safety_service import get_content_safety_service
from src.server.video_session_cache import clear_video_session_cache


@pytest.fixture(autouse=True)
def _clear_cache_between_tests():
    clear_video_session_cache()
    yield
    clear_video_session_cache()


class Upstream:
    def __init__(self, status=200, body=b'abcdefghijklmnopqrstuvwxyz', headers=None):
        self.status_code=status
        self.body=body
        self.headers=headers or {'content-type':'video/mp4','content-length':str(len(body))}
        self.closed=False

    async def aiter_bytes(self, chunk_size):
        yield self.body

    async def aread(self):
        return self.body

    async def aclose(self):
        self.closed=True


def isolated_proxy(upstream):
    calls=[]
    class Client:
        closed=False
        def build_request(self, method, url, headers):
            calls.append({'method':method,'url':url,'headers':headers})
            return object()
        async def send(self, request, stream):
            assert stream is True
            return upstream
        async def aclose(self):
            self.closed=True
    client=Client()
    namespace=dict(globals(),
        httpx=SimpleNamespace(AsyncClient=lambda **kwargs:client,Timeout=httpx.Timeout,ConnectTimeout=httpx.ConnectTimeout,ConnectError=httpx.ConnectError,ReadTimeout=httpx.ReadTimeout,TimeoutException=httpx.TimeoutException,NetworkError=httpx.NetworkError,HTTPError=httpx.HTTPError),
        httpcore=httpcore,
        get_content_safety_service=get_content_safety_service,
        _is_hls_url=load_unit('src/server/server.py','_is_hls_url',{}),
        split_mux_audio_url=lambda url:(url,None),
        _get_video_download_headers=lambda url,referer:{'Referer':referer},
        logger=logging.getLogger('proxy-range-test'))
    return load_unit('src/server/server.py','proxy_video_stream',namespace),client,calls


async def response(upstream, method='GET', range_header='bytes=10-15', url='https://cdn.invalid/clip.mp4'):
    endpoint,client,calls=isolated_proxy(upstream)
    headers=[(b'range',range_header.encode())] if range_header else []
    result=await endpoint(Request({'type':'http','method':method,'headers':headers}),
        url=url,referer='https://source.invalid/watch',download=False,filename=None,height=None)
    body=b''
    if hasattr(result,'body_iterator'):
        async for part in result.body_iterator: body+=part
    else: body=result.body
    return result,body,client,calls


@pytest.mark.asyncio
async def test_upstream_ignoring_range_stays_200_full_body_and_does_not_claim_seek_support():
    upstream=Upstream()
    result,body,client,calls=await response(upstream)
    assert result.status_code==200, 'A full body is not a fabricated partial response'
    assert 'content-range' not in result.headers
    assert 'accept-ranges' not in result.headers
    assert body==upstream.body
    assert calls[0]['headers']['Range']=='bytes=10-15'
    assert upstream.closed and client.closed


@pytest.mark.asyncio
async def test_real_partial_response_preserves_bytes_headers_and_closes_resources():
    upstream=Upstream(206,b'klmnop',{'content-type':'video/mp4','content-length':'6','content-range':'bytes 10-15/26','accept-ranges':'bytes'})
    result,body,client,_=await response(upstream)
    assert result.status_code==206 and body==b'klmnop'
    assert result.headers['content-range']=='bytes 10-15/26'
    assert result.headers['content-length']=='6'
    assert result.headers['accept-ranges']=='bytes'
    assert upstream.closed and client.closed


@pytest.mark.asyncio
async def test_head_probe_reports_full_length_without_inventing_partial_response():
    upstream=Upstream(206,b'a',{'content-type':'video/mp4','content-length':'1','content-range':'bytes 0-0/26'})
    result,body,client,calls=await response(upstream,method='HEAD',range_header=None)
    assert calls[0]['headers']['Range']=='bytes=0-0'
    assert result.status_code==200 and result.headers['content-length']=='26'
    assert 'content-range' not in result.headers and not body
    assert upstream.closed and client.closed


@pytest.mark.asyncio
async def test_unsatisfiable_range_stays_416_and_closes_without_false_length():
    upstream=Upstream(416,b'',{'content-range':'bytes */26','content-length':'0'})
    result,body,client,_=await response(upstream,range_header='bytes=99-100')
    assert result.status_code==416 and result.headers['content-range']=='bytes */26'
    assert not body and upstream.closed and client.closed


@pytest.mark.asyncio
async def test_hls_manifest_rewrite_remains_a_complete_200_response():
    upstream=Upstream(200,b'#EXTM3U\nsegment.ts',{'content-type':'application/vnd.apple.mpegurl','content-length':'18'})
    result,body,client,_=await response(upstream,range_header=None,url='https://cdn.invalid/master.m3u8')
    assert result.status_code==200
    assert b'/api/proxy-video-stream?url=' in body and b'segment.ts' in body
    assert 'content-range' not in result.headers
    assert upstream.closed and client.closed
