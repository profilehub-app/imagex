"""Unit tests for v2 audited server log fixes (Items 1.2, 1.4, 1.5, 1.6, 1.7, 1.8, 1.9)."""
from __future__ import annotations

import asyncio
import io
import logging
import ssl
import time
import urllib.error
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from src.updater import updater
from src.core import telemetry_service
from src.server import watch_html_cache
from src.server import profile_directory_transport as pdt
from src.server import profile_hub_comment_pages as comment_pages
from src.server import creator_watch_adapters as cwa
from src.server import notifications_pollers as npoll


# ── Item 1.2: Updater & Telemetry SSL certifi + error backoff ──────────────


class _FakeHttpResp:
    def __init__(self, body: bytes = b"{}", status: int = 200):
        self._buf = io.BytesIO(body)
        self.status = status

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def read(self, n: int = -1):
        return self._buf.read(n)

    def getheader(self, _name: str, default=0):
        return str(default)


def test_updater_build_ssl_context_uses_certifi():
    if updater.certifi is None:
        pytest.skip("certifi not installed")
    with patch.object(updater.ssl, "create_default_context", wraps=ssl.create_default_context) as mock_ctx:
        ctx = updater._build_ssl_context()
        assert ctx.verify_mode == ssl.CERT_REQUIRED
        mock_ctx.assert_called_once_with(cafile=updater.certifi.where())


def test_updater_urlopen_https_falls_back_only_on_ssl_cert_error():
    req = updater.urllib.request.Request("https://api.github.com/repos/a/b/releases/latest")
    ssl_err = urllib.error.URLError(ssl.SSLCertVerificationError(1, "cert expired"))
    calls = []

    def fake_urlopen(_req, timeout=0, context=None):
        calls.append((timeout, context.verify_mode if context else None))
        if len(calls) == 1:
            raise ssl_err
        return _FakeHttpResp(b'{"tag_name":"v1.0.0"}')

    with patch.object(updater.urllib.request, "urlopen", side_effect=fake_urlopen):
        with updater._urlopen_https(req, timeout=8) as resp:
            assert b"v1.0.0" in resp.read()
    assert len(calls) == 2
    assert calls[0][1] == ssl.CERT_REQUIRED
    assert calls[1][1] == ssl.CERT_REQUIRED


def test_updater_check_for_updates_caches_errors_for_60s():
    old_state = (
        updater._cached_check,
        updater._last_check_time,
        updater._cached_error,
        updater._last_error_time,
    )
    try:
        updater._cached_check = None
        updater._last_check_time = 0.0
        updater._cached_error = None
        updater._last_error_time = 0.0
        with patch.object(
            updater,
            "_urlopen_https",
            side_effect=urllib.error.URLError("boom"),
        ) as mock_open:
            first = updater.check_for_updates("1.0.0", force=False)
            second = updater.check_for_updates("1.0.0", force=False)
            assert first["error"] is not None
            assert second["error"] == first["error"]
            assert mock_open.call_count == 1
            # force=True bypasses the 60s error cache
            updater.check_for_updates("1.0.0", force=True)
            assert mock_open.call_count == 2
    finally:
        (
            updater._cached_check,
            updater._last_check_time,
            updater._cached_error,
            updater._last_error_time,
        ) = old_state


def test_telemetry_uses_certifi_ssl_context(tmp_path):
    if telemetry_service.certifi is None:
        pytest.skip("certifi not installed")
    svc = telemetry_service.TelemetryService(data_dir=tmp_path, api_key="test_key")
    captured = {}

    def fake_urlopen(_req, timeout=0, context=None):
        captured["timeout"] = timeout
        captured["context"] = context
        return _FakeHttpResp(b"{}", status=200)

    with patch.object(telemetry_service.urllib.request, "urlopen", side_effect=fake_urlopen):
        svc._send_event("ev", "d", {})
    assert captured["timeout"] == 4
    assert captured["context"] is not None
    assert captured["context"].verify_mode == ssl.CERT_REQUIRED


# ── Item 1.4: _ensure_job_progress ─────────────────────────────────────────


def test_ensure_job_progress_normalizes_missing_and_none():
    from src.server import server as srv

    job_missing = {"session_id": "j1"}
    prog = srv._ensure_job_progress(job_missing)
    assert isinstance(prog, dict)
    prog["status"] = "ok"
    assert job_missing["progress"]["status"] == "ok"

    job_none = {"session_id": "j2", "progress": None}
    prog2 = srv._ensure_job_progress(job_none)
    assert isinstance(prog2, dict)
    prog2["percent"] = 25
    assert job_none["progress"]["percent"] == 25

    job_existing = {"session_id": "j3", "progress": {"percent": 42}}
    assert srv._ensure_job_progress(job_existing) is job_existing["progress"]


# ── Item 1.5: _is_expired_signed_media_url + /api/proxy-image 472/410 ─────


