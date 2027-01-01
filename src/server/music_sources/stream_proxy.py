"""Zero-disk in-memory audio streaming resolver and Range-aware HTTP proxy (Stage S3).

Resolves direct audio URLs strictly in memory (download=False), validates every
initial URL and redirect hop BEFORE connecting (preventing SSRF via 30x redirects),
streams chunks with HTTP Range (206 Partial Content) passthrough, and retries once
in memory if an ephemeral upstream URL expires (403/410).
"""
from __future__ import annotations

import asyncio
from collections import OrderedDict
from dataclasses import dataclass
import ipaddress
import os
import re
import shutil
import struct
import time
from typing import Any, AsyncIterator, Awaitable, Callable
from urllib.parse import urljoin, urlsplit
import weakref

import httpx

from .mp4_remux import (
    MAX_REMUX_BYTES,
    RemuxedM4aCache,
    has_fragmented_dash_moov,
    remux_dash_mp4_to_progressive_m4a,
)
from .telemetry import AudioStreamMetrics, AudioTelemetry, build_telemetry, is_codec_lossless

_MAX_REDIRECTS = 5
_REDIRECT_STATUSES = frozenset({301, 302, 303, 307, 308})
_DEFAULT_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
_STREAM_HTTP_CLIENT: httpx.AsyncClient | None = None
_STREAM_HTTP_LOOP_REF: Any = None


def _is_googlevideo_host(url: str) -> bool:
    try:
        host = (urlsplit(url).hostname or "").lower()
    except ValueError:
        return False
    return host == "googlevideo.com" or host.endswith(".googlevideo.com")


def _should_patch_dash_moov() -> bool:
    raw = os.environ.get("IMAGEX_MUSIC_PATCH_DASH_MOOV", "1").strip().lower()
    return raw not in {"0", "false", "no", "off"}


def _should_remux_dash_m4a() -> bool:
    raw = os.environ.get("IMAGEX_MUSIC_REMUX_DASH_M4A", "1").strip().lower()
    return raw not in {"0", "false", "no", "off"}


_REMUXED_M4A_CACHE = RemuxedM4aCache()
_NON_REMUXABLE_URLS: OrderedDict[str, float] = OrderedDict()
_REMUX_LOCKS: Any = None
_MIN_REMUX_TOTAL_BYTES = 4096
_MEM_STREAM_CHUNK_BYTES = 65536


def has_remuxed_m4a_cached(url: str) -> bool:
    """Return True when the full progressive M4A buffer for `url` is already cached in RAM."""
    if not _should_remux_dash_m4a() or not url:
        return False
    return _REMUXED_M4A_CACHE.get(url) is not None


def evict_remuxed_m4a_cache(url: str) -> None:
    """Evict a cached progressive M4A buffer (e.g. on an explicit manual hard refresh)."""
    if not url:
        return
    _REMUXED_M4A_CACHE.pop(url)
    _NON_REMUXABLE_URLS.pop(url, None)


def _is_marked_non_remuxable(url: str) -> bool:
    exp = _NON_REMUXABLE_URLS.get(url)
    if exp is None:
        return False
    if exp <= time.monotonic():
        _NON_REMUXABLE_URLS.pop(url, None)
        return False
    _NON_REMUXABLE_URLS.move_to_end(url)
    return True


def _mark_non_remuxable(url: str, ttl_seconds: float = 1800.0) -> None:
    _NON_REMUXABLE_URLS[url] = time.monotonic() + ttl_seconds
    _NON_REMUXABLE_URLS.move_to_end(url)
    while len(_NON_REMUXABLE_URLS) > 64:
        _NON_REMUXABLE_URLS.popitem(last=False)


def _serve_memory_m4a(
    data: bytes,
    mime_type: str,
    range_header: str | None,
    method: str,
) -> tuple[int, dict[str, str], AsyncIterator[bytes] | None]:
    total = len(data)
    base_headers: dict[str, str] = {
        "Accept-Ranges": "bytes",
        "Content-Type": mime_type or "audio/mp4",
        "Cache-Control": "private, max-age=300",
        "X-Content-Type-Options": "nosniff",
        "X-ImageX-Processing-Mode": "stream_only",
    }

    if method == "HEAD" and not range_header:
        base_headers["Content-Length"] = str(total)
        return 200, base_headers, None

    if not range_header:
        base_headers["Content-Length"] = str(total)

        async def _full_iter() -> AsyncIterator[bytes]:
            for idx, pos in enumerate(range(0, total, _MEM_STREAM_CHUNK_BYTES)):
                if idx > 0 and idx % 4 == 0:
                    await asyncio.sleep(0)
                yield data[pos : pos + _MEM_STREAM_CHUNK_BYTES]

        return 200, base_headers, _full_iter()

    start: int | None = None
    end: int | None = None
    m_suf = _SUFFIX_RANGE_RE.match(range_header)
    if m_suf:
        suffix_len = int(m_suf.group(1))
        if suffix_len <= 0 or total == 0:
            return 416, {
                "Accept-Ranges": "bytes",
                "Content-Range": f"bytes */{total}",
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
                "X-ImageX-Processing-Mode": "stream_only",
            }, None
        start = max(0, total - suffix_len)
        end = total - 1
    else:
        m_std = re.fullmatch(r"bytes=(\d*)-(\d*)", range_header.strip(), re.IGNORECASE)
        if not m_std or (not m_std.group(1) and not m_std.group(2)):
            base_headers["Content-Length"] = str(total)

            async def _fallback_iter() -> AsyncIterator[bytes]:
                for idx, pos in enumerate(range(0, total, _MEM_STREAM_CHUNK_BYTES)):
                    if idx > 0 and idx % 4 == 0:
                        await asyncio.sleep(0)
                    yield data[pos : pos + _MEM_STREAM_CHUNK_BYTES]

            return 200, base_headers, _fallback_iter()
        if m_std.group(1):
            start = int(m_std.group(1))
            end = int(m_std.group(2)) if m_std.group(2) else total - 1
            if start >= total or end < start:
                return 416, {
                    "Accept-Ranges": "bytes",
                    "Content-Range": f"bytes */{total}",
                    "Cache-Control": "no-store",
                    "X-Content-Type-Options": "nosniff",
                    "X-ImageX-Processing-Mode": "stream_only",
                }, None
            end = min(end, total - 1)
        else:
            start = 0
            end = total - 1

    length = end - start + 1
    base_headers["Content-Range"] = f"bytes {start}-{end}/{total}"
    base_headers["Content-Length"] = str(length)
    if method == "HEAD":
        return 206, base_headers, None

    slice_start = start
    slice_end = end + 1

    async def _range_iter() -> AsyncIterator[bytes]:
        for idx, pos in enumerate(range(slice_start, slice_end, _MEM_STREAM_CHUNK_BYTES)):
            if idx > 0 and idx % 4 == 0:
                await asyncio.sleep(0)
            yield data[pos : min(slice_end, pos + _MEM_STREAM_CHUNK_BYTES)]

    return 206, base_headers, _range_iter()


