"""Bounded HTTPS listing transport with DNS validation and pinned connections."""
from __future__ import annotations

import asyncio
import collections
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
import ipaddress
import logging
import random
import socket
import ssl
import threading
import time
from typing import AsyncIterator, Literal
import weakref
import zlib
from urllib.parse import urljoin, urlsplit

import certifi
import httpcore

from .profile_directory_manifest import DirectoryAdapter

logger = logging.getLogger(__name__)


def _sanitize_redirect_url(raw_url: str) -> tuple[str, str]:
    """Return (host, path) with query string and fragment stripped for safe logging."""
    try:
        parts = urlsplit(str(raw_url or ""))
        return (parts.hostname or "").lower(), (parts.path or "/")
    except ValueError as exc:
        logger.debug("[DirectoryTransport] Failed to sanitize redirect URL: %s", exc)
        return "", ""

MAX_HTML_BYTES = 4 * 1024 * 1024
MAX_REDIRECTS = 6
REQUEST_TIMEOUT = 25
DNS_TIMEOUT = 5
MAX_CHALLENGE_ATTEMPTS = 3
_FAILED_IP_TTL_SECONDS = 120.0
_RETRYABLE_FETCH_CODES = frozenset({
    "directory_timeout",
    "directory_connection_failed",
    "directory_upstream_error",
    "directory_dns_unavailable",
})
_failed_ips_lock = threading.Lock()
_failed_ips: dict[tuple[str, int], float] = {}
_inflight_reads_lock = threading.Lock()
_inflight_source_reads: weakref.WeakKeyDictionary[
    asyncio.AbstractEventLoop, dict[tuple[str, str], "_SharedRead"]
] = weakref.WeakKeyDictionary()


def clear_source_html_cache() -> None:
    """Drop in-flight shared source reads and failed-IP demotion entries (for tests)."""
    with _inflight_reads_lock:
        _inflight_source_reads.clear()
    with _failed_ips_lock:
        _failed_ips.clear()


def _default_public_ssl_context() -> ssl.SSLContext:
    # Prefer the maintained certifi root bundle (needed on Windows where older
    # Schannel stores miss intermediate chains such as ISRG Root X1), while
    # keeping system trust roots loaded and full certificate verification on.
    context = ssl.create_default_context(cafile=certifi.where())
    context.load_default_certs()
    return context


def _mark_ip_failed(address: str, port: int) -> None:
    now = time.monotonic()
    with _failed_ips_lock:
        for key, exp in list(_failed_ips.items()):
            if exp <= now:
                _failed_ips.pop(key, None)
        _failed_ips[(address, port)] = now + _FAILED_IP_TTL_SECONDS


def _clear_ip_failed(address: str, port: int) -> None:
    with _failed_ips_lock:
        _failed_ips.pop((address, port), None)


def _order_addresses_healthy_first(addresses: list[str], port: int) -> list[str]:
    now = time.monotonic()
    healthy: list[str] = []
    demoted: list[str] = []
    expired_keys: list[tuple[str, int]] = []
    with _failed_ips_lock:
        failed_snapshot = dict(_failed_ips)
    for addr in addresses:
        exp = failed_snapshot.get((addr, port))
        if exp and exp > now:
            demoted.append(addr)
        else:
            if exp is not None:
                expired_keys.append((addr, port))
            healthy.append(addr)
    if expired_keys:
        with _failed_ips_lock:
            for key in expired_keys:
                exp_now = _failed_ips.get(key)
                if exp_now is not None and exp_now <= now:
                    _failed_ips.pop(key, None)
    return healthy + demoted


class DirectoryFetchError(Exception):
    def __init__(self, code: str, *, status: int = 502, retry_after: str | None = None):
        super().__init__(code)
        self.code = code
        self.status = status
        self.retry_after = retry_after


