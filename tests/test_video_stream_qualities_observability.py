"""Tests for Fase 2: /api/video-stream-qualities deadline budget, single-flight safety,
semaphore release without over-release, orphan yt-dlp exceptions, leader cancel rejoin limit,
SafeModeBlockedError waiter propagation, and [STREAM-ERR] structured observability.
"""

from __future__ import annotations

import asyncio
import json
import logging
from pathlib import Path
import threading
import time

import pytest

from src.server import server as srv
from src.server import server_log_buffer as log_buf
from src.server.content_safety_service import SafeModeBlockedError


def test_format_stream_err_note_scrubs_secrets_and_strips_query():
    raw = (
        "Failed fetching https://cdn.example.test/video.mp4?token=SECRET123&sig=ABC "
        "and /api/proxy-video-stream?url=https://private.test/item?sig=XYZ "
        "authorization: Bearer MYSECRET " + ("x" * 300)
    )
    note = srv._format_stream_err_note(raw)
    assert "SECRET123" not in note
    assert "MYSECRET" not in note
    assert "XYZ" not in note
    assert "?token=" not in note
    assert "?url=" not in note
    assert len(note) <= 200


def test_structured_tag_regex_matches_stream_err_and_loop_stall():
    assert log_buf._STRUCTURED_TAG_RE.search("[STREAM-ERR] outcome=resolution_timeout")
    assert log_buf._STRUCTURED_TAG_RE.search("[LOOP-STALL] loop=main blocked_ms>=5000")
    assert log_buf._STRUCTURED_TAG_RE.search("[CRASH-LOG] failed_to_open_or_rotate")


def test_stream_qualities_deadline_constant_below_client_timeout():
    assert srv.STREAM_QUALITIES_DEADLINE_S == 22.0
    assert srv.STREAM_QUALITIES_DEADLINE_S < 28.0


def test_stream_qualities_no_target_page_logs_stream_err(tmp_path: Path, caplog):
    """Unresolvable non-HTTP target_page logs [STREAM-ERR] outcome=no_target_page."""
    log_file = tmp_path / "imagex_server.log"
    fh = log_buf.create_rotating_file_handler(log_file)
    assert fh is not None
    srv.logger.addHandler(fh)
    try:
        with caplog.at_level(logging.WARNING):
            resp = asyncio.run(
                srv.get_video_stream_qualities(url="not-a-valid-url", referer=None, _t=None)
            )
        assert resp.status_code == 200
        assert "[STREAM-ERR] outcome=no_target_page" in caplog.text
        fh.flush()
        content = log_file.read_text(encoding="utf-8")
        assert "[STREAM-ERR] outcome=no_target_page" in content
    finally:
        srv.logger.removeHandler(fh)
        fh.close()


class _AllowAllSafety:
    def __init__(self, *, enabled: bool = False, block_on_assert: bool = False) -> None:
        self._enabled = enabled
        self._block_on_assert = block_on_assert

    def is_enabled(self) -> bool:
        return self._enabled

    def get_revision(self) -> int:
        return 1

    def assert_url_allowed(self, _url: str, **_kwargs) -> None:
        if self._block_on_assert:
            raise SafeModeBlockedError("safe_mode_blocked_test")

    def assert_ytdlp_info_allowed(self, _info: dict, **_kwargs) -> None:
        if self._block_on_assert:
            raise SafeModeBlockedError("safe_mode_blocked_test")


def _reset_qualities_state(monkeypatch):
    cache = {}
    inflight = {}
    monkeypatch.setitem(srv.__dict__, "_qualities_cache", cache)
    monkeypatch.setitem(srv.__dict__, "_qualities_inflight", inflight)
    monkeypatch.setattr(srv, "matches_embed_player_provider", lambda _u: (False, None, None))
    monkeypatch.setattr(srv, "_get_video_download_headers", lambda _u, _r: {})
    monkeypatch.setattr(srv, "_build_ytdlp_opts", lambda *_a, **_k: {})
    monkeypatch.setattr(srv, "get_content_safety_service", lambda: _AllowAllSafety())
    return cache, inflight


