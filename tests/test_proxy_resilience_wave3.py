import asyncio
import os
import tempfile
import unittest.mock as mock

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.server import server, timeline_omni_service


def _make_dummy_request(method: str = "GET", headers: dict[str, str] | None = None):
    raw_headers = [(k.lower().encode("latin-1"), v.encode("latin-1")) for k, v in (headers or {}).items()]
    scope = {
        "type": "http",
        "method": method,
        "path": "/api/test",
        "headers": raw_headers,
        "query_string": b"",
    }
    from starlette.requests import Request
    return Request(scope)


def test_server_imports_mimetypes_and_prewarm_guard_arity() -> None:
    import ast
    from pathlib import Path

    src = Path("src/server/server.py").read_text(encoding="utf-8")
    tree = ast.parse(src)
    has_top_mimetypes = any(
        isinstance(node, ast.Import) and any(alias.name == "mimetypes" for alias in node.names)
        for node in tree.body
    )
    assert has_top_mimetypes, "mimetypes must be imported at top level of server.py"

    # Every call to is_valid_image_response in server.py must pass 3 arguments (status, content_type, body)
    bad_calls: list[int] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "is_valid_image_response":
            if len(node.args) + len(node.keywords) != 3:
                bad_calls.append(node.lineno)
    assert not bad_calls, f"is_valid_image_response called with wrong arity at lines: {bad_calls}"


def test_serve_local_video_file_with_range_mime_etag_and_if_range() -> None:
    payload = b"0123456789ABCDEF" * 4
    with tempfile.NamedTemporaryFile(suffix=".webm", delete=False) as tf:
        tf.write(payload)
        path = tf.name
    try:
        req_head = _make_dummy_request("HEAD", {"Range": "bytes=0-3"})
        res_head = server._serve_local_video_file_with_range(req_head, path, {})
        assert res_head.status_code == 206
        assert res_head.headers["content-type"] == "video/webm"
        assert res_head.headers["content-range"] == f"bytes 0-3/{len(payload)}"
        assert res_head.headers["content-length"] == "4"
        assert res_head.headers.get("etag")
        assert res_head.headers.get("last-modified")

        # Invalid If-Range forces full 200 instead of 206
        req_mismatch = _make_dummy_request("GET", {"Range": "bytes=4-7", "If-Range": '"stale-etag"'})
        res_mismatch = server._serve_local_video_file_with_range(req_mismatch, path, {})
        assert res_mismatch.status_code == 200

        # Out-of-bounds HEAD returns 416 with Content-Range
        req_416 = _make_dummy_request("HEAD", {"Range": "bytes=99999-"})
        res_416 = server._serve_local_video_file_with_range(req_416, path, {})
        assert res_416.status_code == 416
        assert res_416.headers["content-range"] == f"bytes */{len(payload)}"
    finally:
        os.unlink(path)


def test_stream_x_video_identity_headers_and_416_content_range() -> None:
    seen_headers: list[dict[str, str]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen_headers.append(dict(request.headers))
        if request.headers.get("range") == "bytes=999-":
            return httpx.Response(
                416,
                headers={"Content-Range": "bytes */100"},
            )
        return httpx.Response(
            206,
            content=b"ABCD",
            headers={
                "Content-Type": "video/mp4",
                "Content-Length": "4",
                "Content-Range": "bytes 0-3/100",
                "Accept-Ranges": "bytes",
                "ETag": '"x-etag"',
                "Last-Modified": "Sat, 09 May 2026 21:19:49 GMT",
            },
        )

    transport = httpx.MockTransport(handler)
    app = FastAPI()

    @app.get("/x")
    async def x_ep(request=None):
        return None

    async def _run() -> None:
        mock_client = httpx.AsyncClient(transport=transport, follow_redirects=False)
        with mock.patch.object(timeline_omni_service, "_get_x_video_client", return_value=mock_client):
            # Good 206 with If-Range and Accept-Encoding: identity
            req_ok = _make_dummy_request("GET", {"Range": "bytes=0-3", "If-Range": '"x-etag"'})
            resp_ok = await timeline_omni_service.stream_x_video(
                req_ok,
                "https://video.twimg.com/ext_tw_video/1/pu/vid/sample.mp4",
            )
            assert resp_ok.status_code == 206
            assert resp_ok.headers.get("etag") == '"x-etag"'
            assert resp_ok.headers.get("last-modified") == "Sat, 09 May 2026 21:19:49 GMT"
            assert resp_ok.headers.get("accept-ranges") == "bytes"
            assert seen_headers[0].get("accept-encoding") == "identity"
            assert seen_headers[0].get("if-range") == '"x-etag"'
            # Drain body iterator if streaming response
            if hasattr(resp_ok, "body_iterator"):
                chunks = [c async for c in resp_ok.body_iterator]
                assert b"".join(chunks) == b"ABCD"

            # 416 preserves Content-Range
            req_416 = _make_dummy_request("GET", {"Range": "bytes=999-"})
            resp_416 = await timeline_omni_service.stream_x_video(
                req_416,
                "https://video.twimg.com/ext_tw_video/1/pu/vid/sample.mp4",
            )
            assert resp_416.status_code == 416
            assert resp_416.headers.get("content-range") == "bytes */100"

        await mock_client.aclose()

    asyncio.run(_run())


def test_cloud_basic_auth_exempts_x_video_stream() -> None:
    from pathlib import Path

    src = Path("src/server/server.py").read_text(encoding="utf-8")
    assert '"/api/profile-hub/timeline/x-video-stream"' in src


def test_etag_matches_weak_lists_and_wildcard() -> None:
    assert server._etag_matches('"abc"', '"abc"') is True
    assert server._etag_matches('W/"abc"', '"abc"') is True
    assert server._etag_matches('"x", W/"abc", "y"', '"abc"') is True
    assert server._etag_matches('*', '"abc"') is True
    assert server._etag_matches('"other"', '"abc"') is False
    assert server._etag_matches(None, '"abc"') is False


def test_video_session_cache_persists_etag_and_last_modified() -> None:
    from src.server.video_session_cache import VideoSessionCache

    cache = VideoSessionCache()
    stored = cache.put(
        "https://cdn.example.com/clip.mp4",
        "bytes=0-3",
        status_code=206,
        content_type="video/mp4",
        content_range="bytes 0-3/16",
        accept_ranges="bytes",
        body_bytes=b"ABCD",
        final_url="https://cdn.example.com/clip.mp4",
        etag='"vid-v1"',
        last_modified="Sat, 09 May 2026 21:19:49 GMT",
    )
    assert stored is True
    entry = cache.get("https://cdn.example.com/clip.mp4", "bytes=0-3")
    assert entry is not None
    assert entry.etag == '"vid-v1"'
    assert entry.last_modified == "Sat, 09 May 2026 21:19:49 GMT"