async def resolve_public_addresses(host: str, port: int) -> list[str]:
    try:
        records = await asyncio.wait_for(
            asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM),
            timeout=DNS_TIMEOUT,
        )
    except (OSError, asyncio.TimeoutError) as exc:
        raise DirectoryFetchError("directory_dns_unavailable", status=503) from exc
    addresses = list(dict.fromkeys(record[4][0] for record in records))
    if not addresses:
        raise DirectoryFetchError("directory_dns_unavailable", status=503)
    for raw in addresses:
        try:
            address = ipaddress.ip_address(raw)
        except ValueError as exc:
            raise DirectoryFetchError("unsafe_directory_address", status=400) from exc
        mapped = getattr(address, "ipv4_mapped", None)
        effective = mapped or address
        if (not effective.is_global or effective.is_multicast or effective.is_reserved
                or getattr(address, "sixtofour", None) or getattr(address, "teredo", None)):
            raise DirectoryFetchError("unsafe_directory_address", status=400)
    return _order_addresses_healthy_first(addresses, port)


class _TrackingAsyncStream(httpcore.AsyncNetworkStream):
    """Demote an IP if post-TCP TLS handshake stalls or fails on it."""

    def __init__(self, inner: httpcore.AsyncNetworkStream, address: str, port: int):
        self._inner = inner
        self._address = address
        self._port = port

    async def start_tls(self, ssl_context, server_hostname=None, timeout=None):
        try:
            tls_stream = await self._inner.start_tls(
                ssl_context, server_hostname=server_hostname, timeout=timeout
            )
            _clear_ip_failed(self._address, self._port)
            return tls_stream
        except (
            httpcore.ConnectError,
            httpcore.ConnectTimeout,
            httpcore.TimeoutException,
            ssl.SSLError,
            TimeoutError,
            OSError,
        ):
            _mark_ip_failed(self._address, self._port)
            raise

    async def read(self, max_bytes, timeout=None):
        return await self._inner.read(max_bytes, timeout=timeout)

    async def write(self, buffer, timeout=None):
        return await self._inner.write(buffer, timeout=timeout)

    async def aclose(self):
        return await self._inner.aclose()

    def get_extra_info(self, info):
        return self._inner.get_extra_info(info)

    def __getattr__(self, name):
        return getattr(self._inner, name)


class PublicNetworkBackend(httpcore.AsyncNetworkBackend):
    """Pin the validated IP at connect time; httpcore preserves origin TLS SNI."""
    def __init__(self):
        self.backend = httpcore.AnyIOBackend()

    async def connect_tcp(self, host, port, timeout=None, local_address=None, socket_options=None):
        if port != 443:
            raise DirectoryFetchError("unsafe_directory_port", status=400)
        addresses = await resolve_public_addresses(host, port)
        last_error = None
        for address in addresses:
            try:
                # Connecting to the numeric address prevents a second DNS lookup
                # from changing the destination after validation (DNS rebinding).
                connect_timeout = min(timeout, 6.0) if timeout is not None else 6.0
                stream = await self.backend.connect_tcp(address, port, connect_timeout, local_address, socket_options)
                _clear_ip_failed(address, port)
                return _TrackingAsyncStream(stream, address, port)
            except (httpcore.ConnectError, httpcore.ConnectTimeout, OSError) as exc:
                _mark_ip_failed(address, port)
                last_error = exc
        raise DirectoryFetchError("directory_connection_failed", status=503) from last_error

    async def sleep(self, seconds):
        await asyncio.sleep(seconds)


def directory_pool(*, ssl_context: ssl.SSLContext | None = None):
    # No environment proxy, cookie jar, application browser, cloud or storage.
    if ssl_context is not None and (ssl_context.verify_mode != ssl.CERT_REQUIRED or not ssl_context.check_hostname):
        raise ValueError("unsafe_tls_context")
    return httpcore.AsyncConnectionPool(
        ssl_context=ssl_context if ssl_context is not None else _default_public_ssl_context(),
        network_backend=PublicNetworkBackend(),
        max_connections=6, max_keepalive_connections=4, retries=0,
    )


def solve_js_challenge(html: str) -> dict[str, str]:
    import re
    from .profile_cookie_runtime import calculate_cookie_script
    if not html:
        return {}
    for m in re.finditer(r"<script[^>]*>(.*?)</script>", html, re.DOTALL | re.IGNORECASE):
        script = m.group(1) or ""
        if "leastFactor" not in script and not ("go()" in script and "document.cookie" in script):
            continue
        cookies = calculate_cookie_script(script)
        if cookies:
            return cookies
    return {}


