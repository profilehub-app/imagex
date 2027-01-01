"""Dedicated thread-pool lanes, per-loop HTTP client registry, and background event loop.

This module isolates workloads into dedicated ``ThreadPoolExecutor`` lanes so slow
media or disk operations never starve unrelated handlers, tracks active disk writes
for graceful shutdown, ensures ``httpx.AsyncClient`` instances are closed on their
owning event loop, and manages a dedicated daemon ``BackgroundEventLoop``.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import logging
import threading
import time
import weakref
from typing import Any, Callable, Coroutine, Optional, TypeVar

try:
    from typing import ParamSpec
except ImportError:  # Python < 3.10
    from typing_extensions import ParamSpec

logger = logging.getLogger(__name__)

T = TypeVar("T")
P = ParamSpec("P")

# ---------------------------------------------------------------------------
# Dedicated ThreadPoolExecutor lanes
# ---------------------------------------------------------------------------

_VIDEO_POOL_WORKERS = 6
_MUSIC_POOL_WORKERS = 6
_WATCH_POOL_WORKERS = 4
_DISK_IO_POOL_WORKERS = 4


class _DiskPoolState:
    """Tracks in-flight disk writes for a single ``disk_io_pool`` lifecycle."""

    def __init__(self, executor: concurrent.futures.ThreadPoolExecutor) -> None:
        self.executor = executor
        self._cond = threading.Condition()
        self._active_writes = 0

    def increment(self) -> None:
        with self._cond:
            self._active_writes += 1

    def decrement(self) -> None:
        with self._cond:
            if self._active_writes > 0:
                self._active_writes -= 1
            if self._active_writes == 0:
                self._cond.notify_all()

    @property
    def active_writes(self) -> int:
        with self._cond:
            return self._active_writes

    def wait_for_idle(self, timeout: float) -> bool:
        """Wait until active writes drop to zero or *timeout* seconds elapse."""
        deadline = time.monotonic() + max(0.0, timeout)
        with self._cond:
            while self._active_writes > 0:
                remaining = deadline - time.monotonic()
                if remaining <= 0.0:
                    return False
                self._cond.wait(timeout=remaining)
            return True


_pools_lock = threading.RLock()
_video_pool: Optional[concurrent.futures.ThreadPoolExecutor] = None
_music_pool: Optional[concurrent.futures.ThreadPoolExecutor] = None
_watch_pool: Optional[concurrent.futures.ThreadPoolExecutor] = None
_disk_pool_state: Optional[_DiskPoolState] = None


def get_video_pool() -> concurrent.futures.ThreadPoolExecutor:
    """Return the lazily initialized video lane executor."""
    global _video_pool
    with _pools_lock:
        if _video_pool is None:
            _video_pool = concurrent.futures.ThreadPoolExecutor(
                max_workers=_VIDEO_POOL_WORKERS,
                thread_name_prefix="imagex-lane-video",
            )
        return _video_pool


def get_music_pool() -> concurrent.futures.ThreadPoolExecutor:
    """Return the lazily initialized music lane executor."""
    global _music_pool
    with _pools_lock:
        if _music_pool is None:
            _music_pool = concurrent.futures.ThreadPoolExecutor(
                max_workers=_MUSIC_POOL_WORKERS,
                thread_name_prefix="imagex-lane-music",
            )
        return _music_pool


def get_watch_pool() -> concurrent.futures.ThreadPoolExecutor:
    """Return the lazily initialized watch lane executor."""
    global _watch_pool
    with _pools_lock:
        if _watch_pool is None:
            _watch_pool = concurrent.futures.ThreadPoolExecutor(
                max_workers=_WATCH_POOL_WORKERS,
                thread_name_prefix="imagex-lane-watch",
            )
        return _watch_pool


def _get_disk_pool_state() -> _DiskPoolState:
    global _disk_pool_state
    with _pools_lock:
        if _disk_pool_state is None:
            executor = concurrent.futures.ThreadPoolExecutor(
                max_workers=_DISK_IO_POOL_WORKERS,
                thread_name_prefix="imagex-lane-disk",
            )
            _disk_pool_state = _DiskPoolState(executor)
        return _disk_pool_state


def get_disk_io_pool() -> concurrent.futures.ThreadPoolExecutor:
    """Return the lazily initialized disk I/O lane executor."""
    return _get_disk_pool_state().executor


def get_active_disk_writes() -> int:
    """Return the number of currently tracked in-flight disk writes."""
    with _pools_lock:
        state = _disk_pool_state
    if state is None:
        return 0
    return state.active_writes


def submit_disk_write(
    fn: Callable[P, T],
    *args: P.args,
    **kwargs: P.kwargs,
) -> concurrent.futures.Future[T]:
    """Submit a write task to ``disk_io_pool`` with active-write tracking."""
    state = _get_disk_pool_state()
    state.increment()

    def _run_tracked() -> T:
        try:
            return fn(*args, **kwargs)
        finally:
            state.decrement()

    try:
        return state.executor.submit(_run_tracked)
    except Exception:
        state.decrement()
        raise


def shutdown_runtime_lanes(disk_wait_timeout: float = 3.0) -> None:
    """Shut down all lane pools cleanly and reset singletons for reinitialization.

    Waits up to *disk_wait_timeout* seconds for active writes submitted via
    :func:`submit_disk_write` to finish before tearing down ``disk_io_pool``.
    The ``video``, ``music``, and ``watch`` pools are shut down immediately with
    ``wait=False, cancel_futures=True``.
    """
    global _video_pool, _music_pool, _watch_pool, _disk_pool_state

    with _pools_lock:
        video_pool = _video_pool
        music_pool = _music_pool
        watch_pool = _watch_pool
        disk_state = _disk_pool_state
        _video_pool = None
        _music_pool = None
        _watch_pool = None
        _disk_pool_state = None

    for name, pool in (
        ("video", video_pool),
        ("music", music_pool),
        ("watch", watch_pool),
    ):
        if pool is None:
            continue
        try:
            pool.shutdown(wait=False, cancel_futures=True)
        except Exception:
            logger.exception("Failed shutting down runtime lane pool=%s", name)

    if disk_state is not None:
        idle = disk_state.wait_for_idle(disk_wait_timeout)
        if not idle:
            logger.warning(
                "Disk I/O lane shutdown timeout after %.2fs with %d active write(s)",
                disk_wait_timeout,
                disk_state.active_writes,
            )
        try:
            disk_state.executor.shutdown(wait=idle, cancel_futures=not idle)
        except Exception:
            logger.exception("Failed shutting down runtime lane pool=disk")


# ---------------------------------------------------------------------------
# Per-loop HTTP client registry
# ---------------------------------------------------------------------------

_http_clients_lock = threading.Lock()
_loop_http_clients: weakref.WeakKeyDictionary[
    asyncio.AbstractEventLoop, list[Any]
] = weakref.WeakKeyDictionary()


def register_loop_http_client(
    client: Any,
    loop: Optional[asyncio.AbstractEventLoop] = None,
) -> Any:
    """Register an async HTTP client (e.g. ``httpx.AsyncClient``) with its owning loop."""
    target_loop = loop if loop is not None else asyncio.get_running_loop()
    with _http_clients_lock:
        clients = _loop_http_clients.get(target_loop)
        if clients is None:
            clients = []
            _loop_http_clients[target_loop] = clients
        if not any(existing is client for existing in clients):
            clients.append(client)
    return client


async def _close_clients_sequence(clients: list[Any], timeout: float) -> None:
    deadline = time.monotonic() + max(0.0, timeout)
    for client in clients:
        remaining = deadline - time.monotonic()
        if remaining <= 0.0:
            logger.warning(
                "Timed out closing loop HTTP clients; skipping remaining client=%r",
                client,
            )
            break
        aclose = getattr(client, "aclose", None)
        if aclose is None:
            continue
        try:
            await asyncio.wait_for(aclose(), timeout=remaining)
        except asyncio.TimeoutError:
            logger.warning("Timed out closing HTTP client=%r", client)
        except Exception:
            logger.exception("Error closing HTTP client=%r", client)


async def close_loop_http_clients(
    loop: Optional[asyncio.AbstractEventLoop] = None,
    timeout: float = 3.0,
) -> None:
    """Close all registered async HTTP clients on their owning event loop."""
    running_loop = asyncio.get_running_loop()
    target_loop = loop if loop is not None else running_loop

    with _http_clients_lock:
        clients = _loop_http_clients.pop(target_loop, None)

    if not clients:
        return

    if target_loop is running_loop:
        await _close_clients_sequence(clients, timeout=timeout)
        return

    if target_loop.is_closed():
        logger.warning(
            "Cannot close %d HTTP client(s): owning loop is already closed",
            len(clients),
        )
        return

    try:
        future = asyncio.run_coroutine_threadsafe(
            _close_clients_sequence(clients, timeout=timeout),
            target_loop,
        )
    except RuntimeError:
        logger.warning(
            "Cannot close %d HTTP client(s): owning loop is not accepting work",
            len(clients),
        )
        return

    try:
        await asyncio.wait_for(asyncio.wrap_future(future), timeout=timeout)
    except asyncio.TimeoutError:
        future.cancel()
        logger.warning("Timed out closing HTTP clients on owning loop")


# ---------------------------------------------------------------------------
# Dedicated background event loop
# ---------------------------------------------------------------------------


class BackgroundEventLoop:
    """Manages a dedicated daemon thread running its own ``asyncio`` event loop."""

    def __init__(self, thread_name: str = "imagex-bg-loop") -> None:
        self._thread_name = thread_name
        self._lock = threading.RLock()
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._thread: Optional[threading.Thread] = None
        self._ready = threading.Event()
        self._startup_error: Optional[BaseException] = None

    @property
    def loop(self) -> Optional[asyncio.AbstractEventLoop]:
        """Return the currently running background loop, if any."""
        with self._lock:
            return self._loop

    def is_running(self) -> bool:
        """Return ``True`` if the background thread and loop are active."""
        with self._lock:
            return (
                self._thread is not None
                and self._thread.is_alive()
                and self._loop is not None
                and not self._loop.is_closed()
            )

    def start(self) -> asyncio.AbstractEventLoop:
        """Start the background event loop thread if not already running."""
        with self._lock:
            if (
                self._thread is not None
                and self._thread.is_alive()
                and self._loop is not None
                and not self._loop.is_closed()
            ):
                return self._loop

            self._ready.clear()
            self._startup_error = None
            thread = threading.Thread(
                target=self._run_loop,
                name=self._thread_name,
                daemon=True,
            )
            self._thread = thread
            thread.start()

        if not self._ready.wait(timeout=5.0):
            raise RuntimeError(f"Timed out starting {self._thread_name}")

        with self._lock:
            if self._startup_error is not None:
                raise RuntimeError(
                    f"Failed starting {self._thread_name}"
                ) from self._startup_error
            if self._loop is None:
                raise RuntimeError(f"{self._thread_name} failed to create event loop")
            return self._loop

    def _run_loop(self) -> None:
        loop: Optional[asyncio.AbstractEventLoop] = None
        try:
            loop = asyncio.new_event_loop()
            asyncio.set_event_loop(loop)
            with self._lock:
                self._loop = loop
            loop.call_soon(self._ready.set)
            loop.run_forever()
        except BaseException as exc:
            with self._lock:
                self._startup_error = exc
            self._ready.set()
            logger.exception("Background event loop thread crashed")
        finally:
            if loop is not None and not loop.is_closed():
                try:
                    loop.close()
                except Exception:
                    logger.exception("Error closing background event loop")
            with self._lock:
                if self._loop is loop:
                    self._loop = None

    def submit(
        self, coro: Coroutine[Any, Any, T]
    ) -> concurrent.futures.Future[T]:
        """Schedule *coro* on the background event loop and return its Future."""
        loop = self.start()
        return asyncio.run_coroutine_threadsafe(coro, loop)

    def stop(self, timeout: float = 5.0) -> None:
        """Cancel pending tasks, close loop HTTP clients, stop and join the thread."""
        deadline = time.monotonic() + max(0.0, timeout)

        with self._lock:
            loop = self._loop
            thread = self._thread

        if loop is None and thread is None:
            return

        if loop is not None and not loop.is_closed() and loop.is_running():
            cleanup_timeout = min(3.0, max(0.1, deadline - time.monotonic()))
            try:
                cleanup_future = asyncio.run_coroutine_threadsafe(
                    self._cleanup_on_loop(loop, timeout=cleanup_timeout),
                    loop,
                )
                cleanup_future.result(timeout=cleanup_timeout)
            except concurrent.futures.TimeoutError:
                logger.warning(
                    "%s cleanup timed out after %.2fs",
                    self._thread_name,
                    cleanup_timeout,
                )
            except RuntimeError:
                pass
            except Exception:
                logger.exception("Error during %s cleanup", self._thread_name)

            try:
                loop.call_soon_threadsafe(loop.stop)
            except RuntimeError:
                pass

        if thread is not None and thread is not threading.current_thread():
            join_timeout = max(0.0, deadline - time.monotonic())
            thread.join(timeout=join_timeout)
            if thread.is_alive():
                logger.warning(
                    "%s thread did not exit within %.2fs",
                    self._thread_name,
                    timeout,
                )

        if loop is not None and not loop.is_closed():
            if thread is None or not thread.is_alive():
                try:
                    loop.close()
                except Exception:
                    logger.exception("Error closing %s loop", self._thread_name)

        with self._lock:
            if self._thread is thread and (thread is None or not thread.is_alive()):
                self._thread = None
                if self._loop is loop:
                    self._loop = None

    @staticmethod
    async def _cleanup_on_loop(
        loop: asyncio.AbstractEventLoop,
        timeout: float,
    ) -> None:
        deadline = time.monotonic() + max(0.0, timeout)
        current = asyncio.current_task(loop)
        pending = [
            task
            for task in asyncio.all_tasks(loop)
            if task is not current and not task.done()
        ]
        for task in pending:
            task.cancel()

        if pending:
            wait_budget = max(0.05, deadline - time.monotonic())
            try:
                await asyncio.wait_for(
                    asyncio.gather(*pending, return_exceptions=True),
                    timeout=wait_budget,
                )
            except asyncio.TimeoutError:
                logger.warning(
                    "Timed out cancelling %d pending background task(s)",
                    len(pending),
                )

        http_budget = min(3.0, max(0.05, deadline - time.monotonic()))
        await close_loop_http_clients(loop, timeout=http_budget)


_bg_lock = threading.RLock()
_bg_loop_singleton: Optional[BackgroundEventLoop] = None


def get_background_event_loop() -> BackgroundEventLoop:
    """Return the singleton :class:`BackgroundEventLoop` instance."""
    global _bg_loop_singleton
    with _bg_lock:
        if _bg_loop_singleton is None:
            _bg_loop_singleton = BackgroundEventLoop()
        return _bg_loop_singleton


def start_background_event_loop() -> asyncio.AbstractEventLoop:
    """Start and return the singleton background ``asyncio`` event loop."""
    return get_background_event_loop().start()


def stop_background_event_loop(timeout: float = 5.0) -> None:
    """Stop the singleton background event loop if it has been created."""
    with _bg_lock:
        instance = _bg_loop_singleton
    if instance is not None:
        instance.stop(timeout=timeout)


async def run_on_bg_loop(
    coro: Coroutine[Any, Any, T],
    *,
    timeout: float = 5.0,
) -> T:
    """Run *coro* on the background event loop without blocking the caller loop.

    Never calls ``Future.result()`` synchronously; awaits ``asyncio.wrap_future``
    bounded by ``asyncio.wait_for``.
    """
    bg = get_background_event_loop()
    future = bg.submit(coro)
    try:
        return await asyncio.wait_for(asyncio.wrap_future(future), timeout=timeout)
    except (asyncio.TimeoutError, asyncio.CancelledError):
        future.cancel()
        raise


__all__ = [
    "BackgroundEventLoop",
    "close_loop_http_clients",
    "get_active_disk_writes",
    "get_background_event_loop",
    "get_disk_io_pool",
    "get_music_pool",
    "get_video_pool",
    "get_watch_pool",
    "register_loop_http_client",
    "run_on_bg_loop",
    "shutdown_runtime_lanes",
    "start_background_event_loop",
    "stop_background_event_loop",
    "submit_disk_write",
]