_REMUX_WALL_CLOCK_TIMEOUT_S = 15.0
_REMUX_ERROR_COOLDOWN_S = 45.0


async def _ensure_remuxed_m4a(
    client_factory: Callable[[], httpx.AsyncClient] | None,
    url: str,
    base_headers: dict[str, str],
    total_size: int,
) -> tuple[bytes | None, bytes | None]:
    import asyncio
    global _REMUX_LOCKS
    if _REMUX_LOCKS is None:
        _REMUX_LOCKS = weakref.WeakValueDictionary()

    if total_size < _MIN_REMUX_TOTAL_BYTES or total_size > MAX_REMUX_BYTES:
        return None, None
    cached = _REMUXED_M4A_CACHE.get(url)
    if cached is not None:
        return cached, None
    if _is_marked_non_remuxable(url):
        return None, None

    lock = _REMUX_LOCKS.get(url)
    if lock is None:
        lock = asyncio.Lock()
        _REMUX_LOCKS[url] = lock

    async with lock:
        cached = _REMUXED_M4A_CACHE.get(url)
        if cached is not None:
            return cached, None
        if _is_marked_non_remuxable(url):
            return None, None

        owns_client = client_factory is not None
        client = client_factory() if client_factory else _get_pooled_stream_client()
        deadline = time.monotonic() + _REMUX_WALL_CLOCK_TIMEOUT_S
        prefix = b""
        try:
            verdict: bool | None = None
            for end_byte in (_INITIAL_MP4_PRIME_BYTES - 1, _MAX_MP4_HEADER_PROBE_BYTES - 1):
                if time.monotonic() >= deadline:
                    _mark_non_remuxable(url, _REMUX_ERROR_COOLDOWN_S)
                    return None, (prefix or None)
                bounded_end = min(end_byte, total_size - 1)
                prefix = await _read_bounded_prefix(client, url, base_headers, bounded_end)
                if not prefix:
                    _mark_non_remuxable(url, _REMUX_ERROR_COOLDOWN_S)
                    return None, None
                verdict = has_fragmented_dash_moov(prefix)
                if verdict is not None or bounded_end >= total_size - 1:
                    break
            if verdict is not True:
                _mark_non_remuxable(url)
                return None, (prefix or None)

            raw = bytearray(prefix)
            if len(raw) < total_size:
                remaining_s = deadline - time.monotonic()
                if remaining_s <= 0:
                    _mark_non_remuxable(url, _REMUX_ERROR_COOLDOWN_S)
                    return None, (prefix or None)
                rem_resp = await asyncio.wait_for(
                    _send_with_validated_redirects(
                        client,
                        "GET",
                        url,
                        {**base_headers, "Range": f"bytes={len(raw)}-{total_size - 1}"},
                    ),
                    timeout=remaining_s,
                )
                try:
                    if rem_resp.status_code != 206:
                        _mark_non_remuxable(url, _REMUX_ERROR_COOLDOWN_S)
                        return None, (prefix or None)
                    async for chunk in rem_resp.aiter_bytes():
                        if time.monotonic() >= deadline:
                            _mark_non_remuxable(url, _REMUX_ERROR_COOLDOWN_S)
                            return None, (prefix or None)
                        if chunk:
                            raw.extend(chunk)
                            if len(raw) > MAX_REMUX_BYTES:
                                _mark_non_remuxable(url)
                                return None, (prefix or None)
                finally:
                    await rem_resp.aclose()
            if len(raw) != total_size:
                _mark_non_remuxable(url, _REMUX_ERROR_COOLDOWN_S)
                return None, (prefix or None)
            from ..runtime_lanes import get_music_pool
            remuxed = await asyncio.get_running_loop().run_in_executor(
                get_music_pool(),
                remux_dash_mp4_to_progressive_m4a,
                bytes(raw),
            )
            if remuxed is None:
                _mark_non_remuxable(url)
                return None, (prefix or None)
            _REMUXED_M4A_CACHE.put(url, remuxed)
            return remuxed, None
        except (StreamUnavailableError, httpx.HTTPError, asyncio.TimeoutError):
            _mark_non_remuxable(url, _REMUX_ERROR_COOLDOWN_S)
            return None, (prefix or None)
        finally:
            if owns_client:
                await client.aclose()


def _get_pooled_stream_client() -> httpx.AsyncClient:
    """Reuse a keep-alive HTTP client per event loop so CoreMedia Range probes skip repeat TLS handshakes."""
    import asyncio
    global _STREAM_HTTP_CLIENT, _STREAM_HTTP_LOOP_REF
    loop = asyncio.get_running_loop()
    bound_loop = _STREAM_HTTP_LOOP_REF() if _STREAM_HTTP_LOOP_REF is not None else None
    if (
        _STREAM_HTTP_CLIENT is None
        or _STREAM_HTTP_CLIENT.is_closed
        or bound_loop is not loop
    ):
        _STREAM_HTTP_CLIENT = httpx.AsyncClient(
            limits=httpx.Limits(max_connections=48, max_keepalive_connections=20, keepalive_expiry=30.0),
            timeout=httpx.Timeout(connect=8.0, read=60.0, write=8.0, pool=8.0),
            follow_redirects=False,
            trust_env=False,
        )
        _STREAM_HTTP_LOOP_REF = weakref.ref(loop)
    return _STREAM_HTTP_CLIENT


class StreamUnavailableError(RuntimeError):
    """Raised when an isolated audio stream cannot be resolved or proxied."""


@dataclass(frozen=True)
class ResolvedAudioStream:
    url: str
    mime_type: str
    headers: dict[str, str]
    telemetry: AudioTelemetry
    resolved_id: str | None = None
    duration_ms: int | None = None
    has_audio: bool = True
    height: int | None = None


def validate_stream_url(url: str) -> str:
    """Reject non-HTTPS, credentialed, loopback, or private-IP upstream URLs (anti-SSRF)."""
    cleaned = (url or "").strip()
    try:
        parts = urlsplit(cleaned)
    except ValueError:
        raise StreamUnavailableError("invalid_stream_url") from None
    if (
        parts.scheme != "https"
        or not parts.hostname
        or parts.username is not None
        or parts.password is not None
        or parts.port not in (None, 443)
    ):
        raise StreamUnavailableError("unsafe_stream_url")
    host = parts.hostname.lower()
    if host in {"localhost", "127.0.0.1", "::1"} or host.endswith(".local"):
        raise StreamUnavailableError("unsafe_stream_url")
    try:
        ip = ipaddress.ip_address(host)
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved or ip.is_multicast:
            raise StreamUnavailableError("unsafe_stream_url")
    except ValueError:
        pass
    return cleaned