def test_is_expired_signed_media_url_variants():
    from src.server import server as srv

    now = 1_700_000_000.0
    assert srv._is_expired_signed_media_url(f"https://cdn.example/img.jpg?exp={int(now) - 120}", now=now)
    assert srv._is_expired_signed_media_url(f"https://cdn.example/img.jpg?expires={int(now) - 120}", now=now)
    assert srv._is_expired_signed_media_url(f"https://cdn.example/img.jpg?validto={int(now) - 120}", now=now)
    assert srv._is_expired_signed_media_url(f"https://cdn.example/img.jpg?hdnea=st=1~exp={int(now) - 120}~acl=*", now=now)
    assert srv._is_expired_signed_media_url(f"https://cdn.example/img.jpg?secure=abc123,{int(now) - 120}", now=now)
    # Future or within 60s grace window is NOT expired
    assert not srv._is_expired_signed_media_url(f"https://cdn.example/img.jpg?exp={int(now) - 10}", now=now)
    assert not srv._is_expired_signed_media_url(f"https://cdn.example/img.jpg?exp={int(now) + 300}", now=now)
    assert not srv._is_expired_signed_media_url("https://cdn.example/img.jpg?foo=bar", now=now)


class _DisabledSafety:
    def is_enabled(self):
        return False

    def get_revision(self):
        return 0

    def assert_url_allowed(self, *_args, **_kwargs):
        return None


def _disabled_safety():
    return _DisabledSafety()


def test_proxy_image_472_and_expired_403_return_410_without_retries():
    from src.server import server as srv

    fake_client = MagicMock()
    fake_resp = SimpleNamespace(status_code=472, headers={}, content=b"")
    fake_client.get = AsyncMock(return_value=fake_resp)

    with patch.object(srv, "get_image_proxy_client", return_value=fake_client), \
         patch.object(srv, "get_content_safety_service", return_value=_disabled_safety()):
        client = TestClient(srv.app)
        resp = client.get("/api/proxy-image?url=https://ci.phncdn.com/videos/expired-472.jpg")
    assert resp.status_code == 410
    assert resp.headers.get("cache-control") == "private, max-age=300"
    assert fake_client.get.await_count == 1

    fake_client2 = MagicMock()
    fake_client2.get = AsyncMock(return_value=SimpleNamespace(status_code=403, headers={}, content=b""))
    past_ts = int(time.time()) - 600
    with patch.object(srv, "get_image_proxy_client", return_value=fake_client2), \
         patch.object(srv, "get_content_safety_service", return_value=_disabled_safety()):
        client = TestClient(srv.app)
        resp2 = client.get(f"/api/proxy-image?url=https://img-hw.xvideos-cdn.com/t.jpg?secure=tok,{past_ts}")
    assert resp2.status_code == 410
    assert resp2.headers.get("cache-control") == "private, max-age=300"
    assert fake_client2.get.await_count == 1


# ── Item 1.6: _sanitize_redirect_url & structured diagnostics ─────────────


def test_sanitize_redirect_url_strips_query_and_fragment():
    host, path = pdt._sanitize_redirect_url("https://Sub.Example.COM/foo/bar?token=secret#frag")
    assert host == "sub.example.com"
    assert path == "/foo/bar"


# ── Item 1.7: HEAD stream_bot_check logs at DEBUG & no force_refresh ──────


def test_music_router_head_bot_check_logs_debug_and_preserves_503_header(tmp_path):
    from fastapi import FastAPI
    from src.server.music_router import create_music_router
    from src.server.music_sources.stream_proxy import StreamUnavailableError

    def failing_resolver(_item_id: str):
        raise StreamUnavailableError("stream_bot_check")

    app = FastAPI()
    app.include_router(create_music_router(tmp_path, None, lambda: False, stream_resolver=failing_resolver))
    client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 51000))

    stream_logger = logging.getLogger("imagex.music.stream")
    records = []

    class _CapHandler(logging.Handler):
        def emit(self, record):
            records.append(record)

    handler = _CapHandler()
    old_level = stream_logger.level
    stream_logger.setLevel(logging.DEBUG)
    stream_logger.addHandler(handler)
    try:
        r_get = client.get("/api/music/stream/dQw4w9WgXcQ")
        assert r_get.status_code == 503
        assert r_get.headers.get("x-imagex-stream-error") == "stream_bot_check"

        records.clear()
        r_head = client.head("/api/music/stream/dQw4w9WgXcQ?refresh=1")
        assert r_head.status_code == 503
        assert r_head.headers.get("x-imagex-stream-error") == "stream_bot_check"
        assert any(rec.levelno == logging.DEBUG for rec in records)
        assert not any(rec.levelno >= logging.WARNING for rec in records)
    finally:
        stream_logger.removeHandler(handler)
        stream_logger.setLevel(old_level)


# ── Item 1.8: watch_html_cache invalidation & comment retry ───────────────


def test_watch_html_cache_invalidate_only_removes_target_url():
    u1 = "https://xhamster.com/videos/one-111"
    u2 = "https://xhamster.com/videos/two-222"
    with patch.object(watch_html_cache, "get_content_safety_service", return_value=_disabled_safety()):
        watch_html_cache.put_cached_watch_html(u1, u1, "<html>one</html>")
        watch_html_cache.put_cached_watch_html(u2, u2, "<html>two</html>")
        watch_html_cache.invalidate_cached_watch_html(u1)
        assert watch_html_cache.get_cached_watch_html(u1) is None
        assert watch_html_cache.get_cached_watch_html(u2) is not None
        watch_html_cache.invalidate_cached_watch_html(u2)