def test_stream_qualities_sem_timeout_no_over_release_and_orphan_exception(monkeypatch, caplog):
    """(a) Semaphore timeout keeps value intact (no over-release) and orphan yt-dlp exception
    is consumed inside _safe_release without emitting 'Future exception was never retrieved'.
    """
    import yt_dlp

    _reset_qualities_state(monkeypatch)
    monkeypatch.setattr(srv, "STREAM_QUALITIES_DEADLINE_S", 2.5)
    monkeypatch.setattr(srv, "_resolve_video_portal_stream_fallback", _async_return_none)
    monkeypatch.setattr(srv, "_resolve_window_initials_stream_fast", _async_return_none)

    unhandled_loop_errors: list[dict] = []

    async def _run():
        loop = asyncio.get_running_loop()
        loop.set_exception_handler(lambda _lp, ctx: unhandled_loop_errors.append(ctx))

        # Part 1: semaphore saturated -> sem_timeout with ZERO over-release.
        sem = asyncio.Semaphore(4)
        for _ in range(4):
            await sem.acquire()
        monkeypatch.setattr(srv, "_get_stream_extract_semaphore", lambda: sem)

        with caplog.at_level(logging.WARNING):
            resp_sem = await srv.get_video_stream_qualities(
                url="https://example.test/watch/sem-sat", referer=None, _t=None
            )
        payload_sem = json.loads(resp_sem.body.decode("utf-8"))
        assert payload_sem["diagnostic"] == {"stage": "resolution", "code": "resolution_timeout"}
        assert sem._value == 0  # All 4 slots remain held; zero over-release.
        assert "[STREAM-ERR] outcome=sem_timeout" in caplog.text
        assert "notes=sem_timeout" in caplog.text
        for _ in range(4):
            sem.release()
        assert sem._value == 4

        # Part 2: orphan yt-dlp thread finishes AFTER timeout and raises -> slot released once,
        # exception consumed by _safe_release.
        started = threading.Event()
        release_thread = threading.Event()

        class _OrphanErrorYdl:
            def __init__(self, _opts):
                pass

            def __enter__(self):
                return self

            def __exit__(self, *_exc):
                return False

            def extract_info(self, _url, download=False):
                started.set()
                release_thread.wait(timeout=3.0)
                raise RuntimeError("orphan ytdlp boom token=LEAKME")

        monkeypatch.setattr(yt_dlp, "YoutubeDL", _OrphanErrorYdl)
        monkeypatch.setattr(srv, "STREAM_QUALITIES_DEADLINE_S", 2.15)
        caplog.clear()
        with caplog.at_level(logging.WARNING):
            resp_orphan = await srv.get_video_stream_qualities(
                url="https://example.test/watch/orphan-err", referer=None, _t=None
            )
        payload_orphan = json.loads(resp_orphan.body.decode("utf-8"))
        assert payload_orphan["diagnostic"] == {"stage": "resolution", "code": "resolution_timeout"}
        assert started.is_set()
        # While orphan thread is still blocked, the slot MUST remain held.
        assert sem._value == 3
        release_thread.set()
        for _ in range(40):
            if sem._value == 4:
                break
            await asyncio.sleep(0.05)
        await asyncio.sleep(0.05)
        assert sem._value == 4
        assert "LEAKME" not in caplog.text

    asyncio.run(_run())
    assert unhandled_loop_errors == []


def test_stream_qualities_leader_cancel_three_waiters_single_rejoin(monkeypatch, caplog):
    """(b) Cancelling the inflight leader with 3 waiters logs outcome=client_cancelled,
    triggers at most 1 leader rejoin (2 coalesced), leaves inflight_map empty, and returns zero None.
    """
    _, inflight = _reset_qualities_state(monkeypatch)
    monkeypatch.setattr(srv, "STREAM_QUALITIES_DEADLINE_S", 10.0)
    monkeypatch.setattr(srv, "_resolve_window_initials_stream_fast", _async_return_none)

    call_count = 0
    leader_entered = asyncio.Event()
    second_leader_entered = asyncio.Event()

    async def _controlled_portal(target_page, timeout=3.0, bypass_cache=False):
        nonlocal call_count
        call_count += 1
        my_call = call_count
        if my_call == 1:
            leader_entered.set()
            await asyncio.sleep(10.0)
        second_leader_entered.set()
        await asyncio.sleep(0.08)
        return {
            "is_hls": True,
            "master_hls_url": "/api/proxy-video-stream?url=https%3A%2F%2Fcdn.example.test%2Fmaster.m3u8",
            "target_page": target_page,
            "qualities": [{"height": 720, "label": "720p", "stream_url": "/api/proxy-video-stream?url=https%3A%2F%2Fcdn.example.test%2F720.m3u8"}],
        }

    monkeypatch.setattr(srv, "_resolve_video_portal_stream_fallback", _controlled_portal)

    async def _run():
        url = "https://example.test/watch/leader-cancel"
        with caplog.at_level(logging.WARNING):
            leader = asyncio.create_task(srv.get_video_stream_qualities(url=url, referer=None, _t=None))
            await asyncio.wait_for(leader_entered.wait(), timeout=2.0)

            waiters = [
                asyncio.create_task(srv.get_video_stream_qualities(url=url, referer=None, _t=None))
                for _ in range(3)
            ]
            await asyncio.sleep(0.05)
            leader.cancel()
            with pytest.raises(asyncio.CancelledError):
                await leader

            await asyncio.wait_for(second_leader_entered.wait(), timeout=2.0)
            results = await asyncio.wait_for(asyncio.gather(*waiters), timeout=5.0)

        assert len(results) == 3
        for resp in results:
            assert resp is not None
            body = json.loads(resp.body.decode("utf-8"))
            assert body.get("master_hls_url") is not None
        assert call_count == 2  # 1 cancelled leader + exactly 1 rejoined leader (other 2 coalesced).
        assert inflight == {}
        assert "[STREAM-ERR] outcome=client_cancelled" in caplog.text

    asyncio.run(_run())


