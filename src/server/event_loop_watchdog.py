"""Daemon watchdog that detects stalled asyncio event loops and captures tracebacks.

Each registered loop owns an exclusive ``threading.Event`` so pings across
multiple loops never collide and ``stop()`` can wake every waiting probe in
sub-millisecond time without emitting false ``[LOOP-STALL]`` alerts.
"""

from __future__ import annotations

import asyncio
import logging
import threading
import time
from typing import Any, Callable, Optional

logger = logging.getLogger(__name__)


def _default_dump_crash_traceback(loop_name: str = "") -> None:
    """Invoke ``dump_crash_traceback`` from ``src.server.server_log_buffer`` if available."""
    try:
        from src.server.server_log_buffer import dump_crash_traceback
    except Exception:
        return
    header = f"loop={loop_name}" if loop_name else None
    dump_crash_traceback(header=header)


class EventLoopWatchdog:
    """Monitors one or more ``asyncio`` event loops for responsiveness stalls."""

    def __init__(
        self,
        *,
        check_interval_s: float = 2.0,
        stall_threshold_s: float = 5.0,
        rate_limit_s: float = 30.0,
        max_dumps: int = 10,
        dump_fn: Optional[Callable[[], Any]] = None,
        thread_name: str = "imagex-loop-watchdog",
    ) -> None:
        self._check_interval_s = max(0.01, float(check_interval_s))
        self._stall_threshold_s = max(0.01, float(stall_threshold_s))
        self._rate_limit_s = max(0.0, float(rate_limit_s))
        self._max_dumps = max(0, int(max_dumps))
        self._custom_dump_fn: Optional[Callable[[], Any]] = dump_fn
        self._thread_name = thread_name

        self._lock = threading.Lock()
        self._loops: dict[str, tuple[asyncio.AbstractEventLoop, threading.Event]] = {}
        self._stop_event = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._dump_count = 0
        self._last_dump_ts: float = 0.0

    def register_loop(self, name: str, loop: asyncio.AbstractEventLoop) -> None:
        """Register *loop* under *name* with its own exclusive ping event."""
        with self._lock:
            self._loops[name] = (loop, threading.Event())

    def unregister_loop(self, name: str) -> None:
        """Remove *name* from monitoring and wake any probe waiting on its event."""
        with self._lock:
            entry = self._loops.pop(name, None)
        if entry is not None:
            _, ping_event = entry
            ping_event.set()

    def start(self) -> None:
        """Start the daemon watchdog thread if not already running."""
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._stop_event.clear()
            thread = threading.Thread(
                target=self._run,
                name=self._thread_name,
                daemon=True,
            )
            self._thread = thread
            thread.start()

    def stop(self, join_timeout: float = 2.0) -> None:
        """Signal shutdown, wake every registered ping event, and join the thread."""
        self._stop_event.set()
        with self._lock:
            ping_events = [ping_event for _, ping_event in self._loops.values()]
            thread = self._thread

        for ping_event in ping_events:
            ping_event.set()

        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=max(0.0, join_timeout))

        with self._lock:
            if self._thread is thread and (thread is None or not thread.is_alive()):
                self._thread = None

    def _run(self) -> None:
        while not self._stop_event.is_set():
            if self._stop_event.wait(timeout=self._check_interval_s):
                break

            probes: list[tuple[str, asyncio.AbstractEventLoop, threading.Event]] = []
            with self._lock:
                if self._stop_event.is_set():
                    break
                for loop_name, (loop, ping_event) in list(self._loops.items()):
                    ping_event.clear()
                    probes.append((loop_name, loop, ping_event))

            active_probes: list[tuple[str, threading.Event]] = []
            for loop_name, loop, ping_event in probes:
                if self._stop_event.is_set():
                    break
                try:
                    loop.call_soon_threadsafe(ping_event.set)
                    active_probes.append((loop_name, ping_event))
                except RuntimeError:
                    self.unregister_loop(loop_name)

            if self._stop_event.is_set() or not active_probes:
                continue

            deadline = time.monotonic() + self._stall_threshold_s
            for loop_name, ping_event in active_probes:
                if self._stop_event.is_set():
                    break
                remaining = max(0.0, deadline - time.monotonic())
                responded = ping_event.wait(timeout=remaining)
                if self._stop_event.is_set():
                    break
                if not responded:
                    self._handle_stall(loop_name)

    def _handle_stall(self, loop_name: str) -> None:
        now = time.monotonic()
        should_emit = False
        with self._lock:
            if (
                self._dump_count < self._max_dumps
                and (
                    self._last_dump_ts == 0.0
                    or (now - self._last_dump_ts) >= self._rate_limit_s
                )
            ):
                self._dump_count += 1
                self._last_dump_ts = now
                should_emit = True

        if not should_emit:
            return

        # 1) Dump traceback FIRST (no logging inside dump_fn).
        try:
            if self._custom_dump_fn is not None:
                self._custom_dump_fn()
            else:
                _default_dump_crash_traceback(loop_name)
        except Exception:
            pass

        # 2) Log outside any lock AFTER dump_fn() returns.
        logger.error(
            "[LOOP-STALL] loop=%s blocked_ms>=%d active_threads=%d",
            loop_name,
            int(self._stall_threshold_s * 1000),
            threading.active_count(),
        )


_watchdog_lock = threading.RLock()
_watchdog_singleton: Optional[EventLoopWatchdog] = None


def get_event_loop_watchdog() -> Optional[EventLoopWatchdog]:
    """Return the active singleton :class:`EventLoopWatchdog`, or ``None``."""
    with _watchdog_lock:
        return _watchdog_singleton


def start_event_loop_watchdog(
    main_loop: asyncio.AbstractEventLoop,
    *,
    main_loop_name: str = "main",
    check_interval_s: float = 2.0,
    stall_threshold_s: float = 5.0,
    rate_limit_s: float = 30.0,
    max_dumps: int = 10,
    dump_fn: Optional[Callable[[], Any]] = None,
) -> EventLoopWatchdog:
    """Create (or replace), register *main_loop*, and start the singleton watchdog."""
    global _watchdog_singleton
    with _watchdog_lock:
        if _watchdog_singleton is not None:
            _watchdog_singleton.stop()
        watchdog = EventLoopWatchdog(
            check_interval_s=check_interval_s,
            stall_threshold_s=stall_threshold_s,
            rate_limit_s=rate_limit_s,
            max_dumps=max_dumps,
            dump_fn=dump_fn,
        )
        watchdog.register_loop(main_loop_name, main_loop)
        watchdog.start()
        _watchdog_singleton = watchdog
        return watchdog


def stop_event_loop_watchdog(join_timeout: float = 2.0) -> None:
    """Stop and clear the singleton :class:`EventLoopWatchdog` if active."""
    global _watchdog_singleton
    with _watchdog_lock:
        watchdog = _watchdog_singleton
        _watchdog_singleton = None
    if watchdog is not None:
        watchdog.stop(join_timeout=join_timeout)


__all__ = [
    "EventLoopWatchdog",
    "get_event_loop_watchdog",
    "start_event_loop_watchdog",
    "stop_event_loop_watchdog",
]