DEFAULT_TRANSPORT_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9,pt-BR;q=0.8,pt;q=0.7",
}


async def _read_bounded_listing(response) -> str:
    """Bound both wire and decoded bytes, including compressed source HTML."""
    length = response.headers.get('content-length', '')
    if length.isdigit() and int(length) > MAX_HTML_BYTES:
        raise DirectoryFetchError('directory_response_too_large')
    encoding = response.headers.get('content-encoding', 'identity').strip().lower()
    if encoding not in ('identity', '', 'gzip', 'deflate'):
        raise DirectoryFetchError('directory_unsupported_encoding')
    decoder = zlib.decompressobj(zlib.MAX_WBITS | 16) if encoding == 'gzip' else (
        zlib.decompressobj() if encoding == 'deflate' else None)
    wire_bytes = 0
    body = bytearray()
    try:
        async for chunk in response.aiter_raw():
            wire_bytes += len(chunk)
            if wire_bytes > MAX_HTML_BYTES:
                raise DirectoryFetchError('directory_response_too_large')
            remaining = MAX_HTML_BYTES - len(body)
            decoded = decoder.decompress(chunk, remaining + 1) if decoder else chunk
            if len(decoded) > remaining:
                raise DirectoryFetchError('directory_response_too_large')
            body.extend(decoded)
        if decoder and (not decoder.eof or decoder.unused_data):
            raise DirectoryFetchError('directory_unsupported_encoding')
    except zlib.error as exc:
        raise DirectoryFetchError('directory_unsupported_encoding') from exc
    return bytes(body).decode('utf-8', errors='replace')


async def _fetch_public_httpx_listing(adapter: DirectoryAdapter, url: str, *, kind: str = 'directory') -> tuple[str, str]:
    """Same public/DNS-pinned owner as execution, with bounded decoded HTML.

    HTTPX handles valid content encodings for these adapters; redirects are
    inspected before issuing a second request, never followed automatically.
    """
    import httpx
    # Import lazily: the execution bridge imports directory_pool from here.
    # This class is import-safe and opens neither storage nor application state.
    from .content_safety_service import SafeModeBlockedError, get_content_safety_service
    from .profile_hub_execution_runtime import PublicHTTPSHttpxTransport
    safety = get_content_safety_service()
    safety.assert_url_allowed(url, allow_safe_asset_rescue=True)
    headers = {**DEFAULT_TRANSPORT_HEADERS, 'Accept-Encoding': 'gzip, deflate'}
    requested_page = adapter.normalize_url(url, kind=kind)
    seen = set()
    challenges_solved = 0
    try:
        async with asyncio.timeout(REQUEST_TIMEOUT):
            age_cookies = {
                'age_verified': '1',
                'accessAgeDisclaimerPH': '1',
                'ageverif_accepted': 'T',
                'disclaimer_accepted': '1',
                'over18': '1',
            }
            async with httpx.AsyncClient(transport=PublicHTTPSHttpxTransport(),
                    timeout=REQUEST_TIMEOUT, follow_redirects=False, headers=headers, cookies=age_cookies) as client:
                for attempt in range(MAX_REDIRECTS + 1):
                    safety.assert_url_allowed(url, allow_safe_asset_rescue=True)
                    if url in seen:
                        raise DirectoryFetchError('directory_redirect_loop')
                    seen.add(url)
                    async with client.stream('GET', url) as response:
                        if response.status_code in (301, 302, 303, 307, 308):
                            location = response.headers.get('location')
                            if not location:
                                raise DirectoryFetchError('invalid_directory_redirect')
                            target = urljoin(url, location)
                            safety.assert_url_allowed(target, allow_safe_asset_rescue=True)
                            try:
                                normalized = adapter.normalize_url(target, kind=kind)
                            except ValueError as exc:
                                from_host, _ = _sanitize_redirect_url(url)
                                target_host, target_path = _sanitize_redirect_url(target)
                                logger.warning(
                                    "[DirectoryTransport] unsafe_directory_redirect from_host=%s target_host=%s target_path=%s reason=%s",
                                    from_host,
                                    target_host,
                                    target_path,
                                    exc,
                                )
                                raise DirectoryFetchError('unsafe_directory_redirect', status=400) from exc
                            if normalized != requested_page:
                                raise DirectoryFetchError('directory_redirect_changed_context', status=400)
                            if attempt >= MAX_REDIRECTS:
                                raise DirectoryFetchError('directory_redirect_limit')
                            url = target
                            continue
                        if response.status_code == 429:
                            retry_after = response.headers.get('retry-after', '')
                            raise DirectoryFetchError('directory_rate_limited', status=429,
                                retry_after=retry_after if retry_after.isdigit() and len(retry_after) <= 6 else None)
                        if response.status_code != 200:
                            raise DirectoryFetchError('directory_upstream_error')
                        content_type = response.headers.get('content-type', '').split(';', 1)[0].strip().lower()
                        if content_type not in ('text/html', 'application/xhtml+xml'):
                            raise DirectoryFetchError('directory_expected_html')
                        html = await _read_bounded_listing(response)
                        if not html:
                            raise DirectoryFetchError('directory_upstream_error')
                        safety.assert_html_allowed(url, html, headers=dict(response.headers))
                        if 'leastFactor' in html or ('go()' in html and 'document.cookie' in html):
                            if challenges_solved >= MAX_CHALLENGE_ATTEMPTS or attempt >= MAX_REDIRECTS:
                                raise DirectoryFetchError('directory_upstream_error')
                            solved = await asyncio.to_thread(solve_js_challenge, html)
                            if not solved:
                                raise DirectoryFetchError('directory_upstream_error')
                            target_domain = (urlsplit(url).hostname or '').strip()
                            for name, value in solved.items():
                                client.cookies.set(name, value, domain=target_domain)
                            challenges_solved += 1
                            seen.discard(url)
                            continue
                        return adapter.normalize_url(url, kind=kind), html
                raise DirectoryFetchError('directory_redirect_limit')
    except SafeModeBlockedError:
        raise
    except DirectoryFetchError:
        raise
    except (TimeoutError, httpx.TimeoutException, httpcore.TimeoutException) as exc:
        raise DirectoryFetchError('directory_timeout', status=504) from exc
    except (httpx.HTTPError, httpcore.NetworkError, httpcore.ProtocolError, OSError) as exc:
        raise DirectoryFetchError('directory_connection_failed', status=503) from exc