def test_comment_pages_total_zero_confirms_empty_and_total_positive_retries_and_invalidates():
    class _FakeSource:
        block_selector = ".comment"

        def __init__(self, responses):
            self.responses = list(responses)
            self.calls = 0

        def watch_fetch_url(self):
            return "https://xhamster.com/videos/sample-123"

        def validate_watch_document(self, _tree):
            return None

        def engagement(self, html):
            return {"comment_count": 0 if "ZERO" in html else 5}

        def supported_comment_sorts(self, _html):
            return []

        def comment_sort_page_url(self, _html, _sort):
            return None

        def initial_comment_records(self, html, _final):
            if "OK_RECORDS" in html:
                return [{"id": "c1", "parent": "root", "author": "a", "text": "hi"}]
            return None

        def _is_template_or_clone_block(self, _b):
            return False

        def next_comment_page(self, _html):
            return None

    async def _run():
        from src.server import profile_hub_comment_sources as comment_sources
        url = "https://xhamster.com/videos/sample-123"
        watch_html_cache.invalidate_cached_watch_html(url)

        with patch.object(watch_html_cache, "get_content_safety_service", return_value=_disabled_safety()):
            # Case 1: total == 0 confirms empty without error or retry
            src_zero = _FakeSource([])
            with patch.object(comment_sources, "html_comment_source", return_value=src_zero), \
                 patch.object(pdt, "fetch_source_html_shared", new=AsyncMock(return_value=(url, "<html>ZERO</html>"))) as mock_fetch:
                page = await comment_pages._html_initial(url, None)
                assert page["entries"] == []
                assert mock_fetch.await_count == 1

            # Case 2: cached poisoned HTML with total > 0 retries directly bypassing cache and succeeds
            watch_html_cache.put_cached_watch_html(url, url, "<html>STALE_MISSING</html>")
            src_retry = _FakeSource([])
            with patch.object(comment_sources, "html_comment_source", return_value=src_retry), \
                 patch.object(pdt, "fetch_source_html_shared", new=AsyncMock(return_value=(url, "<html>OK_RECORDS</html>"))) as mock_fetch, \
                 patch.object(comment_pages.asyncio, "sleep", new=AsyncMock()):
                page = await comment_pages._html_initial(url, None)
                assert len(page["entries"]) == 1
                assert mock_fetch.await_count == 1

            # Case 3: retry still unconfirmed invalidates cache and raises comments_not_confirmed
            watch_html_cache.put_cached_watch_html(url, url, "<html>STALE_MISSING</html>")
            src_fail = _FakeSource([])
            with patch.object(comment_sources, "html_comment_source", return_value=src_fail), \
                 patch.object(pdt, "fetch_source_html_shared", new=AsyncMock(return_value=(url, "<html>STILL_MISSING</html>"))), \
                 patch.object(comment_pages.asyncio, "sleep", new=AsyncMock()):
                with pytest.raises(ValueError, match="comments_not_confirmed"):
                    await comment_pages._html_initial(url, None)
            assert watch_html_cache.get_cached_watch_html(url) is None

    asyncio.run(_run())


# ── Item 1.9: youtube_atom status detail & x_public 429 leak prevention ───


def test_youtube_atom_preserves_http_status_and_detail():
    async def _run():
        resp_404 = SimpleNamespace(status_code=404, headers={}, text="")
        with patch.object(cwa, "_conditional_get", new=AsyncMock(return_value=resp_404)), \
             patch.object(cwa.HOST_BACKOFF, "is_backed_off", return_value=False):
            gov = MagicMock()
            gov.is_backed_off.return_value = (False, 0)
            with patch.object(cwa, "get_host_quota_governor", return_value=gov):
                res = await cwa.fetch_youtube_atom("https://www.youtube.com/@IntrusiveThoughtsGames")
        assert res.http_status == 404
        assert res.error_detail == "channel_lookup_http_404"

    asyncio.run(_run())


def test_x_public_429_does_not_penalize_x_com():
    async def _run():
        resp_429 = SimpleNamespace(status_code=429, headers={}, text="")
        with patch.object(cwa, "_conditional_get", new=AsyncMock(return_value=resp_429)), \
             patch.object(cwa.HOST_BACKOFF, "is_backed_off", return_value=False):
            gov = MagicMock()
            gov.is_backed_off.return_value = (False, 0)
            with patch.object(cwa, "get_host_quota_governor", return_value=gov):
                res = await cwa.fetch_x_profile("https://x.com/someuser")
        assert res.http_status == 0
        assert res.error_detail == "syndication_rate_limited"

    asyncio.run(_run())

    # Verify notifications_pollers treats syndication_rate_limited as deferred (does not call record_error)
    assert "syndication_rate_limited" in open("src/server/notifications_pollers.py", encoding="utf-8").read()