def _mime_for_format(ext: str | None, acodec: str | None) -> str:
    e = (ext or "").lower().lstrip(".")
    c = (acodec or "").lower()
    if e in {"m4a", "mp4"} or c.startswith("mp4a") or c == "aac":
        return "audio/mp4"
    if e == "webm":
        return "audio/webm"
    if e in {"opus", "ogg"} or "opus" in c:
        return "audio/ogg"
    if e == "flac" or c == "flac":
        return "audio/flac"
    return "audio/mpeg"


def _normalize_codec(acodec: str | None) -> str | None:
    if not acodec or acodec == "none":
        return None
    low = acodec.strip().lower()
    if low.startswith("mp4a"):
        return "aac"
    return low


def _select_best_audio_format(formats: list[dict], prefer_aac: bool = False) -> dict | None:
    audio_only = [
        f for f in formats
        if isinstance(f, dict)
        and f.get("url")
        and f.get("acodec") not in (None, "none")
        and f.get("vcodec") in (None, "none")
    ]
    if not audio_only:
        return None

    def rank(fmt: dict) -> tuple[int, float, int, int, str]:
        codec = _normalize_codec(fmt.get("acodec")) or ""
        pref = 1 if (prefer_aac and codec == "aac") else (1 if (not prefer_aac and codec in {"aac", "opus"}) else 0)
        abr = float(fmt.get("abr") or fmt.get("tbr") or 0.0)
        # Deterministic tie-breakers so repeated extractions pick the exact same itag/filesize
        # instead of oscillating between AAC variants (e.g. 140 vs 140-drc) mid-playback.
        fmt_id = str(fmt.get("format_id") or "")
        non_drc = 0 if "-drc" in fmt_id.lower() else 1
        size = int(fmt.get("filesize") or fmt.get("filesize_approx") or 0)
        return (pref, abr, non_drc, size, fmt_id)

    return max(audio_only, key=rank)


def _select_best_video_format(formats: list[dict], *, video_only: bool = True) -> dict | None:
    """Strictly prefer MP4 H.264 (avc1/h264) for native Safari iOS & Windows WebView2 playback.

    When `video_only=True` (ATV+OMV visual layer over the continuous `<audio>` master), picks up to
    720p H.264 MP4 video-only and falls back to muxed H.264+AAC MP4.
    When `video_only=False`, strictly picks muxed MP4 H.264+AAC.
    """
    def _is_mp4_h264(fmt: dict) -> bool:
        if not isinstance(fmt, dict) or not fmt.get("url"):
            return False
        ext = str(fmt.get("ext") or "").strip().lower().lstrip(".")
        vcodec = str(fmt.get("vcodec") or "").strip().lower()
        return ext == "mp4" and (vcodec.startswith("avc1") or vcodec == "h264")

    def _has_aac(fmt: dict) -> bool:
        acodec = _normalize_codec(fmt.get("acodec"))
        return acodec == "aac"

    def _height(fmt: dict) -> int:
        raw = fmt.get("height")
        return int(raw) if isinstance(raw, (int, float)) and raw > 0 else 0

    def _rank(fmt: dict) -> tuple[int, int, float, str]:
        h = _height(fmt)
        # Prefer crisp <=720p to keep streaming snappy and mobile data bounded
        in_cap = 1 if (0 < h <= 720) else 0
        eff_h = h if h <= 720 else 720 - (h - 720)
        tbr = float(fmt.get("vbr") or fmt.get("tbr") or 0.0)
        return (in_cap, eff_h, tbr, str(fmt.get("format_id") or ""))

    video_only_cands = [
        f for f in formats
        if _is_mp4_h264(f) and f.get("acodec") in (None, "none")
    ]
    muxed_cands = [
        f for f in formats
        if _is_mp4_h264(f) and _has_aac(f)
    ]

    if video_only:
        pool = video_only_cands or muxed_cands
    else:
        pool = muxed_cands
    if not pool:
        return None
    return max(pool, key=_rank)


def _detect_ytdlp_js_runtimes() -> dict[str, dict] | None:
    """Return an installed JS runtime config for yt-dlp (deno preferred, node fallback)."""
    from .ytdlp_guard import detect_ytdlp_js_runtimes
    return detect_ytdlp_js_runtimes()


def _classify_ytdlp_error(exc: Exception, default_code: str) -> str:
    from .ytdlp_guard import classify_ytdlp_youtube_error
    return classify_ytdlp_youtube_error(exc, default_code)