_HIGH_COOLDOWN_SECONDS = 2.0
_LOW_DEFAULT_MAX_WAIT_SECONDS = 10.0
_HIGH_RETRY_BACKOFFS: tuple[float, ...] = (0.15, 0.60)
_RETRY_JITTER_FRACTION = 0.20
_NON_RETRYABLE_STATUS_CODES = frozenset({400, 401, 403, 404, 410, 451})


def _normalize_host(host_or_url: str) -> str:
    raw = (host_or_url or "").strip()
    if not raw:
        return "unknown"
    if "://" in raw:
        return (urlsplit(raw).hostname or "unknown").lower()
    return raw.split("/", 1)[0].split(":", 1)[0].lower() or "unknown"


@dataclass
class _HostGateState:
    high_inflight: int = 0
    low_inflight: int = 0
    high_cooldown_until: float = 0.0
    waiters: collections.deque[tuple[asyncio.AbstractEventLoop, asyncio.Event]] = field(
        default_factory=collections.deque
    )


class HostPriorityGate:
    """Cross-loop, thread-safe, host-scoped HIGH/LOW priority gate (100% cancel-safe release)."""

    def __init__(self, *, cooldown_seconds: float = _HIGH_COOLDOWN_SECONDS) -> None:
        self._cooldown_seconds = float(cooldown_seconds)
        self._lock = threading.Lock()  # Leaf lock: never I/O, never logging, never nested locks.
        self._hosts: dict[str, _HostGateState] = {}

    def _get_state_locked(self, host_or_url: str) -> _HostGateState:
        host = _normalize_host(host_or_url)
        state = self._hosts.get(host)
        if state is None:
            state = _HostGateState()
            self._hosts[host] = state
        return state

    def _notify_waiters_locked(self, state: _HostGateState, *, max_wake: int = 1) -> None:
        woken = 0
        while woken < max_wake and state.waiters:
            waiter_loop, ev = state.waiters.popleft()
            if waiter_loop.is_closed():
                continue
            try:
                waiter_loop.call_soon_threadsafe(ev.set)
                woken += 1
            except RuntimeError:
                continue

    @asynccontextmanager
    async def high(self, host_or_url: str) -> AsyncIterator[None]:
        with self._lock:
            state = self._get_state_locked(host_or_url)
            state.high_inflight += 1
        try:
            yield
        finally:
            # Synchronous release: zero await, immune to CancelledError
            with self._lock:
                state.high_inflight = max(0, state.high_inflight - 1)
                cooldown_end = time.monotonic() + self._cooldown_seconds
                if cooldown_end > state.high_cooldown_until:
                    state.high_cooldown_until = cooldown_end
                if state.high_inflight == 0:
                    self._notify_waiters_locked(state, max_wake=1)

    @asynccontextmanager
    async def low(
        self,
        host_or_url: str,
        *,
        max_wait: float = _LOW_DEFAULT_MAX_WAIT_SECONDS,
    ) -> AsyncIterator[bool]:
        running_loop = asyncio.get_running_loop()
        deadline = time.monotonic() + max(0.0, float(max_wait))
        acquired = False
        state: _HostGateState | None = None
        requeue_front = False

        while True:
            with self._lock:
                state = self._get_state_locked(host_or_url)
                now = time.monotonic()
                cooldown_left = state.high_cooldown_until - now
                if state.high_inflight == 0 and state.low_inflight == 0 and cooldown_left <= 0:
                    state.low_inflight += 1
                    acquired = True
                    break
                remaining = deadline - now
                if remaining <= 0:
                    if state.high_inflight == 0 and state.low_inflight == 0:
                        self._notify_waiters_locked(state, max_wake=1)
                    break
                ev = asyncio.Event()
                waiter = (running_loop, ev)
                if requeue_front:
                    state.waiters.appendleft(waiter)
                else:
                    state.waiters.append(waiter)
                wait_for_sec = (
                    remaining
                    if (state.high_inflight > 0 or state.low_inflight > 0)
                    else min(cooldown_left, remaining)
                )

            cancelled = False
            woken_by_signal = False
            try:
                await asyncio.wait_for(ev.wait(), timeout=max(0.005, wait_for_sec))
                woken_by_signal = True
            except (TimeoutError, asyncio.TimeoutError):
                pass
            except asyncio.CancelledError:
                cancelled = True
                raise
            finally:
                with self._lock:
                    try:
                        state.waiters.remove(waiter)
                    except ValueError:
                        pass
                    if cancelled and state.high_inflight == 0 and state.low_inflight == 0:
                        self._notify_waiters_locked(state, max_wake=1)
            requeue_front = woken_by_signal

        if not acquired:
            yield False
            return

        try:
            yield True
        finally:
            with self._lock:
                state.low_inflight = max(0, state.low_inflight - 1)
                self._notify_waiters_locked(state, max_wake=1)


