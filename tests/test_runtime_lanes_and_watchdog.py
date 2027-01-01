"""Tests for Fase 1 & Fase 4: multi-lane pools, cross-loop HostPriorityGate,
BackgroundEventLoop, EventLoopWatchdog (main + bg), crash log rotation, and CoW albums.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import logging
from pathlib import Path
import threading
import time
from types import MappingProxyType

import pytest

from src.server import event_loop_watchdog as wd_mod
from src.server import profile_directory_transport as pdt
from src.server import runtime_lanes as lanes
from src.server import server_log_buffer as log_buf


def test_bulkhead_pool_isolation():
    """Saturating watch_pool and disk_io_pool must not delay video_pool or music_pool."""
    blocker = threading.Event()
    try:
        watch_futs = [lanes.get_watch_pool().submit(blocker.wait, 2.0) for _ in range(4)]
        disk_futs = [lanes.get_disk_io_pool().submit(blocker.wait, 2.0) for _ in range(4)]
        time.sleep(0.05)

        t0 = time.monotonic()
        v_res = lanes.get_video_pool().submit(lambda: "video_ok").result(timeout=1.0)
        m_res = lanes.get_music_pool().submit(lambda: "music_ok").result(timeout=1.0)
        elapsed_ms = (time.monotonic() - t0) * 1000.0

        assert v_res == "video_ok"
        assert m_res == "music_ok"
        assert elapsed_ms < 250.0
    finally:
        blocker.set()
        for f in watch_futs + disk_futs:
            f.result(timeout=2.0)
        lanes.shutdown_runtime_lanes(disk_wait_timeout=1.0)


def test_host_priority_gate_cross_loop_and_cooldown_expiry():
    """high() on Loop A blocks low() on Loop B, and low() wakes automatically when cooldown expires."""
    gate = pdt.HostPriorityGate(cooldown_seconds=0.12)
    host = "https://example.test/media/123"
    high_entered = threading.Event()
    release_high = threading.Event()
    low_result: dict[str, object] = {}

    bg = lanes.BackgroundEventLoop(thread_name="test-gate-bg")
    bg_loop = bg.start()
    try:
        async def _run_high():
            async with gate.high(host):
                high_entered.set()
                while not release_high.is_set():
                    await asyncio.sleep(0.01)

        async def _run_low():
            t0 = time.monotonic()
            async with gate.low(host, max_wait=2.0) as acquired:
                low_result["acquired"] = acquired
                low_result["elapsed"] = time.monotonic() - t0

        high_fut = asyncio.run_coroutine_threadsafe(_run_high(), bg_loop)
        assert high_entered.wait(timeout=2.0)

        async def _main():
            low_task = asyncio.create_task(_run_low())
            await asyncio.sleep(0.05)
            assert "acquired" not in low_result
            release_high.set()
            await asyncio.wait_for(low_task, timeout=2.0)

        asyncio.run(_main())
        high_fut.result(timeout=2.0)
        assert low_result["acquired"] is True
        assert float(low_result["elapsed"]) >= 0.14
    finally:
        bg.stop(timeout=2.0)


def test_host_priority_gate_cancel_and_weakkey_inflight():
    """Cancelled low() waiter removes itself cleanly; _inflight_source_reads uses WeakKeyDictionary."""
    gate = pdt.HostPriorityGate(cooldown_seconds=0.0)
    host = "https://example.test/cancel"

    async def _run():
        async with gate.high(host):
            async def _waiter():
                async with gate.low(host, max_wait=5.0):
                    return True

            t = asyncio.create_task(_waiter())
            await asyncio.sleep(0.03)
            t.cancel()
            with pytest.raises(asyncio.CancelledError):
                await t
            state = gate._hosts.get("example.test")
            assert state is not None
            assert len(state.waiters) == 0

    asyncio.run(_run())
    assert hasattr(pdt._inflight_source_reads, "data")  # WeakKeyDictionary


def test_background_event_loop_run_and_http_client_close():
    """BackgroundEventLoop runs coroutines via run_on_bg_loop and closes registered HTTP clients on its own loop."""
    closed_on_loop: list[asyncio.AbstractEventLoop] = []

    class _DummyClient:
        async def aclose(self):
            closed_on_loop.append(asyncio.get_running_loop())

    bg = lanes.get_background_event_loop()
    bg_loop = bg.start()
    try:
        async def _register_and_echo():
            lanes.register_loop_http_client(_DummyClient())
            return asyncio.get_running_loop()

        async def _caller():
            loop_used = await lanes.run_on_bg_loop(_register_and_echo(), timeout=2.0)
            assert loop_used is bg_loop

        asyncio.run(_caller())
    finally:
        bg.stop(timeout=3.0)

    assert len(closed_on_loop) == 1
    assert closed_on_loop[0] is bg_loop


def test_watchdog_dual_loop_stall_and_instant_stop(tmp_path: Path, caplog):
    """Watchdog detects stalls, dumps crash traceback before logging [LOOP-STALL], and stops immediately."""
    crash_file = tmp_path / "imagex_crash.log"
    log_buf.close_crash_log()
    opened = log_buf.setup_crash_logging(crash_file, max_bytes=128)
    assert opened == crash_file

    dump_events: list[str] = []

    def _tracked_dump():
        ok = log_buf.dump_crash_traceback(header="test-stall")
        dump_events.append(f"dump:{ok}")

    bg = lanes.BackgroundEventLoop(thread_name="test-wd-bg")
    bg_loop = bg.start()
    wd = wd_mod.EventLoopWatchdog(
        check_interval_s=0.05,
        stall_threshold_s=0.12,
        rate_limit_s=30.0,
        max_dumps=2,
        dump_fn=_tracked_dump,
    )
    try:
        wd.register_loop("bg", bg_loop)
        wd.start()

        # Block bg_loop for 0.30s to trigger stall detection
        async def _stall():
            time.sleep(0.30)

        with caplog.at_level(logging.ERROR):
            fut = bg.submit(_stall())
            fut.result(timeout=2.0)
            time.sleep(0.08)

        assert dump_events == ["dump:True"]
        assert "[LOOP-STALL]" in caplog.text
        assert crash_file.exists() and crash_file.stat().st_size > 0

        # Instant stop should complete well under stall_threshold_s
        t0 = time.monotonic()
        wd.stop(join_timeout=1.0)
        assert (time.monotonic() - t0) < 0.5
    finally:
        wd.stop(join_timeout=1.0)
        bg.stop(timeout=2.0)
        log_buf.close_crash_log()


def test_crash_log_rotation_above_threshold(tmp_path: Path):
    """setup_crash_logging rotates imagex_crash.log to .1 when exceeding max_bytes."""
    crash_file = tmp_path / "imagex_crash.log"
    crash_file.write_text("X" * 256, encoding="utf-8")
    log_buf.close_crash_log()
    try:
        opened = log_buf.setup_crash_logging(crash_file, max_bytes=100)
        assert opened == crash_file
        backup = tmp_path / "imagex_crash.log.1"
        assert backup.exists()
        assert backup.read_text(encoding="utf-8") == "X" * 256
    finally:
        log_buf.close_crash_log()


def test_albums_cow_snapshot_immutability():
    """get_albums_snapshot returns a read-only MappingProxyType."""
    from src.server import server as srv

    snap = srv.get_albums_snapshot()
    assert isinstance(snap, MappingProxyType)
    with pytest.raises(TypeError):
        snap["injected"] = None  # type: ignore[index]


def test_mark_albums_disk_dirty_resets_mtime():
    """mark_albums_disk_dirty must invalidate _last_albums_dir_mtime so fast NTFS restores reload."""
    from src.server import server as srv

    with srv._albums_disk_lock:
        srv._last_albums_dir_mtime = 123456.0
        srv._albums_disk_dirty = False
    srv.mark_albums_disk_dirty()
    with srv._albums_disk_lock:
        assert srv._albums_disk_dirty is True
        assert srv._last_albums_dir_mtime == 0.0


def test_notifications_service_prunes_closed_loop_sse_subscribers(tmp_path: Path):
    """_broadcast_sse must prune subscribers bound to closed loops without AttributeError."""
    from src.server.notifications_service import NotificationsService

    svc = NotificationsService(tmp_path / "notif_prune.sqlite3")
    closed_loop = asyncio.new_event_loop()
    closed_q: asyncio.Queue[dict] = asyncio.Queue(maxsize=4)
    closed_loop.close()

    with svc._lock:
        svc._sse_subscribers.append((closed_loop, closed_q))

    svc._broadcast_sse("test_event", {"ok": True})
    with svc._lock:
        assert all(q is not closed_q for _, q in svc._sse_subscribers)


def test_notifications_scheduler_fast_start_stop_on_bg_loop(tmp_path: Path):
    """NotificationsScheduler handles immediate stop() after start() without spawning stray loops."""
    from src.server.notifications_pollers import NotificationsScheduler
    from src.server.notifications_service import NotificationsService

    svc = NotificationsService(tmp_path / "notif_sched.sqlite3")
    scheduler = NotificationsScheduler(svc, current_version="0.0.0-test")

    async def _run():
        scheduler.start()
        await scheduler.stop()
        assert scheduler._started is False
        assert scheduler._loop is None
        assert scheduler._tasks == []

    try:
        asyncio.run(_run())
    finally:
        lanes.stop_background_event_loop(timeout=2.0)