def _extract_youtube_info_in_memory(
    video_id: str,
    *,
    format_selector: Callable[[list[dict]], dict | None],
    error_code: str,
    bypass_video_cooldown: bool = False,
    cookiefile_override: str | None = None,
    session_epoch: int | None = None,
    safe_mode_blocked: bool = False,
) -> tuple[dict, dict]:
    """Extract YouTube info & chosen format in memory via ytdlp_guard policies."""
    import yt_dlp
    from .ytdlp_guard import (
        EARLY_EXIT_STREAM_ERRORS,
        acquire_soft_breaker_probe,
        build_youtube_client_variants,
        check_youtube_bot_cooldown,
        get_cooldown_epoch,
        info_has_drm,
        pace_youtube_variant_retry,
        record_soft_breaker_result,
        record_youtube_bot_check,
        record_youtube_client_win,
        record_youtube_success,
        release_soft_breaker_half_open_probe,
        variant_client_name,
    )
    from .youtube_session import (
        STALE_TRIGGER_ERROR_CODES,
        record_auth_session_failure,
        record_auth_session_success,
    )

    epoch = get_cooldown_epoch()
    remaining_cd, cd_code = check_youtube_bot_cooldown(
        video_id=video_id,
        bypass_video_cooldown=bypass_video_cooldown,
    )
    if remaining_cd > 0:
        raise StreamUnavailableError(cd_code or "stream_bot_check")

    base_opts: dict = {
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "socket_timeout": 8,
        "extractor_retries": 0,
        "skip_download": True,
    }
    js_runtimes = _detect_ytdlp_js_runtimes()
    auth_mode = bool(cookiefile_override and not safe_mode_blocked)
    fast_single_probe, is_half_open_probe = acquire_soft_breaker_probe(auth_mode=auth_mode)
    half_open_resolved = False

    def _attempt(use_cookiefile: str | None, *, is_auth: bool, fast_probe: bool, half_open: bool):
        nonlocal half_open_resolved
        variants = build_youtube_client_variants(
            base_opts,
            js_runtimes=js_runtimes,
            safe_mode_blocked=safe_mode_blocked,
            cookiefile_override=use_cookiefile,
            fast_single_probe=fast_probe,
            auth_only=is_auth,
        )
        last_err = error_code
        classified_err: str | None = None
        recorded_cd = False

        for idx, opts in enumerate(variants):
            if idx > 0:
                pace_youtube_variant_retry(variant_index=idx, fast_single_probe=fast_probe)
            try:
                with yt_dlp.YoutubeDL(opts) as ydl:
                    info = ydl.extract_info(f"https://www.youtube.com/watch?v={video_id}", download=False)
            except Exception as exc:
                err = _classify_ytdlp_error(exc, error_code)
                if err != error_code:
                    classified_err = err
                last_err = err
                if err in EARLY_EXIT_STREAM_ERRORS:
                    if err == "stream_rate_limited":
                        record_youtube_bot_check("stream_rate_limited", video_id=video_id)
                        recorded_cd = True
                    break
                continue

            if not isinstance(info, dict):
                last_err = error_code
                continue

            if info_has_drm(info):
                classified_err = "stream_premium_or_drm"
                last_err = "stream_premium_or_drm"
                break

            # yt-dlp may follow redirects or resolve a different entry. Never label
            # that stream as the requested item without checking its resolved identity.
            if info.get("id") != video_id:
                raise StreamUnavailableError("stream_identity_mismatch")

            best = format_selector(info.get("formats") or [])
            if best and isinstance(best.get("url"), str):
                record_youtube_client_win(variant_client_name(opts), auth_mode=is_auth)
                record_youtube_success(video_id=video_id, epoch=epoch)
                if is_auth and session_epoch is not None:
                    record_auth_session_success(video_id, session_epoch)
                elif not is_auth:
                    record_soft_breaker_result(
                        video_id=video_id,
                        success=True,
                        auth_mode=False,
                        is_half_open_probe=half_open,
                    )
                    if half_open:
                        half_open_resolved = True
                return (info, best), None, False
            last_err = error_code

        return None, (classified_err or last_err), recorded_cd

    try:
        resolved_pair, final_err, recorded_cooldown = _attempt(
            cookiefile_override if auth_mode else None,
            is_auth=auth_mode,
            fast_probe=fast_single_probe,
            half_open=is_half_open_probe,
        )
        if resolved_pair is not None:
            return resolved_pair

        if auth_mode and final_err not in EARLY_EXIT_STREAM_ERRORS and final_err != "stream_identity_mismatch":
            if session_epoch is not None and final_err in STALE_TRIGGER_ERROR_CODES:
                record_auth_session_failure(video_id, final_err, session_epoch)
            auth_err = final_err
            anon_fast, anon_half = acquire_soft_breaker_probe(auth_mode=False)
            is_half_open_probe = anon_half
            resolved_pair, anon_err, recorded_cooldown = _attempt(
                None,
                is_auth=False,
                fast_probe=anon_fast,
                half_open=anon_half,
            )
            if resolved_pair is not None:
                return resolved_pair
            final_err = anon_err if (anon_err and anon_err != error_code) else auth_err
            auth_mode = False

        if not auth_mode and final_err == "stream_bot_check":
            record_soft_breaker_result(
                video_id=video_id,
                success=False,
                error_code=final_err,
                auth_mode=False,
                is_half_open_probe=is_half_open_probe,
            )
            if is_half_open_probe:
                half_open_resolved = True

        if not recorded_cooldown and final_err in ("stream_bot_check", "stream_rate_limited"):
            record_youtube_bot_check(final_err, video_id=video_id)
        raise StreamUnavailableError(final_err or error_code)
    finally:
        if is_half_open_probe and not half_open_resolved:
            release_soft_breaker_half_open_probe()


def resolve_public_youtube_video_stream(
    video_id: str,
    *,
    video_only: bool = True,
    bypass_video_cooldown: bool = False,
    cookiefile_override: str | None = None,
    session_epoch: int | None = None,
    safe_mode_blocked: bool = False,
) -> ResolvedAudioStream:
    """Resolve a public YouTube MP4 H.264 stream strictly in memory (zero disk writes)."""
    info, best = _extract_youtube_info_in_memory(
        video_id,
        format_selector=lambda fmts: _select_best_video_format(fmts, video_only=video_only),
        error_code="stream_video_unavailable",
        bypass_video_cooldown=bypass_video_cooldown,
        cookiefile_override=cookiefile_override,
        session_epoch=session_epoch,
        safe_mode_blocked=safe_mode_blocked,
    )

    stream_url = validate_stream_url(best["url"])
    acodec = _normalize_codec(best.get("acodec"))
    has_audio = acodec is not None
    raw_tbr = best.get("vbr") or best.get("tbr")
    bitrate_kbps = int(round(float(raw_tbr))) if isinstance(raw_tbr, (int, float)) and raw_tbr > 0 else None
    raw_size = best.get("filesize") or best.get("filesize_approx")
    size_bytes = int(raw_size) if isinstance(raw_size, (int, float)) and raw_size > 0 else None
    raw_h = best.get("height")
    height = int(raw_h) if isinstance(raw_h, (int, float)) and raw_h > 0 else None

    source_metrics = AudioStreamMetrics(
        codec=acodec or "h264",
        container="mp4",
        bitrate_kbps=bitrate_kbps,
        bitrate_mode="unknown",
        sample_rate_hz=None,
        channels=None,
        size_bytes=size_bytes,
        is_lossless=False,
    )
    telemetry = build_telemetry(
        quality_profile="source_original",
        processing_mode="stream_only",
        source=source_metrics,
        saved_file=None,
    )
    http_headers = {}
    if isinstance(best.get("http_headers"), dict):
        ua = best["http_headers"].get("User-Agent")
        if isinstance(ua, str) and ua.strip():
            http_headers["User-Agent"] = ua.strip()[:300]
    http_headers.setdefault("User-Agent", _DEFAULT_USER_AGENT)

    return ResolvedAudioStream(
        url=stream_url,
        mime_type="video/mp4",
        headers=http_headers,
        telemetry=telemetry,
        resolved_id=video_id,
        duration_ms=round(info["duration"] * 1000) if isinstance(info.get("duration"), (int, float))
        and 0 < info["duration"] < 1e8 else None,
        has_audio=has_audio,
        height=height,
    )