host_priority_gate = HostPriorityGate()


class _SharedRead:
    def __init__(self, task: asyncio.Task):
        self.task = task
        self.readers = 0


def _is_retryable_fetch_error(exc: DirectoryFetchError) -> bool:
    if exc.status in _NON_RETRYABLE_STATUS_CODES:
        return False
    return exc.status in (502, 503, 504) or exc.code in _RETRYABLE_FETCH_CODES


def _jittered_backoff(base_seconds: float) -> float:
    jitter = random.uniform(1.0 - _RETRY_JITTER_FRACTION, 1.0 + _RETRY_JITTER_FRACTION)
    return base_seconds * jitter


async def _fetch_with_transient_retry(
    adapter: DirectoryAdapter,
    url: str,
    *,
    kind: str | None = None,
    priority: Literal["high", "low"] = "high",
) -> tuple[str, str]:
    host = _normalize_host(url)
    max_retries = len(_HIGH_RETRY_BACKOFFS) if priority == "high" else 0
    total_attempts = max_retries + 1
    last_error: DirectoryFetchError | None = None
    for attempt in range(total_attempts):
        t0 = time.monotonic()
        try:
            if kind is None:
                result = await _fetch_public_httpx_listing(adapter, url)
            else:
                result = await _fetch_public_httpx_listing(adapter, url, kind=kind)
            elapsed_ms = int((time.monotonic() - t0) * 1000)
            logger.info(
                "[WATCH-FETCH] host=%s priority=%s attempt=%d elapsed_ms=%d status=200 code=ok action=ok",
                host,
                priority,
                attempt + 1,
                elapsed_ms,
            )
            return result
        except DirectoryFetchError as exc:
            last_error = exc
            elapsed_ms = int((time.monotonic() - t0) * 1000)
            can_retry = attempt < max_retries and _is_retryable_fetch_error(exc)
            action = "retry" if can_retry else "fail"
            logger.warning(
                "[WATCH-FETCH] host=%s priority=%s attempt=%d elapsed_ms=%d status=%s code=%s action=%s",
                host,
                priority,
                attempt + 1,
                elapsed_ms,
                exc.status if exc.status is not None else "-",
                exc.code or "-",
                action,
            )
            if not can_retry:
                raise
            await asyncio.sleep(_jittered_backoff(_HIGH_RETRY_BACKOFFS[attempt]))
    assert last_error is not None
    raise last_error


