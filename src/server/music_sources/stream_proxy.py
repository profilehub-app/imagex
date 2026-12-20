"""Zero-disk in-memory audio streaming resolver and Range-aware HTTP proxy (Stage S3).

Resolves direct audio URLs strictly in memory (download=False), validates every
initial URL and redirect hop BEFORE connecting (preventing SSRF via 30x redirects),
streams chunks with HTTP Range (206 Partial Content) passthrough, and retries once
in memory if an ephemeral upstream URL expires (403/410).
"""
from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass
import ipaddress
import re
import struct
from typing import AsyncIterator, Awaitable, Callable
from urllib.parse import urljoin, urlsplit

import httpx

from .telemetry import AudioStreamMetrics, AudioTelemetry, build_telemetry, is_codec_lossless

_MAX_REDIRECTS = 5
_REDIRECT_STATUSES = frozenset({301, 302, 303, 307, 308})
_DEFAULT_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"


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

    def rank(fmt: dict) -> tuple[int, float, int, str]:
        codec = _normalize_codec(fmt.get("acodec")) or ""
        pref = 1 if (prefer_aac and codec == "aac") else (1 if (not prefer_aac and codec in {"aac", "opus"}) else 0)
        abr = float(fmt.get("abr") or fmt.get("tbr") or 0.0)
        # Deterministic tie-breakers so repeated extractions pick the exact same itag/filesize
        # instead of oscillating between AAC variants (e.g. 140 vs 140-drc) mid-playback.
        size = int(fmt.get("filesize") or fmt.get("filesize_approx") or 0)
        fmt_id = str(fmt.get("format_id") or "")
        return (pref, abr, size, fmt_id)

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


def resolve_public_youtube_video_stream(video_id: str, *, video_only: bool = True) -> ResolvedAudioStream:
    """Resolve a public YouTube MP4 H.264 stream strictly in memory (zero disk writes)."""
    import yt_dlp

    try:
        with yt_dlp.YoutubeDL({
            "quiet": True,
            "no_warnings": True,
            "noplaylist": True,
            "cachedir": False,
            "socket_timeout": 8,
            "extractor_retries": 0,
            "skip_download": True,
        }) as ydl:
            info = ydl.extract_info(f"https://www.youtube.com/watch?v={video_id}", download=False)
    except Exception:
        raise StreamUnavailableError("stream_video_unavailable") from None

    if not isinstance(info, dict):
        raise StreamUnavailableError("stream_video_unavailable")

    if info.get("id") != video_id:
        raise StreamUnavailableError("stream_identity_mismatch")

    best = _select_best_video_format(info.get("formats") or [], video_only=video_only)
    if not best or not isinstance(best.get("url"), str):
        raise StreamUnavailableError("stream_video_unavailable")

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


def resolve_public_youtube_audio_stream(video_id: str, *, prefer_aac: bool = False) -> ResolvedAudioStream:
    """Resolve a public YouTube audio stream strictly in memory (zero disk writes)."""
    import yt_dlp

    try:
        with yt_dlp.YoutubeDL({
            "quiet": True,
            "no_warnings": True,
            "noplaylist": True,
            "cachedir": False,
            "socket_timeout": 8,
            "extractor_retries": 0,
            "skip_download": True,
        }) as ydl:
            info = ydl.extract_info(f"https://www.youtube.com/watch?v={video_id}", download=False)
    except Exception:
        raise StreamUnavailableError("stream_audio_unavailable") from None

    if not isinstance(info, dict):
        raise StreamUnavailableError("stream_audio_unavailable")

    # yt-dlp may follow redirects or resolve a different entry. Never label
    # that stream as the requested item without checking its resolved identity.
    if info.get("id") != video_id:
        raise StreamUnavailableError("stream_identity_mismatch")

    best = _select_best_audio_format(info.get("formats") or [], prefer_aac=prefer_aac)
    if not best or not isinstance(best.get("url"), str):
        raise StreamUnavailableError("stream_audio_unavailable")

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
_CONTENT_RANGE_START_RE = re.compile(r"^bytes\s+(\d+)-", re.IGNORECASE)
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