def resolve_public_youtube_audio_stream(
    video_id: str,
    *,
    prefer_aac: bool = False,
    bypass_video_cooldown: bool = False,
    cookiefile_override: str | None = None,
    session_epoch: int | None = None,
    safe_mode_blocked: bool = False,
) -> ResolvedAudioStream:
    """Resolve a public YouTube audio stream strictly in memory (zero disk writes)."""
    info, best = _extract_youtube_info_in_memory(
        video_id,
        format_selector=lambda fmts: _select_best_audio_format(fmts, prefer_aac=prefer_aac),
        error_code="stream_audio_unavailable",
        bypass_video_cooldown=bypass_video_cooldown,
        cookiefile_override=cookiefile_override,
        session_epoch=session_epoch,
        safe_mode_blocked=safe_mode_blocked,
    )

    stream_url = validate_stream_url(best["url"])
    codec = _normalize_codec(best.get("acodec"))
    container = (str(best.get("ext") or "").strip().lower() or None)
    raw_abr = best.get("abr") or best.get("tbr")
    bitrate_kbps = int(round(float(raw_abr))) if isinstance(raw_abr, (int, float)) and raw_abr > 0 else None
    raw_asr = best.get("asr")
    sample_rate_hz = int(raw_asr) if isinstance(raw_asr, (int, float)) and raw_asr > 0 else None
    raw_ch = best.get("audio_channels")
    channels = int(raw_ch) if isinstance(raw_ch, (int, float)) and raw_ch > 0 else None
    raw_size = best.get("filesize") or best.get("filesize_approx")
    size_bytes = int(raw_size) if isinstance(raw_size, (int, float)) and raw_size > 0 else None

    source_metrics = AudioStreamMetrics(
        codec=codec,
        container=container,
        bitrate_kbps=bitrate_kbps,
        bitrate_mode="unknown",
        sample_rate_hz=sample_rate_hz,
        channels=channels,
        size_bytes=size_bytes,
        is_lossless=is_codec_lossless(codec),
    )
    telemetry = build_telemetry(
        quality_profile="source_original",
        processing_mode="stream_only",
        source=source_metrics,
        saved_file=None,
    )
    http_headers = {}
    if isinstance(best.get("http_headers"), dict):
        ua = best["http_headers"].get("User-Agent")
        if isinstance(ua, str) and ua.strip():
            http_headers["User-Agent"] = ua.strip()[:300]
    http_headers.setdefault("User-Agent", _DEFAULT_USER_AGENT)

    return ResolvedAudioStream(
        url=stream_url,
        mime_type=_mime_for_format(container, codec),
        headers=http_headers,
        telemetry=telemetry,
        resolved_id=video_id,
        duration_ms=round(info["duration"] * 1000) if isinstance(info.get("duration"), (int, float))
        and 0 < info["duration"] < 1e8 else None,
    )


_MAX_MP4_HEADER_PROBE_BYTES = 65_536
_INITIAL_MP4_PRIME_BYTES = 4_096
_MIN_MP4_PRIME_TOTAL_BYTES = 1_024
_CONTENT_RANGE_START_RE = re.compile(r"^bytes\s+(\d+)-", re.IGNORECASE)
_CONTENT_RANGE_FULL_RE = re.compile(r"^bytes\s+(\d+)-(\d+)/(\d+)$", re.IGNORECASE)
_CONTENT_RANGE_TOTAL_RE = re.compile(r"/(\d+)$")
_SUFFIX_RANGE_RE = re.compile(r"^bytes\s*=\s*-(\d+)$", re.IGNORECASE)
_PATCHED_MP4_PREFIX_CACHE: OrderedDict[str, bytes] = OrderedDict()


def _parse_content_range_start(headers: dict[str, str], status_code: int) -> int:
    if status_code == 206:
        cr = headers.get("Content-Range") or headers.get("content-range") or ""
        m = _CONTENT_RANGE_START_RE.match(cr.strip())
        if m:
            return int(m.group(1))
    return 0


def _inspect_and_patch_dash_moov(buf: bytearray) -> int | None:
    """Zero mvhd/tkhd/mdhd durations in-place for fragmented DASH MP4s with empty stbl.

    YouTube's itag 140 M4A stores the full track duration in moov (mvhd/tkhd/mdhd)
    even though mvex is present and all samples live in moof fragments (empty stbl).
    Apple CoreMedia/AVFoundation (iOS Safari) sums moov + moof durations, reporting
    exactly 2x the real length and playing silence for the second half.

    Returns:
        - `None` if more header bytes are needed to finish reading `moov`
        - `0` if this stream is not an affected fragmented DASH MP4
        - `moov_end` (> 0) if patched in-place (preserving exact byte length/offsets)
    """
    n = len(buf)
    if n < 8:
        return None

    pos = 0
    has_ftyp = False
    moov_start = -1
    moov_end = -1

    while pos + 8 <= n:
        size, btype = struct.unpack_from(">I4s", buf, pos)
        if size == 1 or size < 8:
            return 0
        if btype == b"ftyp":
            has_ftyp = True
        elif btype == b"moov":
            if pos + size > n:
                return None if pos + size <= _MAX_MP4_HEADER_PROBE_BYTES else 0
            moov_start = pos
            moov_end = pos + size
            break
        elif not has_ftyp:
            return 0
        pos += size

    if not has_ftyp:
        return 0
    if moov_start < 0:
        return None if n < _MAX_MP4_HEADER_PROBE_BYTES else 0

    has_mvex = False
    has_non_empty_stts = False
    duration_fields: list[tuple[int, int]] = []

    def scan(start: int, end: int) -> None:
        nonlocal has_mvex, has_non_empty_stts
        p = start
        while p + 8 <= end:
            sz, bt = struct.unpack_from(">I4s", buf, p)
            if sz < 8 or p + sz > end:
                break
            box_end = p + sz
            if bt == b"mvex":
                has_mvex = True
            elif bt == b"stts":
                if p + 16 <= box_end and struct.unpack_from(">I", buf, p + 12)[0] > 0:
                    has_non_empty_stts = True
            elif bt in (b"mvhd", b"mdhd"):
                if p + 9 <= box_end:
                    ver = buf[p + 8]
                    if ver == 0 and p + 28 <= box_end:
                        if struct.unpack_from(">I", buf, p + 24)[0] != 0:
                            duration_fields.append((p + 24, 4))
                    elif ver == 1 and p + 40 <= box_end:
                        if struct.unpack_from(">Q", buf, p + 32)[0] != 0:
                            duration_fields.append((p + 32, 8))
            elif bt == b"tkhd":
                if p + 9 <= box_end:
                    ver = buf[p + 8]
                    if ver == 0 and p + 32 <= box_end:
                        if struct.unpack_from(">I", buf, p + 28)[0] != 0:
                            duration_fields.append((p + 28, 4))
                    elif ver == 1 and p + 44 <= box_end:
                        if struct.unpack_from(">Q", buf, p + 36)[0] != 0:
                            duration_fields.append((p + 36, 8))
            elif bt in (b"trak", b"mdia", b"minf", b"stbl"):
                scan(p + 8, box_end)
            p = box_end

    scan(moov_start + 8, moov_end)

    if not has_mvex or has_non_empty_stts or not duration_fields:
        return 0

    for offset, length in duration_fields:
        buf[offset : offset + length] = b"\x00" * length
    return moov_end