async def fetch_source_html_shared(adapter: DirectoryAdapter, url: str, *, kind: str | None = None) -> tuple[str, str]:
    """Coalesce concurrent in-flight reads of the same source URL and retry once on transient errors."""
    loop = asyncio.get_running_loop()
    source_id = getattr(adapter, "site", None) or getattr(adapter, "adapter_id", "") or type(adapter).__name__
    key = (str(source_id), f"{kind or 'default'}:{url}")
    with _inflight_reads_lock:
        loop_bucket = _inflight_source_reads.get(loop)
        if loop_bucket is None:
            loop_bucket = {}
            _inflight_source_reads[loop] = loop_bucket
        shared = loop_bucket.get(key)
        if shared is None or shared.task.done():
            shared = _SharedRead(asyncio.create_task(_fetch_with_transient_retry(adapter, url, kind=kind)))
            loop_bucket[key] = shared
        shared.readers += 1
    try:
        return await asyncio.shield(shared.task)
    finally:
        should_cancel = False
        with _inflight_reads_lock:
            shared.readers -= 1
            if shared.readers <= 0:
                if not shared.task.done():
                    should_cancel = True
                current_bucket = _inflight_source_reads.get(loop)
                if current_bucket is not None and current_bucket.get(key) is shared:
                    current_bucket.pop(key, None)
                    if not current_bucket:
                        _inflight_source_reads.pop(loop, None)
        if should_cancel:
            shared.task.cancel()


async def fetch_profile_metadata_html(adapter: DirectoryAdapter, requested_url: str) -> tuple[str, str]:
    """Read an installed adapter's profile with the same bounded public transport.

    Redirects must retain the canonical profile identity; no arbitrary-URL fetch.
    This only retrieves HTML, never media or library state.
    """
    url = adapter.normalize_url(requested_url, kind='profile')
    return await _fetch_public_httpx_listing(adapter, url, kind='profile')