def test_stream_qualities_safe_mode_blocked_with_waiter_no_unretrieved_exc(monkeypatch):
    """(c) SafeModeBlockedError propagates to both leader and waiter without Future exception warnings."""
    _, inflight = _reset_qualities_state(monkeypatch)
    monkeypatch.setattr(srv, "STREAM_QUALITIES_DEADLINE_S", 10.0)
    monkeypatch.setattr(srv, "_resolve_window_initials_stream_fast", _async_return_none)

    entered = asyncio.Event()
    unhandled_loop_errors: list[dict] = []

    async def _slow_safe_mode_portal(_target_page, timeout=3.0, bypass_cache=False):
        entered.set()
        await asyncio.sleep(0.10)
        raise SafeModeBlockedError("blocked_by_policy")

    monkeypatch.setattr(srv, "_resolve_video_portal_stream_fallback", _slow_safe_mode_portal)

    async def _run():
        loop = asyncio.get_running_loop()
        loop.set_exception_handler(lambda _lp, ctx: unhandled_loop_errors.append(ctx))

        url = "https://example.test/watch/safe-mode-waiter"
        # Single request (0 waiters)
        with pytest.raises(SafeModeBlockedError):
            await srv.get_video_stream_qualities(url=url, referer=None, _t=None)
        assert inflight == {}

        # Leader + 1 waiter coalesced
        entered.clear()
        leader = asyncio.create_task(srv.get_video_stream_qualities(url=url, referer=None, _t=None))
        await asyncio.wait_for(entered.wait(), timeout=2.0)
        waiter = asyncio.create_task(srv.get_video_stream_qualities(url=url, referer=None, _t=None))
        await asyncio.sleep(0.03)

        outcomes = await asyncio.gather(leader, waiter, return_exceptions=True)
        assert len(outcomes) == 2
        assert isinstance(outcomes[0], SafeModeBlockedError)
        assert isinstance(outcomes[1], SafeModeBlockedError)
        assert inflight == {}
        await asyncio.sleep(0.05)

    asyncio.run(_run())
    assert unhandled_loop_errors == []


def test_stream_qualities_redacts_host_under_safe_mode_and_logs_no_formats(monkeypatch, caplog):
    """Logs host=[redacted] when Safe Mode is enabled and emits outcome=no_formats."""
    import yt_dlp

    _reset_qualities_state(monkeypatch)
    monkeypatch.setattr(srv, "get_content_safety_service", lambda: _AllowAllSafety(enabled=True))
    monkeypatch.setattr(srv, "_resolve_video_portal_stream_fallback", _async_return_none)
    monkeypatch.setattr(srv, "_resolve_window_initials_stream_fast", _async_return_none)

    class _EmptyYdl:
        def __init__(self, _opts):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

        def extract_info(self, _url, download=False):
            return {"formats": []}

    monkeypatch.setattr(yt_dlp, "YoutubeDL", _EmptyYdl)

    async def _run():
        with caplog.at_level(logging.WARNING):
            resp = await srv.get_video_stream_qualities(
                url="https://sensitive.example.test/watch/empty", referer=None, _t=None
            )
        body = json.loads(resp.body.decode("utf-8"))
        assert body["diagnostic"] == {"stage": "resolution", "code": "no_formats"}
        assert "[STREAM-ERR] outcome=no_formats" in caplog.text
        assert "host=[redacted]" in caplog.text
        assert "sensitive.example.test" not in caplog.text

    asyncio.run(_run())


async def _async_return_none(*_args, **_kwargs):
    return None