def _cache_patched_prefix(url: str, prefix: bytes) -> None:
    _PATCHED_MP4_PREFIX_CACHE[url] = prefix
    _PATCHED_MP4_PREFIX_CACHE.move_to_end(url)
    while len(_PATCHED_MP4_PREFIX_CACHE) > 64:
        _PATCHED_MP4_PREFIX_CACHE.popitem(last=False)


def _parse_content_range_total(headers: dict[str, str]) -> int | None:
    cr = (headers.get("Content-Range") or headers.get("content-range") or "").strip()
    m = _CONTENT_RANGE_TOTAL_RE.search(cr)
    return int(m.group(1)) if m else None


async def _read_bounded_prefix(
    client: httpx.AsyncClient,
    url: str,
    base_headers: dict[str, str],
    end_inclusive: int,
) -> bytes | None:
    req_hdrs = {**base_headers, "Range": f"bytes=0-{end_inclusive}"}
    resp = await _send_with_validated_redirects(client, "GET", url, req_hdrs)
    try:
        if resp.status_code not in (200, 206):
            return None
        buf = bytearray()
        async for chunk in resp.aiter_bytes():
            if not chunk:
                continue
            buf.extend(chunk)
            if len(buf) > _MAX_MP4_HEADER_PROBE_BYTES:
                break
        return bytes(buf[:_MAX_MP4_HEADER_PROBE_BYTES])
    finally:
        await resp.aclose()


async def _prime_patched_mp4_prefix(
    client_factory: Callable[[], httpx.AsyncClient] | None,
    url: str,
    base_headers: dict[str, str],
    total_size: int | None = None,
) -> bytes | None:
    """Fetch and inspect up to 64 KB starting at byte 0 so partial/evicted moov reads stay patched."""
    import asyncio
    global _PRIME_PREFIX_LOCKS
    if _PRIME_PREFIX_LOCKS is None:
        from weakref import WeakValueDictionary
        _PRIME_PREFIX_LOCKS = WeakValueDictionary()

    lock = _PRIME_PREFIX_LOCKS.get(url)
    if lock is None:
        lock = asyncio.Lock()
        _PRIME_PREFIX_LOCKS[url] = lock

    async with lock:
        if url in _PATCHED_MP4_PREFIX_CACHE:
            _PATCHED_MP4_PREFIX_CACHE.move_to_end(url)
            return _PATCHED_MP4_PREFIX_CACHE[url]

        owns_prime_client = client_factory is not None
        prime_client = client_factory() if client_factory else _get_pooled_stream_client()
        try:
            for end_byte in (_INITIAL_MP4_PRIME_BYTES - 1, _MAX_MP4_HEADER_PROBE_BYTES - 1):
                try:
                    raw = await _read_bounded_prefix(prime_client, url, base_headers, end_byte)
                except (StreamUnavailableError, httpx.HTTPError):
                    return None
                if not raw:
                    return None
                buf = bytearray(raw)
                result = _inspect_and_patch_dash_moov(buf)
                if result is None:
                    # Only retry with 64 KB window if there may actually be more bytes upstream.
                    if end_byte < _MAX_MP4_HEADER_PROBE_BYTES - 1 and (total_size is None or len(buf) < total_size):
                        continue
                    # Do not cache b"" on truncated reads where moov was incomplete.
                    return None
                if result > 0:
                    prefix = bytes(buf[:result])
                    _cache_patched_prefix(url, prefix)
                    return prefix
                _cache_patched_prefix(url, b"")
                return b""
            return None
        finally:
            if owns_prime_client:
                await prime_client.aclose()


_PRIME_PREFIX_LOCKS = None


async def _normalize_dash_mp4_stream(
    raw_iter: AsyncIterator[bytes],
    *,
    cache_key: str,
    start_byte: int,
    primed_prefix: bytes | None = None,
) -> AsyncIterator[bytes]:
    try:
        if start_byte == 0:
            cached_prefix = primed_prefix if primed_prefix is not None else _PATCHED_MP4_PREFIX_CACHE.get(cache_key)
            if cached_prefix is not None:
                pos = 0
                async for chunk in raw_iter:
                    if not chunk:
                        continue
                    if cached_prefix and pos < len(cached_prefix):
                        overlap_end = min(len(cached_prefix), pos + len(chunk))
                        overlap_len = overlap_end - pos
                        patched_chunk = bytearray(chunk)
                        patched_chunk[:overlap_len] = cached_prefix[pos:overlap_end]
                        pos += len(chunk)
                        yield bytes(patched_chunk)
                    else:
                        pos += len(chunk)
                        yield chunk
                return
            header_buf = bytearray()
            resolved_header = False
            async for chunk in raw_iter:
                if not chunk:
                    continue
                if not resolved_header:
                    header_buf.extend(chunk)
                    result = _inspect_and_patch_dash_moov(header_buf)
                    if result is None and len(header_buf) < _MAX_MP4_HEADER_PROBE_BYTES:
                        continue
                    resolved_header = True
                    if result and result > 0:
                        _cache_patched_prefix(cache_key, bytes(header_buf[:result]))
                    elif result == 0:
                        _cache_patched_prefix(cache_key, b"")
                    yield bytes(header_buf)
                    header_buf.clear()
                else:
                    yield chunk
            if header_buf:
                result = _inspect_and_patch_dash_moov(header_buf)
                if result and result > 0:
                    _cache_patched_prefix(cache_key, bytes(header_buf[:result]))
                yield bytes(header_buf)
        else:
            cached_prefix = primed_prefix if primed_prefix is not None else _PATCHED_MP4_PREFIX_CACHE.get(cache_key)
            pos = start_byte
            async for chunk in raw_iter:
                if not chunk:
                    continue
                if cached_prefix and pos < len(cached_prefix):
                    overlap_end = min(len(cached_prefix), pos + len(chunk))
                    overlap_len = overlap_end - pos
                    patched_chunk = bytearray(chunk)
                    patched_chunk[:overlap_len] = cached_prefix[pos:overlap_end]
                    pos += len(chunk)
                    yield bytes(patched_chunk)
                else:
                    pos += len(chunk)
                    yield chunk
    finally:
        await raw_iter.aclose()