async def fetch_directory_html(adapter: DirectoryAdapter, requested_url: str) -> tuple[str, str]:
    from .content_safety_service import SafeModeBlockedError, get_content_safety_service
    safety = get_content_safety_service()
    url = adapter.normalize_url(requested_url)
    safety.assert_url_allowed(url, allow_safe_asset_rescue=True)
    if getattr(adapter, "use_public_httpx_listing", False):
        return await _fetch_public_httpx_listing(adapter, url)

    requested_page = url
    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9,pt-BR;q=0.8,pt;q=0.7",
        "Accept-Encoding": "identity",
    }
    cookies: dict[str, str] = {}
    try:
        # Covers DNS, redirects, streaming, and connection setup as one deadline.
        async with asyncio.timeout(REQUEST_TIMEOUT):
            async with directory_pool() as pool:
                seen = set()
                challenges_solved = 0
                for redirect_count in range(MAX_REDIRECTS + 1):
                    safety.assert_url_allowed(url, allow_safe_asset_rescue=True)
                    if url in seen:
                        raise DirectoryFetchError("directory_redirect_loop")
                    seen.add(url)
                    req_headers = dict(headers)
                    if cookies:
                        req_headers["Cookie"] = "; ".join(f"{k}={v}" for k, v in cookies.items())
                    async with pool.stream(
                        "GET",
                        url,
                        headers=req_headers,
                        extensions={"timeout": {"connect": 10, "read": 10, "write": 10, "pool": 5}},
                    ) as response:
                        response_headers = {
                            k.decode("ascii").lower(): v.decode("latin-1") for k, v in response.headers
                        }
                        for k, v in response.headers:
                            if k.decode("ascii").lower() == "set-cookie":
                                cookie_str = v.decode("latin-1").split(";", 1)[0]
                                if "=" in cookie_str:
                                    ck, cv = cookie_str.split("=", 1)
                                    cookies[ck.strip()] = cv.strip()

                        if response.status in (301, 302, 303, 307, 308):
                            location = response_headers.get("location")
                            if not location:
                                raise DirectoryFetchError("invalid_directory_redirect")
                            try:
                                raw_target = urljoin(url, location)
                                target = adapter.normalize_url(raw_target)
                            except ValueError as exc:
                                from_host, _ = _sanitize_redirect_url(url)
                                target_host, target_path = _sanitize_redirect_url(urljoin(url, location))
                                logger.warning(
                                    "[DirectoryTransport] unsafe_directory_redirect from_host=%s target_host=%s target_path=%s reason=%s",
                                    from_host,
                                    target_host,
                                    target_path,
                                    exc,
                                )
                                raise DirectoryFetchError("unsafe_directory_redirect", status=400) from exc
                            if target != requested_page:
                                # Only spelling/host/slash canonicalization may redirect.
                                # A redirect to another page/filter would mislabel results.
                                raise DirectoryFetchError("directory_redirect_changed_context", status=400)
                            if redirect_count >= MAX_REDIRECTS:
                                raise DirectoryFetchError("directory_redirect_limit")
                            url = raw_target
                            continue
                        if response.status == 429:
                            retry_after = response_headers.get("retry-after", "")
                            retry_after = (
                                retry_after if retry_after.isdigit() and len(retry_after) <= 6 else None
                            )
                            raise DirectoryFetchError("directory_rate_limited", status=429, retry_after=retry_after)
                        if response.status != 200:
                            raise DirectoryFetchError("directory_upstream_error", status=502)
                        content_type = (
                            response_headers.get("content-type", "").split(";", 1)[0].strip().lower()
                        )
                        if content_type not in ("text/html", "application/xhtml+xml"):
                            raise DirectoryFetchError("directory_expected_html")
                        if response_headers.get("content-encoding", "identity").lower() != "identity":
                            raise DirectoryFetchError("directory_unsupported_encoding")
                        length = response_headers.get("content-length")
                        if length and length.isdigit() and int(length) > MAX_HTML_BYTES:
                            raise DirectoryFetchError("directory_response_too_large")
                        body = bytearray()
                        async for chunk in response.aiter_stream():
                            if len(body) + len(chunk) > MAX_HTML_BYTES:
                                raise DirectoryFetchError("directory_response_too_large")
                            body.extend(chunk)

                        html_str = bytes(body).decode("utf-8", errors="replace")
                        safety.assert_html_allowed(url, html_str, headers=response_headers)
                        if (
                            "leastFactor" in html_str
                            and challenges_solved < MAX_CHALLENGE_ATTEMPTS
                            and redirect_count < MAX_REDIRECTS
                        ):
                            solved = await asyncio.to_thread(solve_js_challenge, html_str)
                            if solved:
                                cookies.update(solved)
                                challenges_solved += 1
                                seen.discard(url)
                                continue

                        return adapter.normalize_url(url), html_str
                raise DirectoryFetchError("directory_redirect_limit")
    except SafeModeBlockedError:
        raise
    except DirectoryFetchError:
        raise
    except (TimeoutError, httpcore.TimeoutException) as exc:
        raise DirectoryFetchError("directory_timeout", status=504) from exc
    except (httpcore.NetworkError, httpcore.ProtocolError, OSError) as exc:
        raise DirectoryFetchError("directory_connection_failed", status=503) from exc