async def _normalize_dash_mp4_stream(
    raw_iter: AsyncIterator[bytes],
    *,
    cache_key: str,
    start_byte: int,
) -> AsyncIterator[bytes]:
    try:
        if start_byte == 0:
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
            cached_prefix = _PATCHED_MP4_PREFIX_CACHE.get(cache_key)
            pos = start_byte
            async for chunk in raw_iter:
                if not chunk:
                    continue
                if cached_prefix is not None and pos < len(cached_prefix):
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
    method: str = "GET",
    client_factory: Callable[[], httpx.AsyncClient] | None = None,
) -> tuple[int, dict[str, str], AsyncIterator[bytes] | None, ResolvedAudioStream]:
    """Open an upstream audio stream with hop-validated redirects, Range passthrough, and 1 retry on 403/410."""
    last_error: str = "stream_upstream_failed"
    resolved = None
    for attempt in range(2):
        resolved = await resolver(resolved)
        safe_url = validate_stream_url(resolved.url)
        req_headers = dict(resolved.headers)
        # Force identity encoding so upstream Content-Length always matches streamed byte count.
        req_headers["Accept-Encoding"] = "identity"
        if range_header:
            req_headers["Range"] = range_header

        client = client_factory() if client_factory else httpx.AsyncClient(
            timeout=httpx.Timeout(connect=8.0, read=60.0, write=8.0, pool=8.0),
            follow_redirects=False,
            trust_env=False,
        )
        try:
            response = await _send_with_validated_redirects(client, method, safe_url, req_headers)
        except StreamUnavailableError:
            await client.aclose()
            raise
        except httpx.HTTPError:
            await client.aclose()
            last_error = "stream_upstream_failed"
            if attempt == 0:
                continue
            raise StreamUnavailableError(last_error) from None

        if response.status_code in (403, 410) and attempt == 0:
            await response.aclose()
            await client.aclose()
            last_error = "stream_url_expired"
            continue

        # Pass through HTTP 416 (Range Not Satisfiable) with Content-Range so iOS Safari / AVFoundation
        # boundary probes at EOF reach clean completion instead of receiving a synthetic 502 error.
        if response.status_code == 416:
            out_416: dict[str, str] = {
                "Accept-Ranges": response.headers.get("accept-ranges", "bytes"),
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
                "X-ImageX-Processing-Mode": "stream_only",
            }
            if cr := response.headers.get("content-range"):
                out_416["Content-Range"] = cr
            await response.aclose()
            await client.aclose()
            return 416, out_416, None, resolved

        if response.status_code not in (200, 206):
            await response.aclose()
            await client.aclose()
            raise StreamUnavailableError(f"stream_upstream_status_{response.status_code}")

        out_headers: dict[str, str] = {
            "Accept-Ranges": response.headers.get("accept-ranges", "bytes"),
            "Content-Type": response.headers.get("content-type") or resolved.mime_type,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "X-ImageX-Processing-Mode": "stream_only",
        }
        for passthrough in ("content-length", "content-range"):
            if val := response.headers.get(passthrough):
                out_headers[passthrough.title()] = val

        if method == "HEAD":
            await response.aclose()
            await client.aclose()
            return response.status_code, out_headers, None, resolved

        async def _chunk_iterator() -> AsyncIterator[bytes]:
            try:
                async for chunk in response.aiter_bytes():
                    if chunk:
                        yield chunk
            finally:
                await response.aclose()
                await client.aclose()

        iterator: AsyncIterator[bytes] = _chunk_iterator()
        ctype = (out_headers.get("Content-Type") or "").lower()
        raw_cl = out_headers.get("Content-Length")
        cl_val = int(raw_cl) if raw_cl and raw_cl.isdigit() else None
        if ctype.startswith(("audio/mp4", "video/mp4")) and (cl_val is None or cl_val > 8):
            start_byte = _parse_content_range_start(out_headers, response.status_code)
            iterator = _normalize_dash_mp4_stream(
                iterator,
                cache_key=safe_url,
                start_byte=start_byte,
            )

        return response.status_code, out_headers, iterator, resolved

    raise StreamUnavailableError(last_error)