async def _send_with_validated_redirects(
    client: httpx.AsyncClient,
    method: str,
    initial_url: str,
    headers: dict[str, str],
) -> httpx.Response:
    """Follow up to _MAX_REDIRECTS hops, validating EVERY destination URL BEFORE connecting."""
    current_url = validate_stream_url(initial_url)
    for _ in range(_MAX_REDIRECTS + 1):
        req = client.build_request(method, current_url, headers=headers)
        response = await client.send(req, stream=True, follow_redirects=False)
        if response.status_code not in _REDIRECT_STATUSES:
            return response
        location = response.headers.get("location")
        await response.aclose()
        if not location:
            raise StreamUnavailableError("stream_redirect_missing_location")
        next_url = urljoin(current_url, location.strip())
        # Validate target URL BEFORE making any network connection to the redirect hop
        current_url = validate_stream_url(next_url)
    raise StreamUnavailableError("stream_too_many_redirects")


async def open_proxied_audio_stream(
    resolver: Callable[[ResolvedAudioStream | None], Awaitable[ResolvedAudioStream]],
    *,
    range_header: str | None = None,
    if_range_header: str | None = None,
    method: str = "GET",
    client_factory: Callable[[], httpx.AsyncClient] | None = None,
) -> tuple[int, dict[str, str], AsyncIterator[bytes] | None, ResolvedAudioStream]:
    """Open an upstream audio stream with hop-validated redirects, Range passthrough, and 1 retry on 403/410."""
    last_error: str = "stream_upstream_failed"
    resolved = None
    for attempt in range(2):
        resolved = await resolver(resolved)
        safe_url = validate_stream_url(resolved.url)
        clean_range = (range_header or "").strip() or None
        if _should_remux_dash_m4a() and method in ("GET", "HEAD"):
            cached_m4a = _REMUXED_M4A_CACHE.get(safe_url)
            if cached_m4a is not None:
                mem_status, mem_headers, mem_iter = _serve_memory_m4a(
                    cached_m4a,
                    "audio/mp4",
                    clean_range,
                    method,
                )
                return mem_status, mem_headers, mem_iter, resolved
        is_gv = _is_googlevideo_host(safe_url)
        base_headers = dict(resolved.headers)
        # Force identity encoding so upstream Content-Length always matches streamed byte count.
        base_headers["Accept-Encoding"] = "identity"
        req_headers = dict(base_headers)
        clean_if_range = (if_range_header or "").strip() or None
        # googlevideo.com ignores If-Range mismatches and returns bogus 2007 Last-Modified on 416;
        # only forward validators for compliant non-googlevideo origins.
        if clean_if_range and clean_range and not is_gv:
            req_headers["If-Range"] = clean_if_range
        # Always send Range upstream on GET requests: YouTube googlevideo throttles un-ranged
        # GETs to ~32 KB/s (stalling at 480 KB), while Range: bytes=0- streams at ~9-13 MB/s.
        synthetic_full_range = not clean_range and method != "HEAD"
        suffix_match = _SUFFIX_RANGE_RE.match(clean_range) if clean_range else None
        if clean_range:
            req_headers["Range"] = clean_range
        elif synthetic_full_range:
            req_headers["Range"] = "bytes=0-"

        owns_client = client_factory is not None
        client = client_factory() if client_factory else _get_pooled_stream_client()
        try:
            # Translate suffix ranges (e.g. bytes=-1024) into explicit byte ranges:
            # googlevideo rejects suffix ranges with 416 and no Content-Range header.
            if suffix_match:
                suffix_len = int(suffix_match.group(1))
                probe_resp = await _send_with_validated_redirects(
                    client, "GET", safe_url, {**base_headers, "Range": "bytes=0-1"}
                )
                probe_status = probe_resp.status_code
                probe_hdrs = dict(probe_resp.headers)
                await probe_resp.aclose()
                if probe_status in (403, 410):
                    if owns_client:
                        await client.aclose()
                    if attempt == 0:
                        last_error = "stream_url_expired"
                        continue
                    raise StreamUnavailableError(f"stream_upstream_status_{probe_status}")
                if probe_status not in (200, 206):
                    if owns_client:
                        await client.aclose()
                    if probe_status == 416:
                        out_probe_416: dict[str, str] = {
                            "Accept-Ranges": probe_hdrs.get("accept-ranges", "bytes"),
                            "Cache-Control": "no-store",
                            "X-Content-Type-Options": "nosniff",
                            "X-ImageX-Processing-Mode": "stream_only",
                        }
                        if cr_val := probe_hdrs.get("content-range"):
                            out_probe_416["Content-Range"] = cr_val
                        return 416, out_probe_416, None, resolved
                    raise StreamUnavailableError(f"stream_upstream_status_{probe_status}")
                probe_total = _parse_content_range_total(probe_hdrs)
                if probe_total is None and probe_status == 200:
                    raw_probe_cl = probe_hdrs.get("content-length")
                    if raw_probe_cl and raw_probe_cl.isdigit():
                        probe_total = int(raw_probe_cl)
                if probe_total is not None:
                    if (probe_total == 0 or suffix_len == 0) and (is_gv or not clean_if_range):
                        out_empty_416: dict[str, str] = {
                            "Accept-Ranges": probe_hdrs.get("accept-ranges", "bytes"),
                            "Content-Range": f"bytes */{probe_total}",
                            "Cache-Control": "no-store",
                            "X-Content-Type-Options": "nosniff",
                            "X-ImageX-Processing-Mode": "stream_only",
                        }
                        if owns_client:
                            await client.aclose()
                        return 416, out_empty_416, None, resolved
                    if probe_total > 0 and suffix_len > 0:
                        start = max(0, probe_total - suffix_len)
                        req_headers["Range"] = f"bytes={start}-{probe_total - 1}"
            for connect_attempt in range(2):
                try:
                    response = await _send_with_validated_redirects(client, method, safe_url, req_headers)
                    break
                except httpx.ConnectTimeout:
                    if connect_attempt == 0:
                        await asyncio.sleep(0.25)
                        continue
                    raise
        except StreamUnavailableError:
            if owns_client:
                await client.aclose()
            raise
        except (httpx.ConnectError, httpx.ConnectTimeout):
            if owns_client:
                await client.aclose()
            raise StreamUnavailableError("stream_network_offline") from None
        except httpx.HTTPError:
            if owns_client:
                await client.aclose()
            last_error = "stream_upstream_failed"
            if attempt == 0:
                continue
            raise StreamUnavailableError(last_error) from None
        except BaseException:
            if owns_client:
                await client.aclose()
            raise

        if response.status_code in (403, 410) and attempt == 0:
            await response.aclose()
            if owns_client:
                await client.aclose()
            last_error = "stream_url_expired"
            continue

        # Pass through HTTP 416 (Range Not Satisfiable) with Content-Range so iOS Safari / AVFoundation
        # boundary probes at EOF reach clean completion instead of receiving a synthetic 502 error.
        # Do not emit upstream ETag/Last-Modified on 416 (googlevideo sends a bogus 2007 timestamp).
        if response.status_code == 416:
            out_416: dict[str, str] = {
                "Accept-Ranges": response.headers.get("accept-ranges", "bytes"),
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
                "X-ImageX-Processing-Mode": "stream_only",
            }
            if cr_val := response.headers.get("content-range"):
                out_416["Content-Range"] = cr_val
            await response.aclose()
            if owns_client:
                await client.aclose()
            return 416, out_416, None, resolved

        if response.status_code not in (200, 206):
            await response.aclose()
            if owns_client:
                await client.aclose()
            raise StreamUnavailableError(f"stream_upstream_status_{response.status_code}")

        # Use private, max-age=300 (instead of no-store) so iOS CoreMedia/AVPlayer can cache
        # and stitch HTTP 206 byte ranges cleanly without re-fetching or stalling.
        out_headers: dict[str, str] = {
            "Accept-Ranges": response.headers.get("accept-ranges", "bytes"),
            "Content-Type": response.headers.get("content-type") or resolved.mime_type,
            "Cache-Control": "private, max-age=300",
            "X-Content-Type-Options": "nosniff",
            "X-ImageX-Processing-Mode": "stream_only",
        }
        passthrough_names = ("content-length", "content-range") if is_gv else ("content-length", "content-range", "etag", "last-modified")
        for passthrough in passthrough_names:
            if val := response.headers.get(passthrough):
                out_headers["ETag" if passthrough == "etag" else passthrough.title()] = val

        out_status = response.status_code
        total_size = _parse_content_range_total(out_headers)
        if synthetic_full_range and out_status == 206:
            cr_val = (out_headers.get("Content-Range") or "").strip()
            m_full = _CONTENT_RANGE_FULL_RE.match(cr_val)
            if m_full:
                cr_start, cr_end, cr_total = int(m_full.group(1)), int(m_full.group(2)), int(m_full.group(3))
                if cr_start == 0 and cr_end + 1 == cr_total:
                    out_status = 200
                    out_headers.pop("Content-Range", None)
                    out_headers["Content-Length"] = str(cr_total)

        ctype = (out_headers.get("Content-Type") or "").strip().lower()
        resolved_mime = (resolved.mime_type or "").strip().lower()
        raw_cl = out_headers.get("Content-Length")
        cl_val = int(raw_cl) if raw_cl and raw_cl.isdigit() else None
        is_video_stream = ctype.startswith("video/") or resolved_mime.startswith("video/")
        is_mp4_mime = not is_video_stream and (
            ctype.startswith(("audio/mp4", "audio/x-m4a"))
            or (
                ctype in ("", "application/octet-stream")
                and resolved_mime.startswith(("audio/mp4", "audio/x-m4a"))
            )
        )
        candidate_total = total_size if total_size is not None else (cl_val if out_status == 200 else None)
        reused_prefix: bytes | None = None
        if method == "HEAD":
            if (
                _should_remux_dash_m4a()
                and is_mp4_mime
                and (cached_m4a := _REMUXED_M4A_CACHE.get(safe_url)) is not None
            ):
                await response.aclose()
                if owns_client:
                    await client.aclose()
                mem_status, mem_headers, mem_iter = _serve_memory_m4a(
                    cached_m4a, "audio/mp4", clean_range, method
                )
                return mem_status, mem_headers, mem_iter, resolved
            await response.aclose()
            if owns_client:
                await client.aclose()
            return out_status, out_headers, None, resolved

        if (
            _should_remux_dash_m4a()
            and is_mp4_mime
            and candidate_total is not None
            and _MIN_REMUX_TOTAL_BYTES <= candidate_total <= MAX_REMUX_BYTES
        ):
            try:
                remuxed, reused_prefix = await _ensure_remuxed_m4a(
                    client_factory, safe_url, base_headers, candidate_total
                )
            except BaseException:
                await response.aclose()
                if owns_client:
                    await client.aclose()
                raise
            if remuxed is not None:
                await response.aclose()
                if owns_client:
                    await client.aclose()
                mem_status, mem_headers, mem_iter = _serve_memory_m4a(
                    remuxed, "audio/mp4", clean_range, method
                )
                return mem_status, mem_headers, mem_iter, resolved

        is_mp4_to_check = _should_patch_dash_moov() and is_mp4_mime and (cl_val is None or cl_val > 8)
        start_byte = _parse_content_range_start(out_headers, out_status) if is_mp4_to_check else 0
        primed_prefix: bytes | None = None
        # Prime patched moov prefix for tiny head probes (e.g. bytes=0-63) or mid-moov cache misses
        # so CoreMedia never observes inconsistent/unpatched mvhd/tkhd/mdhd durations.
        try:
            if (
                is_mp4_to_check
                and out_status == 206
                and (total_size is None or total_size >= _MIN_MP4_PRIME_TOTAL_BYTES)
                and safe_url not in _PATCHED_MP4_PREFIX_CACHE
                and (
                    (start_byte == 0 and cl_val is not None and cl_val < _MAX_MP4_HEADER_PROBE_BYTES)
                    or (0 < start_byte < _MAX_MP4_HEADER_PROBE_BYTES)
                )
            ):
                if reused_prefix:
                    patched_reused = bytearray(reused_prefix)
                    patched_moov_end = _inspect_and_patch_dash_moov(patched_reused)
                    if patched_moov_end is not None and patched_moov_end > 0:
                        primed_prefix = bytes(patched_reused)
                        _cache_patched_prefix(safe_url, primed_prefix)
                if primed_prefix is None:
                    primed_prefix = await _prime_patched_mp4_prefix(
                        client_factory, safe_url, base_headers, total_size=total_size
                    )
        except BaseException:
            await response.aclose()
            if owns_client:
                await client.aclose()
            raise

        async def _chunk_iterator() -> AsyncIterator[bytes]:
            try:
                async for chunk in response.aiter_bytes():
                    if chunk:
                        yield chunk
            finally:
                await response.aclose()
                if owns_client:
                    await client.aclose()

        iterator: AsyncIterator[bytes] = _chunk_iterator()
        if is_mp4_to_check:
            iterator = _normalize_dash_mp4_stream(
                iterator,
                cache_key=safe_url,
                start_byte=start_byte,
                primed_prefix=primed_prefix,
            )

        return out_status, out_headers, iterator, resolved

    raise StreamUnavailableError(last_error)
