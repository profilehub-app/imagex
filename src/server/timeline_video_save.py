"""Save a timeline video without importing application startup or personal storage."""
from __future__ import annotations

import functools
import hashlib
import inspect
import json
import logging
import os
import random
import shutil
import sqlite3
import subprocess
import tempfile
import threading
import time
import asyncio
from datetime import timezone
import re
import sys
import uuid
import weakref
from typing import Literal
from email.utils import formatdate, parsedate_to_datetime
from pathlib import Path
from urllib.parse import parse_qs, quote, urljoin, urlsplit, urlunsplit

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse, Response, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator
from starlette.background import BackgroundTask

from .profile_hub_execution import ExecutionError, https_url
from .profile_directory_manifest import recognize_profile_input
from .profile_hub_providers import match_ytdlp_video_id, resolve_provider
from .profile_directory_transport import directory_pool
from .connector_registry import connector_config_paths_for_scan
from .content_safety_service import get_content_safety_service
from src.core.network_profiles import codec_compatibility_rank


def _offline_ios_codec_rank(vcodec: str = '', url: str = '') -> int:
    """Rank codecs for iOS/Safari offline playback: H.264 (4) > unknown (3) > HEVC hvc1 (2) > VP9 (1) > AV1 (0)."""
    c_low = (vcodec or '').lower()
    u_low = (url or '').lower()
    if 'av01' in c_low or '.av1.' in u_low or '_av1_' in u_low or '/av1/' in u_low:
        return 0
    if 'vp09' in c_low or 'vp9' in c_low or '.vp9.' in u_low:
        return 1
    if any(tok in c_low for tok in ('hvc1', 'hev1', 'hevc', 'h265', 'x265')) or any(tok in u_low for tok in ('.hevc.', '.h265.', '_hevc_', '_h265_')):
        return 2
    if any(tok in c_low for tok in ('avc1', 'h264', 'x264')) or any(tok in u_low for tok in ('.h264.', '_h264_', 'h264')):
        return 4
    return 3


def _pick_quality_entry(
    entries: list[tuple[int, int, int, object]],
    *,
    preferred_height: int | None = None,
    quality_mode: str = 'auto',
) -> object:
    """Pick an entry from (height, codec_rank, tie_breaker, payload) tuples honoring quality policy.

    Accepts H.264 (4), unknown MP4/HLS (3), and iPhone-native HEVC hvc1 (2) while avoiding VP9 (1) and AV1 (0)
    whenever compatible streams exist.
    """
    q_mode = (quality_mode or 'auto').strip().lower()
    pref_h = (
        int(preferred_height)
        if isinstance(preferred_height, (int, float))
        and not isinstance(preferred_height, bool)
        and preferred_height > 0
        else None
    )
    compatible = [e for e in entries if e[1] >= 2]
    pool = compatible if compatible else entries

    if q_mode == 'cap' and pref_h:
        exact = [e for e in pool if e[0] == pref_h]
        if exact:
            return max(exact, key=lambda e: (e[1], e[2]))[3]
        below = [e for e in pool if 0 < e[0] <= pref_h]
        if below:
            return max(below, key=lambda e: (e[0], e[1], e[2]))[3]
        above = [e for e in pool if e[0] > pref_h]
        if above:
            return min(above, key=lambda e: (e[0], -e[1], -e[2]))[3]
        return max(pool, key=lambda e: (e[0], e[1], e[2]))[3]

    if q_mode == 'best':
        return max(pool, key=lambda e: (e[0], e[1], e[2]))[3]

    # 'auto' (legacy alias): default target is 1080p Full HD (exact 1080 -> highest <= 1080 -> lowest > 1080)
    exact_1080 = [e for e in pool if e[0] == 1080]
    if exact_1080:
        return max(exact_1080, key=lambda e: (e[1], e[2]))[3]
    under = [e for e in pool if 0 < e[0] <= 1080]
    if under:
        return max(under, key=lambda e: (e[0], e[1], e[2]))[3]
    over = [e for e in pool if e[0] > 1080]
    if over:
        return min(over, key=lambda e: (e[0], -e[1], -e[2]))[3]
    return max(pool, key=lambda e: (e[0], e[1], e[2]))[3]


def select_playable_format(
    info,
    *,
    preferred_height: int | None = None,
    quality_mode: str = 'auto',
):
    """Select a self-contained progressive video with audio and video."""
    formats = (info.get('formats') if isinstance(info, dict) else None) or (
        [info] if isinstance(info, dict) and info.get('url') else []
    )
    candidates = []
    for fmt in formats:
        if not isinstance(fmt, dict) or fmt.get('has_drm'):
            continue
        if fmt.get('manifest_url') or fmt.get('protocol') not in (None, 'http', 'https'):
            continue
        try:
            stream = https_url(fmt.get('url'))
        except (ValueError, TypeError):
            continue
        path_lower = urlsplit(stream).path.lower()
        if '.m3u8' in path_lower or '.mpd' in path_lower:
            continue
        ext = (fmt.get('ext') or '').lower()
        fmt_id = str(fmt.get('format_id') or '').lower()
        acodec = fmt.get('acodec')
        vcodec = fmt.get('vcodec')
        # Explicitly reject audio-only or video-only streams
        if any(isinstance(c, str) and c.lower() in ('none', 'unknown') for c in (acodec, vcodec)):
            continue
        has_explicit_codecs = (
            isinstance(acodec, str) and bool(acodec.strip())
            and isinstance(vcodec, str) and bool(vcodec.strip())
        )
        is_progressive_mp4_hint = (
            ext in ('', 'mp4')
            and acodec is None
            and vcodec is None
            and (fmt_id.startswith('mp4') or path_lower.endswith('.mp4'))
        )
        if not ((ext in ('mp4', 'webm', 'mov', 'm4v') and has_explicit_codecs) or is_progressive_mp4_hint):
            continue
        candidates.append(fmt)
    if not candidates:
        raise ExecutionError('video_stream_unresolved')

    ranked = []
    for fmt in candidates:
        height = int(fmt.get('height') or 0) if isinstance(fmt.get('height'), (float, int)) else 0
        bitrate = int(fmt.get('tbr') or 0) if isinstance(fmt.get('tbr'), (float, int)) else 0
        fid = str(fmt.get('format_id') or '').lower()
        fid_tier = 2 if 'high' in fid or 'hd' in fid else (1 if 'med' in fid or 'mid' in fid else 0)
        c_rank = _offline_ios_codec_rank(str(fmt.get('vcodec') or ''), str(fmt.get('url') or ''))
        ranked.append((height, c_rank, fid_tier * 1_000_000 + bitrate, fmt))

    best = _pick_quality_entry(ranked, preferred_height=preferred_height, quality_mode=quality_mode)
    return {'stream_url': best['url'], 'width': best.get('width'), 'height': best.get('height'),
            'vcodec': best.get('vcodec'), 'acodec': best.get('acodec'),
            'duration_seconds': info.get('duration'), 'thumbnail_url': info.get('thumbnail')}


async def resolve_progressive_video(
    video_id,
    page_url,
    get_headers,
    load_cookies,
    *,
    preferred_height: int | None = None,
    quality_mode: str = 'auto',
):
    """Resolve with existing source headers/cookies, never download media."""
    import yt_dlp
    safety = get_content_safety_service()
    safety.assert_url_allowed(page_url, allow_safe_asset_rescue=True)
    raw_headers = get_headers(page_url, page_url)
    cookies = raw_headers.get('Cookie') or raw_headers.get('cookie')
    headers = {key: value for key, value in raw_headers.items()
               if key.lower() not in ('cookie', 'sec-fetch-dest', 'sec-fetch-mode', 'sec-fetch-site', 'origin')}
    headers['Accept'] = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
    options = {'quiet': True, 'no_warnings': True, 'skip_download': True, 'socket_timeout': 6.0,
               'retries': 3, 'extractor_retries': 3, 'http_headers': headers}
    def extract():
        with yt_dlp.YoutubeDL(options) as ydl:
            if cookies:
                load_cookies(ydl.cookiejar, cookies, page_url)
            return ydl.extract_info(page_url, download=False)
    info = await asyncio.to_thread(extract) or {}
    safety.assert_ytdlp_info_allowed(info, url=page_url)
    try:
        return select_playable_format(info, preferred_height=preferred_height, quality_mode=quality_mode)
    except ExecutionError:
        pass
    # Some providers expose audio and video through an HLS master only.
    hls_ranked: list[tuple[int, int, str]] = []
    idx = 0
    for fmt in info.get('formats') or []:
        if not isinstance(fmt, dict) or fmt.get('has_drm'):
            continue
        rank = codec_compatibility_rank(fmt)
        if fmt.get('manifest_url'):
            hls_ranked.append((rank, -idx, fmt['manifest_url']))
            idx += 1
        fmt_url = fmt.get('url')
        proto = str(fmt.get('protocol') or '').lower()
        if isinstance(fmt_url, str) and fmt_url:
            if proto in ('m3u8', 'm3u8_native') or '.m3u8' in urlsplit(fmt_url).path.lower():
                url_rank = max(rank, codec_compatibility_rank({'url': fmt_url})) if rank == 2 else rank
                hls_ranked.append((url_rank, -idx, fmt_url))
                idx += 1
    if info.get('manifest_url'):
        hls_ranked.append((codec_compatibility_rank({'url': info['manifest_url']}), -idx, info['manifest_url']))
    hls_ranked.sort(key=lambda item: (item[0], item[1]), reverse=True)
    masters = dict.fromkeys(url for _, _, url in hls_ranked)
    for candidate in masters:
        try:
            final, text = await fetch_hls_master(candidate, headers=raw_headers, cookie_origin=page_url)
            if hls_master_has_audio_video(text, final):
                return {'stream_url': final, 'duration_seconds': info.get('duration'), 'thumbnail_url': info.get('thumbnail')}
        except Exception:
            continue
    raise ExecutionError('video_stream_unresolved')


def hls_master_has_audio_video(text, base_url):
    """Require a video variant bound to a declared external audio group."""
    if not text.lstrip('\ufeff\r\n ').startswith('#EXTM3U'):
        return False
    path = urlsplit(base_url).path.lower()
    # The gallery player identifies HLS by URL; an unrecognizable master would be
    # attached as a direct video and cannot be reported as a usable save.
    if path.endswith(('.ts', '.mp4', '.webm')) or not any(marker in base_url.lower() for marker in ('.m3u8', '/hls/', '/hls_variant/', '/hls_playlist/')):
        return False
    groups = set()
    lines = text.splitlines()
    for line in lines:
        if not line.startswith('#EXT-X-MEDIA:') or not re.search(r'(?:[:,])TYPE=AUDIO(?:,|$)', line):
            continue
        group = re.search(r'(?:[:,])GROUP-ID="([^"]+)"', line)
        uri = re.search(r'(?:[:,])URI="([^"]+)"', line)
        if group and uri:
            try:
                https_url(urljoin(base_url, uri.group(1)))
                groups.add(group.group(1))
            except ValueError:
                pass
    found = False
    for index, line in enumerate(lines):
        if not line.startswith('#EXT-X-STREAM-INF:') or not re.search(r'(?:[:,])RESOLUTION=\d+x\d+', line):
            continue
        audio = re.search(r'(?:[:,])AUDIO="([^"]+)"', line)
        has_group_audio = bool(audio and audio.group(1) in groups)
        codecs_match = re.search(r'(?:[:,])CODECS="([^"]+)"', line, re.IGNORECASE)
        has_muxed_codecs = False
        if codecs_match:
            codec_tokens = [tok.strip().lower() for tok in codecs_match.group(1).split(',') if tok.strip()]
            has_vid_codec = any(tok.startswith(('avc1', 'hvc1', 'hev1', 'vp09', 'av01', 'mp4v')) for tok in codec_tokens)
            has_aud_codec = any(tok.startswith(('mp4a', 'ac-3', 'ec-3', 'opus', 'mp3')) for tok in codec_tokens)
            has_muxed_codecs = has_vid_codec and has_aud_codec
        if not (has_group_audio or has_muxed_codecs):
            return False
        target = next((entry.strip() for entry in lines[index + 1:] if entry.strip()), '')
        if target.startswith('#'):
            return False
        try:
            https_url(urljoin(base_url, target)) if target else None
            if not target:
                return False
            found = True
        except ValueError:
            return False
    return found


def _hls_request_headers(url, headers, cookie_origin):
    request_headers = {'Accept-Encoding': 'identity'}
    if not isinstance(headers, dict):
        return request_headers
    def authority(value):
        parts = urlsplit(value)
        return (parts.scheme, parts.hostname, parts.port or 443)
    same_origin = bool(cookie_origin) and authority(url) == authority(cookie_origin)
    for key, value in headers.items():
        if not isinstance(key, str) or not isinstance(value, str):
            continue
        name = key.lower()
        if name in ('user-agent', 'referer', 'origin') or (name == 'cookie' and same_origin):
            request_headers[key] = value
    return request_headers


async def fetch_hls_master(url, headers=None, *, cookie_origin=None):
    """Read a bounded manifest through the existing DNS-pinned HTTPS transport."""
    current = https_url(url)
    async with asyncio.timeout(20):
        async with directory_pool() as pool:
            for _ in range(4):
                req_headers = _hls_request_headers(current, headers, cookie_origin)
                async with pool.stream('GET', current, headers=req_headers,
                                       extensions={'timeout': {'connect': 10, 'read': 10, 'write': 10, 'pool': 5}}) as response:
                    headers = {key.decode('ascii').lower(): value.decode('latin-1') for key, value in response.headers}
                    if response.status in (301, 302, 303, 307, 308):
                        current = https_url(urljoin(current, headers.get('location', '')))
                        continue
                    if response.status != 200:
                        raise ValueError('manifest_unavailable')
                    body = bytearray()
                    async for chunk in response.aiter_stream():
                        body.extend(chunk)
                        if len(body) > 512 * 1024:
                            raise ValueError('manifest_too_large')
                    return current, body.decode('utf-8-sig')
    raise ValueError('manifest_redirect_limit')


_REGIONAL_HOST_PREFIXES = frozenset({'pt', 'es', 'fr', 'de', 'it', 'br', 'en', 'ru', 'jp', 'nl', 'pl'})
_HOST_ALIASES = {
    'twitter.com': 'x.com',
    'youtu.be': 'youtube.com',
}


def _canonical_source_host(value: str) -> str:
    host = (urlsplit(https_url(value)).hostname or '').lower().rstrip('.')
    for prefix in ('www.', 'm.', 'mobile.'):
        if host.startswith(prefix):
            host = host[len(prefix):]
    labels = host.split('.')
    if len(labels) >= 3 and labels[0] in _REGIONAL_HOST_PREFIXES:
        host = '.'.join(labels[1:])
    return _HOST_ALIASES.get(host, host)


def identity_url(value: str) -> str:
    parts = urlsplit(https_url(value))
    host = parts.hostname.lower().rstrip('.')
    if host.startswith('www.'):
        host = host[4:]
    return urlunsplit(('https', host, parts.path.rstrip('/') or '/', parts.query, ''))


def video_identity(value: str) -> tuple[str, str] | None:
    """Resolve a collision-free, case-sensitive media identity across all sources."""
    clean = https_url(value)
    provider = resolve_provider(clean)
    identity = provider.video_identity(clean)
    if provider.provider_id != 'generic' and identity:
        return (provider.provider_id, identity)
    host = _canonical_source_host(clean)
    parts = urlsplit(clean)
    if not identity:
        identity = match_ytdlp_video_id(clean)
    if not identity:
        for candidate_host in (host, f'www.{host}'):
            if candidate_host == (parts.hostname or '').lower():
                continue
            identity = match_ytdlp_video_id(urlunsplit(('https', candidate_host, parts.path, parts.query, '')))
            if identity:
                break
    if identity:
        return (f'host:{host}', identity)
    path = parts.path.rstrip('/') or '/'
    if path == '/' and not parts.query:
        return None
    route = f'url:{path}?{parts.query}' if parts.query else f'url:{path}'
    return (f'host:{host}', route)


def _is_hls_url(u: str) -> bool:
    """Detect HLS playlists including CDN variants without a .m3u8 extension."""
    low = (u or '').lower()
    # Check HLS markers BEFORE file extension: xHamster and similar CDNs serve
    # master HLS playlists with URLs like .../media=hls4/multi=.../_TPL_.av1.mp4
    return any(marker in low for marker in (
        '.m3u8',
        'media=hls',
        '/hls/',
        '/hls_variant/',
        '/hls_playlist/',
        'format=hls',
        '_tpl_.',
        '/multi=',
    ))


def _has_mux_audio_url(u: str) -> bool:
    return '_mux_audio=' in (u or '')


_VOLATILE_CDN_HOSTS: tuple[str, ...] = (
    'googlevideo.com',
    'phncdn.com',
    'xhcdn.com',
    'xvideos-cdn.com',
    'xnxx-cdn.com',
    'eporner.com',
    'spankbang.com',
    'redgifs.com',
    'twimg.com',
    'v.redd.it',
    'akamaized.net',
    'cloudfront.net',
    'fastly.net',
    'cdn77.org',
    'b-cdn.net',
)

_VOLATILE_QUERY_KEYS: frozenset[str] = frozenset({
    'expire',
    'expires',
    'exp',
    'hdnea',
    'hdnts',
    'validto',
    'validfrom',
    'token',
    'bcdn_token',
    'sig',
    'signature',
    'x-amz-signature',
    'x-amz-expires',
    'x-goog-signature',
    'x-goog-expires',
    'policy',
    'key-pair-id',
    'hmac',
    'hash',
    'ttl',
    'auth',
    'st',
    'se',
})

_VOLATILE_PATH_TOKEN_RE = re.compile(
    r'/(?:e|exp|expires|validto|validfrom|bcdn_token|hdnea|hdnts)=[^/]+',
    re.IGNORECASE,
)
_UNIX_EPOCH_RE = re.compile(r'^\d{9,11}$')


def _is_placeholder_video_url(u: str) -> bool:
    """Detect known expired-link placeholder or broken preview-host videos (e.g. Eporner gvideo / na.mp4, Pornhub pix-*.phncdn.com)."""
    raw = _unwrap_internal_proxy_url(u)
    if not raw:
        return False
    parts = urlsplit(raw)
    host = (parts.hostname or '').lower()
    if host.startswith('pix-') and host.endswith('.phncdn.com'):
        return True
    if host == 'gvideo.eporner.com' or host.endswith('.gvideo.eporner.com'):
        return True
    path_low = (parts.path or '').lower()
    return path_low.endswith('/na.mp4') or '/na.mp4' in path_low


def _unwrap_internal_proxy_url(u: str, max_depth: int = 4) -> str:
    """Unwrap /api/proxy-video-stream or /api/profile-hub/timeline/offline-mp4 wrapper URLs."""
    current = (u or '').strip()
    for _ in range(max_depth):
        if ('/api/proxy-video-stream' not in current and '/api/profile-hub/timeline/offline-mp4' not in current) or 'url=' not in current:
            break
        parsed_q = parse_qs(urlsplit(current).query)
        inner = (parsed_q.get('url') or [''])[0].strip()
        if not inner or inner == current:
            break
        current = inner
    return current


def _is_volatile_cdn_url(u: str) -> bool:
    """Return True for CDNs or signed URLs that expire, bind to IP/session, or return 403/470 without re-resolution."""
    raw = _unwrap_internal_proxy_url(u)
    if not raw or not raw.startswith(('http://', 'https://')):
        return False
    parts = urlsplit(raw)
    host = (parts.hostname or '').lower().rstrip('.')
    if any(host == dom or host.endswith('.' + dom) for dom in _VOLATILE_CDN_HOSTS):
        return True
    if _VOLATILE_PATH_TOKEN_RE.search(parts.path or ''):
        return True
    if parts.query:
        parsed = parse_qs(parts.query, keep_blank_values=True)
        q_map = {k.lower(): vals for k, vals in parsed.items()}
        q_keys = set(q_map.keys())
        if q_keys & _VOLATILE_QUERY_KEYS:
            return True
        e_vals = q_map.get('e') or []
        if e_vals and any(_UNIX_EPOCH_RE.match(v.strip()) for v in e_vals):
            if q_keys & {'h', 's', 'st', 'f'}:
                return True
        t_vals = q_map.get('t') or []
        if 'md5' in q_keys and t_vals and any(_UNIX_EPOCH_RE.match(v.strip()) for v in t_vals):
            return True
    return False


OFFLINE_MP4_CACHE_ENV_DIR = 'IMAGEX_OFFLINE_MP4_CACHE_DIR'
OFFLINE_MP4_CACHE_ENV_TTL = 'IMAGEX_OFFLINE_MP4_CACHE_TTL_SECONDS'
OFFLINE_MP4_CACHE_ENV_MAX_BYTES = 'IMAGEX_OFFLINE_MP4_CACHE_MAX_BYTES'
OFFLINE_MP4_CACHE_ENV_MAX_FILES = 'IMAGEX_OFFLINE_MP4_CACHE_MAX_FILES'

OFFLINE_MP4_CACHE_TTL_SECONDS = 2 * 60 * 60
OFFLINE_MP4_CACHE_MAX_BYTES = 2 * 1024 * 1024 * 1024
OFFLINE_MP4_CACHE_MAX_FILES = 24
OFFLINE_MP4_PART_STALE_SECONDS = 15 * 60
OFFLINE_MP4_LEASE_SECONDS = 45 * 60
OFFLINE_MP4_MAX_CONCURRENT_REMUX = 2
OFFLINE_MP4_STALL_TIMEOUT_S = 90.0
OFFLINE_MP4_MAX_RUNTIME_S = 1800.0
OFFLINE_MP4_EXPOSE_HEADERS = (
    'Content-Range, Accept-Ranges, Content-Length, ETag, Last-Modified, '
    'X-ImageX-Estimated-Size, X-ImageX-Offline-Remux'
)

_offline_loop_locks: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, dict[str, asyncio.Lock]] = (
    weakref.WeakKeyDictionary()
)
_offline_remux_semaphores: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Semaphore] = (
    weakref.WeakKeyDictionary()
)
_offline_prepare_tasks: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, dict[str, asyncio.Task]] = (
    weakref.WeakKeyDictionary()
)
_offline_prepare_tasks_lock = threading.Lock()
_offline_prepare_task_meta: dict[str, dict[str, object]] = {}
_offline_lease_lock = threading.Lock()
_offline_key_leases: dict[str, float] = {}
_offline_key_lease_sigs: dict[str, tuple[str, int, int]] = {}
_offline_active_keys: dict[str, int] = {}
_offline_logger = logging.getLogger(__name__)


def _get_offline_remux_semaphore() -> asyncio.Semaphore:
    loop = asyncio.get_running_loop()
    sem = _offline_remux_semaphores.get(loop)
    if sem is None:
        sem = asyncio.Semaphore(OFFLINE_MP4_MAX_CONCURRENT_REMUX)
        _offline_remux_semaphores[loop] = sem
    return sem


def _grant_offline_lease(
    cache_key: str,
    duration_seconds: float | None = None,
    *,
    file_path: Path | None = None,
    stat_result: os.stat_result | None = None,
) -> float:
    dur = OFFLINE_MP4_LEASE_SECONDS if duration_seconds is None else max(0.0, float(duration_seconds))
    deadline = time.monotonic() + dur
    sig: tuple[str, int, int] | None = None
    if file_path is not None and stat_result is not None:
        sig = (str(file_path), int(stat_result.st_size), int(stat_result.st_mtime_ns))
    with _offline_lease_lock:
        _offline_key_leases[cache_key] = deadline
        if sig is not None:
            _offline_key_lease_sigs[cache_key] = sig
    return deadline


def _revoke_offline_lease(cache_key: str) -> None:
    with _offline_lease_lock:
        _offline_key_leases.pop(cache_key, None)
        _offline_key_lease_sigs.pop(cache_key, None)


def _prune_offline_leases(now_mono: float | None = None) -> set[str]:
    now = time.monotonic() if now_mono is None else now_mono
    active: set[str] = set()
    with _offline_lease_lock:
        expired = [k for k, deadline in _offline_key_leases.items() if deadline <= now]
        for k in expired:
            _offline_key_leases.pop(k, None)
            _offline_key_lease_sigs.pop(k, None)
        active.update(_offline_key_leases.keys())
    return active


def _has_active_offline_lease(
    cache_key: str,
    now_mono: float | None = None,
    *,
    file_path: Path | None = None,
    stat_result: os.stat_result | None = None,
) -> bool:
    now = time.monotonic() if now_mono is None else now_mono
    with _offline_lease_lock:
        deadline = _offline_key_leases.get(cache_key)
        if deadline is None:
            return False
        if deadline <= now:
            _offline_key_leases.pop(cache_key, None)
            _offline_key_lease_sigs.pop(cache_key, None)
            return False
        if file_path is not None and stat_result is not None:
            recorded_sig = _offline_key_lease_sigs.get(cache_key)
            if recorded_sig is not None:
                cur_sig = (str(file_path), int(stat_result.st_size), int(stat_result.st_mtime_ns))
                if cur_sig != recorded_sig:
                    return False
        return True


def _resolve_ffmpeg_bin() -> str | None:
    try:
        from .resilient_downloader import get_ffmpeg_path
        exe = get_ffmpeg_path()
        if exe:
            return exe
    except Exception:
        pass
    return shutil.which('ffmpeg')


def _kill_process_tree(proc: object) -> None:
    """Terminate subprocess and its child tree safely on Windows and POSIX."""
    if proc is None:
        return
    if getattr(proc, 'returncode', None) is not None:
        return
    pid = getattr(proc, 'pid', None)
    if sys.platform == 'win32' and isinstance(pid, int) and pid > 0:
        try:
            subprocess.run(
                ['taskkill', '/F', '/T', '/PID', str(pid)],
                capture_output=True,
                timeout=5,
                creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0),
                check=False,
            )
            return
        except Exception:
            pass
    try:
        kill_fn = getattr(proc, 'kill', None)
        if callable(kill_fn):
            kill_fn()
    except Exception:
        pass


def _atomic_replace_with_retry(
    src: Path,
    dst: Path,
    *,
    retries: int = 6,
    base_delay: float = 0.15,
) -> Path:
    """Atomically replace dst with src, retrying transient Windows sharing violations (WinError 5/32)."""
    last_exc: PermissionError | None = None
    for attempt in range(max(1, retries)):
        try:
            os.replace(src, dst)
            return dst
        except PermissionError as exc:
            last_exc = exc
            winerr = getattr(exc, 'winerror', None)
            if winerr is not None and winerr not in (5, 32):
                raise
            if attempt >= retries - 1:
                break
            delay = base_delay * (2 ** attempt) + random.uniform(0.02, 0.08)
            time.sleep(delay)
    if last_exc is not None:
        raise last_exc
    return dst


def _safe_replace_mp4(part_path: Path, final_path: Path, cache_key: str) -> Path:
    """Atomically replace final_path, tolerating transient Windows PermissionError locks."""
    try:
        return _atomic_replace_with_retry(part_path, final_path, retries=6, base_delay=0.15)
    except PermissionError as exc:
        # Keep existing readable file intact instead of failing with HTTP 500.
        try:
            if final_path.is_file() and final_path.stat().st_size > 0:
                _offline_logger.warning(
                    '[OFFLINE-MP4] replace_locked_fallback key=%s err=%s',
                    cache_key[:12], exc,
                )
                return final_path
        except OSError:
            pass
        raise


def _is_entry_nsfw(urls: tuple[str, ...], title: str = '', explicit_flag: bool = False) -> bool:
    if explicit_flag:
        return True
    try:
        safety = get_content_safety_service()
        for u in urls:
            if not u or not str(u).startswith(('http://', 'https://')):
                continue
            if safety.classify_url(str(u), title=title, allow_safe_asset_rescue=True).is_nsfw:
                return True
    except Exception:
        pass
    return False


def cancel_offline_prepare_tasks(nsfw_only: bool = False) -> int:
    """Cancel active offline-mp4 prepare tasks (optionally only NSFW) and purge NSFW progress/leases."""
    cancelled = 0
    matched_keys: set[str] = set()
    with _offline_prepare_tasks_lock:
        loop_entries = list(_offline_prepare_tasks.items())
        meta_snapshot = dict(_offline_prepare_task_meta)

    for loop, tasks_map in loop_entries:
        if not isinstance(tasks_map, dict):
            continue
        for cache_key, task in list(tasks_map.items()):
            if task is None or task.done():
                continue
            meta = meta_snapshot.get(cache_key) or {}
            urls = tuple(str(u) for u in (meta.get('urls') or ()))
            title = str(meta.get('title') or '')
            if nsfw_only and not _is_entry_nsfw(urls, title=title, explicit_flag=bool(meta.get('is_nsfw'))):
                continue
            matched_keys.add(cache_key)
            try:
                if not loop.is_closed():
                    loop.call_soon_threadsafe(task.cancel)
                else:
                    task.cancel()
                cancelled += 1
            except Exception:
                try:
                    task.cancel()
                    cancelled += 1
                except Exception:
                    pass

    with _OFFLINE_PROGRESS_LOCK:
        for key, entry in list(_OFFLINE_PROGRESS.items()):
            if not nsfw_only:
                continue
            urls = tuple(str(u) for u in (entry.get('_urls') or ()))
            title = str(entry.get('_title') or '')
            if key in matched_keys or _is_entry_nsfw(urls, title=title, explicit_flag=bool(entry.get('_is_nsfw'))):
                _OFFLINE_PROGRESS.pop(key, None)
                matched_keys.add(key)

    if matched_keys:
        with _offline_lease_lock:
            for key in matched_keys:
                _offline_key_leases.pop(key, None)
                _offline_key_lease_sigs.pop(key, None)
        with _offline_prepare_tasks_lock:
            for key in matched_keys:
                _offline_prepare_task_meta.pop(key, None)

    return cancelled


def _get_offline_cache_dir() -> Path:
    raw = os.environ.get(OFFLINE_MP4_CACHE_ENV_DIR, '').strip()
    if raw:
        return Path(raw)
    return Path(tempfile.gettempdir()) / 'imagex_offline_mp4_cache'


def _env_float(name: str, default: float) -> float:
    raw = os.environ.get(name, '').strip()
    if not raw:
        return default
    try:
        val = float(raw)
        return val if val >= 0 else default
    except ValueError:
        return default


def _env_int(name: str, default: int) -> int:
    raw = os.environ.get(name, '').strip()
    if not raw:
        return default
    try:
        val = int(raw)
        return val if val >= 0 else default
    except ValueError:
        return default


def _get_offline_cache_limits() -> tuple[float, int, int]:
    return (
        _env_float(OFFLINE_MP4_CACHE_ENV_TTL, float(OFFLINE_MP4_CACHE_TTL_SECONDS)),
        _env_int(OFFLINE_MP4_CACHE_ENV_MAX_BYTES, OFFLINE_MP4_CACHE_MAX_BYTES),
        _env_int(OFFLINE_MP4_CACHE_ENV_MAX_FILES, OFFLINE_MP4_CACHE_MAX_FILES),
    )


def offline_mp4_cache_key(
    url: str,
    referer: str = '',
    preferred_height: int | None = None,
    quality_mode: str = 'auto',
) -> str:
    q_mode = (quality_mode or 'auto').strip().lower()
    if q_mode not in ('auto', 'best', 'cap'):
        q_mode = 'auto'
    pref_h = (
        int(preferred_height)
        if isinstance(preferred_height, (int, float))
        and not isinstance(preferred_height, bool)
        and preferred_height > 0
        else None
    )
    if pref_h is None and q_mode == 'auto':
        canonical = json.dumps([(url or '').strip(), (referer or '').strip()], separators=(',', ':'))
    else:
        canonical = json.dumps(
            [(url or '').strip(), (referer or '').strip(), pref_h, q_mode],
            separators=(',', ':'),
        )
    return hashlib.sha256(canonical.encode('utf-8')).hexdigest()


def _get_offline_single_flight_lock(cache_key: str) -> asyncio.Lock:
    loop = asyncio.get_running_loop()
    locks = _offline_loop_locks.get(loop)
    if locks is None:
        locks = {}
        _offline_loop_locks[loop] = locks
    lock = locks.get(cache_key)
    if lock is None:
        lock = asyncio.Lock()
        locks[cache_key] = lock
    return lock


def _pin_offline_key(cache_key: str) -> None:
    _offline_active_keys[cache_key] = _offline_active_keys.get(cache_key, 0) + 1


def _unpin_offline_key(cache_key: str) -> None:
    remaining = _offline_active_keys.get(cache_key, 0) - 1
    if remaining <= 0:
        _offline_active_keys.pop(cache_key, None)
    else:
        _offline_active_keys[cache_key] = remaining


def _make_offline_etag(cache_key: str, stat_result: os.stat_result) -> str:
    return f'"{cache_key[:16]}-{stat_result.st_size:x}-{stat_result.st_mtime_ns:x}"'


def _touch_offline_atime(path: Path, stat_result: os.stat_result, now: float | None = None) -> None:
    ts = time.time() if now is None else now
    try:
        os.utime(path, (ts, stat_result.st_mtime))
    except OSError:
        pass


def _parse_byte_range(range_header: str | None, total_size: int) -> tuple[str, tuple[int, int] | None]:
    """Parse a single HTTP byte Range header per RFC 9110.

    Returns ('none', None), ('ok', (start, end)), or ('unsatisfiable', None).
    """
    if not range_header:
        return ('none', None)
    raw = range_header.strip()
    if not raw.lower().startswith('bytes='):
        return ('none', None)
    spec = raw[6:].strip()
    if not spec or ',' in spec:
        return ('none', None)
    if '-' not in spec:
        return ('none', None)
    start_str, end_str = spec.split('-', 1)
    start_str = start_str.strip()
    end_str = end_str.strip()
    if total_size <= 0:
        return ('unsatisfiable', None)
    if not start_str and not end_str:
        return ('none', None)
    if not start_str:
        # Suffix range: bytes=-N
        if not end_str.isdigit():
            return ('none', None)
        suffix = int(end_str)
        if suffix <= 0:
            return ('unsatisfiable', None)
        if suffix >= total_size:
            return ('ok', (0, total_size - 1))
        return ('ok', (total_size - suffix, total_size - 1))
    if not start_str.isdigit():
        return ('none', None)
    start = int(start_str)
    if start >= total_size:
        return ('unsatisfiable', None)
    if not end_str:
        return ('ok', (start, total_size - 1))
    if not end_str.isdigit():
        return ('none', None)
    end = int(end_str)
    if end < start:
        return ('unsatisfiable', None)
    return ('ok', (start, min(end, total_size - 1)))


def _if_range_matches(if_range_header: str | None, etag: str, mtime: float) -> bool:
    if not if_range_header:
        return True
    token = if_range_header.strip()
    if not token:
        return True
    if token.startswith('"') or token.startswith('W/'):
        # RFC 9110 requires strong comparison for If-Range ETags.
        if token.startswith('W/'):
            return False
        return token == etag
    try:
        parsed = parsedate_to_datetime(token)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return int(mtime) <= int(parsed.timestamp())
    except (TypeError, ValueError, OverflowError):
        return False


def _cleanup_offline_mp4_cache(
    cache_dir: Path,
    *,
    now: float | None = None,
    ttl_seconds: float | None = None,
    max_bytes: int | None = None,
    max_files: int | None = None,
    protected_keys: set[str] | None = None,
) -> list[Path]:
    """Evict stale .part files, expired .mp4 entries (TTL), and excess entries (LRU)."""
    if not cache_dir.is_dir():
        return []
    ts = time.time() if now is None else now
    env_ttl, env_max_bytes, env_max_files = _get_offline_cache_limits()
    ttl = env_ttl if ttl_seconds is None else ttl_seconds
    limit_bytes = env_max_bytes if max_bytes is None else max_bytes
    limit_files = env_max_files if max_files is None else max_files
    protected = set(_offline_active_keys.keys())
    protected.update(_prune_offline_leases())
    if protected_keys:
        protected.update(protected_keys)

    removed: list[Path] = []
    mp4_entries: list[tuple[float, float, int, str, Path]] = []

    try:
        items = list(cache_dir.iterdir())
    except OSError:
        return []

    for entry in items:
        try:
            if not entry.is_file():
                continue
            name = entry.name
            if name.endswith('.part'):
                stem_key = name.split('.', 1)[0]
                if stem_key in protected:
                    continue
                st = entry.stat()
                if ts - st.st_mtime >= OFFLINE_MP4_PART_STALE_SECONDS:
                    entry.unlink(missing_ok=True)
                    removed.append(entry)
                continue
            if not name.endswith('.mp4'):
                continue
            key = name[:-4]
            st = entry.stat()
            if st.st_size <= 0:
                if key not in protected:
                    entry.unlink(missing_ok=True)
                    removed.append(entry)
                continue
            if ttl > 0 and (ts - st.st_mtime) >= ttl and key not in protected:
                entry.unlink(missing_ok=True)
                removed.append(entry)
                continue
            mp4_entries.append((st.st_atime, st.st_mtime, st.st_size, key, entry))
        except OSError:
            continue

    total_bytes = sum(item[2] for item in mp4_entries)
    total_files = len(mp4_entries)
    if (limit_bytes > 0 and total_bytes > limit_bytes) or (limit_files > 0 and total_files > limit_files):
        # Evict oldest access time (LRU) first, breaking ties by oldest mtime.
        mp4_entries.sort(key=lambda item: (item[0], item[1], item[3]))
        for _, _, size, key, entry in mp4_entries:
            over_bytes = limit_bytes > 0 and total_bytes > limit_bytes
            over_files = limit_files > 0 and total_files > limit_files
            if not (over_bytes or over_files):
                break
            if key in protected:
                continue
            try:
                entry.unlink(missing_ok=True)
                removed.append(entry)
                total_bytes -= size
                total_files -= 1
            except OSError:
                continue

    return removed


def _is_fmp4_hls_url(u: str) -> bool:
    """Detect fMP4 HLS playlists (init + .m4s) where plain -c copy must run before aac_adtstoasc."""
    low = (u or '').lower()
    return any(marker in low for marker in (
        '.mp4/master.m3u8',
        '.mp4/index-',
        'media=hls4',
        '.m4s',
        '_tpl_.',
        '.mp4.m3u8',
    ))


def _is_hevc_codec_hint(codec: str | None) -> bool:
    low = (codec or '').strip().lower()
    return any(tok in low for tok in ('hevc', 'h265', 'x265', 'hvc1', 'hev1'))


def _is_opus_or_vorbis_hint(codec: str | None) -> bool:
    low = (codec or '').strip().lower()
    return low in ('opus', 'vorbis') or low.startswith(('opus', 'vorbis'))


def _is_ac3_or_eac3_hint(codec: str | None) -> bool:
    low = (codec or '').strip().lower()
    return low in ('ac3', 'eac3', 'ec-3', 'ac-3') or low.startswith(('ac3', 'eac3'))


def _build_offline_ffmpeg_attempts(
    ffmpeg_bin: str,
    video_url: str,
    audio_url: str | None,
    referer: str,
    output_path: Path,
    headers_fn=None,
    *,
    video_codec_hint: str | None = None,
    audio_codec_hint: str | None = None,
) -> list[list[str]]:
    """Build ordered ffmpeg command candidates tailored to HLS, DASH _mux_audio, or progressive inputs.

    Never emits -tag:v hvc1 unless the video codec hint confirms HEVC.
    Preserves INV-019 ordering for fMP4 HLS (plain copy before aac_adtstoasc).
    """

    def _ffmpeg_headers_str(target_u: str, ref_u: str) -> str:
        hdrs: dict[str, str] = {}
        if callable(headers_fn):
            try:
                raw_h = headers_fn(target_u, ref_u or target_u) or {}
                for k, v in raw_h.items():
                    if k.lower() in ('user-agent', 'referer', 'cookie', 'origin', 'accept', 'accept-language') and v:
                        hdrs[k] = str(v)
            except Exception as exc:
                _offline_logger.debug('offline ffmpeg headers_fn failed: %s', exc)
        if ref_u and ref_u.startswith(('http://', 'https://')) and not any(k.lower() == 'referer' for k in hdrs):
            hdrs['Referer'] = ref_u
        return ''.join(f'{k}: {v}\r\n' for k, v in hdrs.items())

    is_hls = _is_hls_url(video_url)
    v_tag_args = ['-tag:v', 'hvc1'] if _is_hevc_codec_hint(video_codec_hint) else []
    need_aac_audio = _is_opus_or_vorbis_hint(audio_codec_hint)
    skip_adtstoasc = _is_ac3_or_eac3_hint(audio_codec_hint) or need_aac_audio

    base = [
        ffmpeg_bin, '-hide_banner', '-loglevel', 'warning', '-nostats', '-progress', 'pipe:1', '-y',
        '-rw_timeout', '30000000',
        '-reconnect', '1', '-reconnect_streamed', '1',
        '-reconnect_on_network_error', '1',
        '-reconnect_on_http_error', '408,429,500,502,503,504',
        '-reconnect_delay_max', '5',
    ]
    if is_hls:
        base += ['-http_persistent', '0', '-http_multiple', '0', '-max_reload', '10', '-m3u8_hold_counters', '10']
        if _ffmpeg_demuxer_supports_flag(ffmpeg_bin, 'hls', 'seg_max_retry'):
            base += ['-seg_max_retry', '5']
    h_vid = _ffmpeg_headers_str(video_url, referer)
    if h_vid:
        base += ['-headers', h_vid]
    base += ['-i', video_url]

    if audio_url:
        base += [
            '-rw_timeout', '30000000',
            '-reconnect', '1', '-reconnect_streamed', '1',
            '-reconnect_on_network_error', '1',
            '-reconnect_on_http_error', '408,429,500,502,503,504',
            '-reconnect_delay_max', '5',
        ]
        if _is_hls_url(audio_url):
            base += ['-http_persistent', '0', '-http_multiple', '0', '-max_reload', '10', '-m3u8_hold_counters', '10']
            if _ffmpeg_demuxer_supports_flag(ffmpeg_bin, 'hls', 'seg_max_retry'):
                base += ['-seg_max_retry', '5']
        h_aud = _ffmpeg_headers_str(audio_url, referer)
        if h_aud:
            base += ['-headers', h_aud]
        base += ['-i', audio_url]
        aac_cmd = [
            *base, '-fflags', '+genpts', '-map', '0:v:0', '-map', '1:a:0',
            '-c:v', 'copy', *v_tag_args, '-c:a', 'aac', '-b:a', '192k', '-ac', '2',
            '-shortest', '-movflags', '+faststart', '-f', 'mp4', str(output_path),
        ]
        if need_aac_audio:
            return [aac_cmd]
        return [
            [
                *base, '-fflags', '+genpts', '-map', '0:v:0', '-map', '1:a:0',
                '-c:v', 'copy', *v_tag_args, '-c:a', 'copy',
                '-shortest', '-movflags', '+faststart', '-f', 'mp4', str(output_path),
            ],
            aac_cmd,
        ]

    map_args = ['-fflags', '+genpts', '-map', '0:v:0', '-map', '0:a:0?']
    aac_single_cmd = [
        *base, *map_args, '-c:v', 'copy', *v_tag_args,
        '-c:a', 'aac', '-b:a', '192k', '-ac', '2',
        '-movflags', '+faststart', '-f', 'mp4', str(output_path),
    ]
    plain_copy_cmd = [
        *base, *map_args, '-c', 'copy', *v_tag_args,
        '-movflags', '+faststart', '-f', 'mp4', str(output_path),
    ]
    adts_copy_cmd = [
        *base, *map_args, '-c', 'copy', *v_tag_args,
        '-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart', '-f', 'mp4', str(output_path),
    ]

    if need_aac_audio:
        return [aac_single_cmd]

    if is_hls:
        if _is_fmp4_hls_url(video_url):
            # 1) Plain copy FIRST for fMP4 HLS (init + .m4s) per INV-019
            attempts = [plain_copy_cmd]
            if not skip_adtstoasc:
                attempts.append(adts_copy_cmd)
            attempts.append(aac_single_cmd)
            return attempts
        attempts = []
        if not skip_adtstoasc:
            # 1) ADTS->ASC filter first for classic MPEG-TS HLS
            attempts.append(adts_copy_cmd)
        attempts.append(plain_copy_cmd)
        attempts.append(aac_single_cmd)
        return attempts

    return [plain_copy_cmd, aac_single_cmd]


_EXTINF_RE = re.compile(r'#EXTINF:\s*([0-9]+(?:\.[0-9]+)?)', re.IGNORECASE)
_BANDWIDTH_RE = re.compile(r'BANDWIDTH=(\d+)', re.IGNORECASE)
_RESOLUTION_RE = re.compile(r'RESOLUTION=(\d+)x(\d+)', re.IGNORECASE)
_CODECS_ATTR_RE = re.compile(r'CODECS="([^"]+)"', re.IGNORECASE)
_AUDIO_GROUP_RE = re.compile(r'AUDIO="([^"]+)"', re.IGNORECASE)
_GROUP_ID_RE = re.compile(r'GROUP-ID="([^"]+)"', re.IGNORECASE)
_URI_ATTR_RE = re.compile(r'URI="([^"]+)"', re.IGNORECASE)
_OUT_TIME_RE = re.compile(r'^(?P<h>\d+):(?P<m>\d+):(?P<s>\d+(?:\.\d+)?)$')

_OFFLINE_PROGRESS_LOCK = threading.Lock()
_OFFLINE_PROGRESS: dict[str, dict[str, object]] = {}
_OFFLINE_PROGRESS_TERMINAL_TTL_S = 300.0
_OFFLINE_PROGRESS_STALE_TTL_S = 1800.0
_OFFLINE_PROGRESS_MAX_ENTRIES = 512


@functools.lru_cache(maxsize=4)
def _ffmpeg_demuxer_supports_flag(ffmpeg_bin: str, demuxer: str, flag: str) -> bool:
    try:
        res = subprocess.run(
            [ffmpeg_bin, '-hide_banner', '-h', f'demuxer={demuxer}'],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        return flag in (res.stdout + '\n' + res.stderr)
    except Exception:
        return False


def _collect_offline_headers_dict(video_url: str, referer: str, headers_fn=None) -> dict[str, str]:
    hdrs: dict[str, str] = {}
    if callable(headers_fn):
        try:
            raw_h = headers_fn(video_url, referer or video_url) or {}
            for k, v in raw_h.items():
                if k.lower() in ('user-agent', 'referer', 'cookie', 'origin', 'accept', 'accept-language') and v:
                    hdrs[k] = str(v)
        except Exception:
            pass
    if referer and referer.startswith(('http://', 'https://')) and not any(k.lower() == 'referer' for k in hdrs):
        hdrs['Referer'] = referer
    return hdrs


def parse_hls_playlist_duration_text(text: str) -> float | None:
    """Return summed #EXTINF durations for a VOD media playlist (must have #EXT-X-ENDLIST)."""
    if not text or '#EXT-X-ENDLIST' not in text.upper():
        return None
    vals = [float(v) for v in _EXTINF_RE.findall(text)]
    total = sum(vals)
    return round(total, 3) if total > 0 else None


async def _fetch_text_safe_async(url: str, headers: dict[str, str] | None = None, timeout: float = 12.0) -> str | None:
    """Fetch bounded UTF-8 text via DNS-pinned PublicNetworkBackend (directory_pool) with safe redirect checks."""
    max_bytes = 2 * 1024 * 1024
    try:
        current = https_url(url)
        safety = get_content_safety_service()
        safety.assert_url_allowed(current, allow_safe_asset_rescue=True)
        safe_hdrs = {
            str(k): str(v)
            for k, v in (headers or {}).items()
            if isinstance(k, str) and isinstance(v, str) and k.lower() in ('user-agent', 'referer', 'origin', 'accept', 'accept-language', 'cookie')
        }
        safe_hdrs.setdefault('Accept-Encoding', 'identity')
        req_timeout = max(2.0, min(float(timeout), 30.0))
        async with asyncio.timeout(req_timeout):
            async with directory_pool() as pool:
                for _ in range(5):
                    req_hdrs = _hls_request_headers(current, safe_hdrs, url)
                    async with pool.stream(
                        'GET',
                        current,
                        headers=req_hdrs,
                        extensions={'timeout': {'connect': 8.0, 'read': req_timeout, 'write': 8.0, 'pool': 5.0}},
                    ) as response:
                        resp_hdrs = {k.decode('ascii', errors='ignore').lower(): v.decode('latin-1', errors='replace') for k, v in response.headers}
                        if response.status in (301, 302, 303, 307, 308):
                            loc = resp_hdrs.get('location', '')
                            if not loc:
                                return None
                            next_url = https_url(urljoin(current, loc))
                            safety.assert_url_allowed(next_url, allow_safe_asset_rescue=True)
                            current = next_url
                            continue
                        if response.status != 200:
                            return None
                        body = bytearray()
                        async for chunk in response.aiter_stream():
                            if not chunk:
                                continue
                            body.extend(chunk)
                            if len(body) >= max_bytes:
                                del body[max_bytes:]
                                break
                        return body.decode('utf-8', errors='replace')
    except Exception:
        return None
    return None


def _fetch_text_sync(url: str, headers: dict[str, str] | None = None, timeout: float = 12.0) -> str | None:
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        try:
            return asyncio.run(_fetch_text_safe_async(url, headers=headers, timeout=timeout))
        except Exception:
            return None
    # Called unexpectedly inside an active event loop: run isolated in a worker thread.
    result: dict[str, str | None] = {'text': None}

    def _worker() -> None:
        try:
            result['text'] = asyncio.run(_fetch_text_safe_async(url, headers=headers, timeout=timeout))
        except Exception:
            result['text'] = None

    t = threading.Thread(target=_worker, daemon=True)
    t.start()
    t.join(timeout=max(2.0, min(float(timeout), 30.0)) + 2.0)
    return result['text']


def select_hls_variant_for_quality(
    master_text: str,
    base_url: str,
    *,
    preferred_height: int | None = None,
    quality_mode: str = 'auto',
) -> tuple[str | None, str | None]:
    """Select the best iOS-compatible (H.264 preferred over AV1/HEVC/VP9) HLS variant and optional audio group URI."""
    if not master_text or '#EXT-X-STREAM-INF' not in master_text:
        return (None, None)

    lines = [ln.strip() for ln in master_text.splitlines() if ln.strip()]
    audio_groups: dict[str, str] = {}
    for line in lines:
        if line.upper().startswith('#EXT-X-MEDIA:') and 'TYPE=AUDIO' in line.upper():
            gm = _GROUP_ID_RE.search(line)
            um = _URI_ATTR_RE.search(line)
            if gm and um:
                grp = gm.group(1)
                if grp not in audio_groups or 'DEFAULT=YES' in line.upper():
                    audio_groups[grp] = urljoin(base_url, um.group(1))

def _split_hls_codecs(codecs_attr: str | None) -> tuple[str | None, str | None]:
    """Split an RFC 8216 CODECS attribute into (video_codec_token, audio_codec_token)."""
    if not codecs_attr:
        return (None, None)
    v_tok: str | None = None
    a_tok: str | None = None
    for raw in codecs_attr.split(','):
        tok = raw.strip().lower()
        if not tok:
            continue
        if a_tok is None and tok.startswith(('mp4a', 'aac', 'ac-3', 'ac3', 'ec-3', 'eac3', 'opus', 'vorbis', 'flac', 'mp3')):
            a_tok = tok
        elif v_tok is None and tok.startswith(('avc1', 'avc3', 'h264', 'hvc1', 'hev1', 'hevc', 'h265', 'vp09', 'vp9', 'vp08', 'vp8', 'av01', 'av1')):
            v_tok = tok
    return (v_tok, a_tok)


def select_hls_variant_for_quality_with_codecs(
    master_text: str,
    base_url: str,
    *,
    preferred_height: int | None = None,
    quality_mode: str = 'auto',
) -> tuple[str | None, str | None, str | None, str | None]:
    """Pick an HLS variant matching quality policy and return (video_url, audio_url, vcodec, acodec)."""
    if not master_text or '#EXT-X-STREAM-INF' not in master_text:
        return (None, None, None, None)

    lines = [ln.strip() for ln in master_text.splitlines() if ln.strip()]
    audio_groups: dict[str, str] = {}
    for line in lines:
        if not line.upper().startswith('#EXT-X-MEDIA:'):
            continue
        if 'TYPE=AUDIO' not in line.upper():
            continue
        gid_m = _GROUP_ID_RE.search(line)
        uri_m = _URI_ATTR_RE.search(line)
        if gid_m and uri_m:
            audio_groups.setdefault(gid_m.group(1), urljoin(base_url, uri_m.group(1)))

    variants: list[tuple[int, int, int, tuple[str, str | None, str | None, str | None]]] = []
    for idx, line in enumerate(lines):
        if not line.upper().startswith('#EXT-X-STREAM-INF'):
            continue
        target = ''
        for j in range(idx + 1, len(lines)):
            if not lines[j].startswith('#'):
                target = lines[j]
                break
        if not target:
            continue
        variant_url = urljoin(base_url, target)
        bw_m = _BANDWIDTH_RE.search(line)
        bw = int(bw_m.group(1)) if bw_m else 0
        res_m = _RESOLUTION_RE.search(line)
        height = int(res_m.group(2)) if res_m else 0
        if height <= 0:
            hm = re.search(r'(?:^|[/_.-])(\d{3,4})p(?=[/_.\-?]|$)', variant_url.lower())
            if hm and 144 <= int(hm.group(1)) <= 4320:
                height = int(hm.group(1))
        codecs_m = _CODECS_ATTR_RE.search(line)
        codecs_attr = codecs_m.group(1) if codecs_m else ''
        v_tok, a_tok = _split_hls_codecs(codecs_attr)
        # iOS/Safari offline ranking: avc1/h264 (4) > unknown (3) > hevc/hvc1 (2) > vp9 (1) > av1 (0)
        c_rank = _offline_ios_codec_rank(codecs_attr, variant_url)

        aud_m = _AUDIO_GROUP_RE.search(line)
        aud_url = audio_groups.get(aud_m.group(1)) if aud_m else None
        variants.append((height, c_rank, bw, (variant_url, aud_url, v_tok, a_tok)))

    if not variants:
        return (None, None, None, None)

    chosen = _pick_quality_entry(variants, preferred_height=preferred_height, quality_mode=quality_mode)
    return chosen  # type: ignore[return-value]


def select_hls_variant_for_quality(
    master_text: str,
    base_url: str,
    *,
    preferred_height: int | None = None,
    quality_mode: str = 'auto',
) -> tuple[str | None, str | None]:
    v_url, a_url, _vc, _ac = select_hls_variant_for_quality_with_codecs(
        master_text,
        base_url,
        preferred_height=preferred_height,
        quality_mode=quality_mode,
    )
    return (v_url, a_url)


def parse_hls_expected_duration(
    playlist_url: str,
    headers: dict[str, str] | None = None,
    timeout: float = 12.0,
) -> float | None:
    """Fetch HLS master/media playlist and sum VOD #EXTINF durations in seconds."""
    text = _fetch_text_sync(playlist_url, headers=headers, timeout=timeout)
    if not text:
        return None

    if '#EXT-X-STREAM-INF' in text:
        best_url, _ = select_hls_variant_for_quality(text, playlist_url, quality_mode='best')
        if best_url:
            child_text = _fetch_text_sync(best_url, headers=headers, timeout=timeout)
            if not child_text:
                return None
            text = child_text
    return parse_hls_playlist_duration_text(text)


def _probe_media_streams(
    ffprobe_bin: str | None,
    media_path: Path,
    timeout: float = 15.0,
) -> dict[str, object] | None:
    """Inspect video/audio codecs, tags, pixel format, level and duration via ffprobe JSON."""
    if not ffprobe_bin or not media_path.is_file():
        return None
    try:
        if media_path.stat().st_size <= 0:
            return None
        res = subprocess.run(
            [
                ffprobe_bin, '-v', 'error',
                '-print_format', 'json',
                '-show_format',
                '-show_streams',
                str(media_path),
            ],
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        if res.returncode != 0 or not res.stdout.strip():
            _offline_logger.warning(
                '[OFFLINE-MP4] ffprobe_streams_failed path=%s rc=%s',
                media_path.name, res.returncode,
            )
            return None
        data = json.loads(res.stdout)
        streams = data.get('streams') if isinstance(data, dict) else None
        fmt = data.get('format') if isinstance(data, dict) else None
        if not isinstance(streams, list):
            return None

        v_stream = next(
            (s for s in streams if isinstance(s, dict) and s.get('codec_type') == 'video'),
            None,
        )
        a_stream = next(
            (s for s in streams if isinstance(s, dict) and s.get('codec_type') == 'audio'),
            None,
        )

        def _opt_float(val: object) -> float | None:
            try:
                f = float(val)  # type: ignore[arg-type]
                return f if f > 0 else None
            except (TypeError, ValueError):
                return None

        def _opt_int(val: object) -> int | None:
            try:
                return int(val)  # type: ignore[arg-type]
            except (TypeError, ValueError):
                return None

        dur = _opt_float(fmt.get('duration') if isinstance(fmt, dict) else None)
        if dur is None and isinstance(v_stream, dict):
            dur = _opt_float(v_stream.get('duration'))
        if dur is None and isinstance(a_stream, dict):
            dur = _opt_float(a_stream.get('duration'))

        return {
            'video_codec': (str(v_stream.get('codec_name') or '').strip().lower() or None) if isinstance(v_stream, dict) else None,
            'video_tag': (str(v_stream.get('codec_tag_string') or '').strip().lower() or None) if isinstance(v_stream, dict) else None,
            'profile': (str(v_stream.get('profile') or '').strip() or None) if isinstance(v_stream, dict) else None,
            'level': _opt_int(v_stream.get('level')) if isinstance(v_stream, dict) else None,
            'pix_fmt': (str(v_stream.get('pix_fmt') or '').strip().lower() or None) if isinstance(v_stream, dict) else None,
            'width': _opt_int(v_stream.get('width')) if isinstance(v_stream, dict) else None,
            'height': _opt_int(v_stream.get('height')) if isinstance(v_stream, dict) else None,
            'audio_codec': (str(a_stream.get('codec_name') or '').strip().lower() or None) if isinstance(a_stream, dict) else None,
            'audio_channels': _opt_int(a_stream.get('channels')) if isinstance(a_stream, dict) else None,
            'duration_sec': dur,
            'format_name': (str(fmt.get('format_name') or '').strip().lower() or None) if isinstance(fmt, dict) else None,
        }
    except Exception as exc:
        _offline_logger.warning('[OFFLINE-MP4] ffprobe_streams_error path=%s err=%s', media_path.name, exc)
        return None


def _evaluate_ios_compatibility(probe: dict[str, object] | None) -> tuple[bool, str | None]:
    """Check whether probed stream parameters are natively playable on iOS Safari."""
    if not probe:
        return True, None
    v_codec = str(probe.get('video_codec') or '').lower()
    if v_codec in ('vp9', 'av1'):
        return False, f'codec_incompatible_ios:{v_codec}'
    if v_codec == 'hevc':
        pix_fmt = str(probe.get('pix_fmt') or '').lower()
        if pix_fmt and pix_fmt not in ('yuv420p', 'yuv420p10le', 'yuvj420p'):
            return False, f'hevc_pix_fmt_incompatible_ios:{pix_fmt}'
        level = probe.get('level')
        if isinstance(level, int) and level > 153:
            return False, f'hevc_level_incompatible_ios:{level}'
        v_tag = str(probe.get('video_tag') or '').lower()
        if v_tag != 'hvc1':
            return False, 'hevc_tag_not_hvc1'
    return True, None


def _duration_drift_ok(actual_dur: float | None, ref_dur: float | None) -> bool:
    """Strict post-remux duration gate: |actual - ref| <= max(1.5, min(ref * 0.05, 10.0))."""
    if not ref_dur or ref_dur <= 0:
        return True
    if not actual_dur or actual_dur <= 0:
        return False
    tol = max(1.5, min(ref_dur * 0.05, 10.0))
    return abs(actual_dur - ref_dur) <= tol


def _ensure_ios_compatible_mp4(
    ffmpeg_bin: str | None,
    ffprobe_bin: str | None,
    input_path: Path,
    *,
    source_duration: float | None = None,
    cache_key: str = '',
) -> tuple[Path, dict[str, object] | None]:
    """Probe every saved MP4 and perform zero-video-reencode re-tag/audio fix when needed for iOS Safari."""
    if not input_path.is_file() or input_path.stat().st_size <= 0:
        raise ValueError('offline_output_empty')
    pre_probe = _probe_media_streams(ffprobe_bin, input_path)
    if not pre_probe:
        return input_path, None

    v_codec = str(pre_probe.get('video_codec') or '').lower()
    v_tag = str(pre_probe.get('video_tag') or '').lower()
    a_codec = str(pre_probe.get('audio_codec') or '').lower()
    if not v_codec:
        raise ValueError('offline_output_missing_video_stream')

    needs_hvc1_retag = v_codec == 'hevc' and v_tag != 'hvc1'
    needs_audio_aac = a_codec in ('opus', 'vorbis')
    if not (needs_hvc1_retag or needs_audio_aac):
        return input_path, pre_probe

    if not ffmpeg_bin:
        _offline_logger.warning(
            '[OFFLINE-MP4] retag_skipped_no_ffmpeg key=%s v=%s tag=%s a=%s',
            cache_key[:12], v_codec, v_tag, a_codec,
        )
        return input_path, pre_probe

    in_size = input_path.stat().st_size
    free_bytes = shutil.disk_usage(input_path.parent).free
    required_bytes = int(in_size * 2.2)
    if free_bytes < required_bytes:
        raise OSError(f'insufficient_disk_space_for_remux: need {required_bytes} bytes, have {free_bytes}')

    retag_tmp = input_path.parent / f'{input_path.stem}.hvc1.{uuid.uuid4().hex[:8]}.tmp'
    cmd = [
        ffmpeg_bin, '-hide_banner', '-loglevel', 'error', '-y',
        '-i', str(input_path),
        '-map', '0:v:0', '-map', '0:a:0?',
        '-fflags', '+genpts',
        '-c:v', 'copy',
    ]
    if v_codec == 'hevc':
        cmd += ['-tag:v', 'hvc1']
    if needs_audio_aac:
        cmd += ['-c:a', 'aac', '-b:a', '192k', '-ac', '2']
    else:
        cmd += ['-c:a', 'copy']
    cmd += ['-movflags', '+faststart', '-f', 'mp4', str(retag_tmp)]

    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=180, check=False)
        if res.returncode != 0 or not retag_tmp.is_file() or retag_tmp.stat().st_size <= 0:
            err_msg = (res.stderr or '').strip()[-240:] or f'rc={res.returncode}'
            raise ValueError(f'offline_retag_failed: {err_msg}')
        post_probe = _probe_media_streams(ffprobe_bin, retag_tmp)
        if not post_probe or not post_probe.get('video_codec'):
            raise ValueError('offline_retag_invalid_output')
        if a_codec and not post_probe.get('audio_codec'):
            raise ValueError('offline_retag_dropped_audio')
        if str(post_probe.get('video_codec') or '').lower() == 'hevc' and str(post_probe.get('video_tag') or '').lower() != 'hvc1':
            raise ValueError('offline_retag_hevc_tag_missing')
        ref_dur = source_duration if (source_duration and source_duration > 0) else (
            float(pre_probe['duration_sec']) if isinstance(pre_probe.get('duration_sec'), (int, float)) else None
        )
        post_dur = float(post_probe['duration_sec']) if isinstance(post_probe.get('duration_sec'), (int, float)) else None
        if not _duration_drift_ok(post_dur, ref_dur):
            raise ValueError(f'offline_retag_duration_drift: got={post_dur} ref={ref_dur}')
        _atomic_replace_with_retry(retag_tmp, input_path, retries=6, base_delay=0.15)
        _offline_logger.info(
            '[OFFLINE-MP4] retagged_ios key=%s v=%s tag=%s->%s a=%s->%s',
            cache_key[:12], v_codec, v_tag, post_probe.get('video_tag'), a_codec, post_probe.get('audio_codec'),
        )
        return input_path, post_probe
    finally:
        retag_tmp.unlink(missing_ok=True)


def probe_media_duration(ffprobe_bin: str | None, media_path: Path, timeout: float = 15.0) -> float | None:
    """Measure actual media duration in seconds via ffprobe."""
    if not ffprobe_bin or not media_path.is_file():
        return None
    try:
        if media_path.stat().st_size <= 0:
            return None
        res = subprocess.run(
            [
                ffprobe_bin, '-v', 'error',
                '-show_entries', 'format=duration:stream=duration',
                '-of', 'default=noprint_wrappers=1:nokey=1',
                str(media_path),
            ],
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        if res.returncode != 0:
            return None
        vals: list[float] = []
        for line in res.stdout.splitlines():
            s = line.strip()
            if not s or s.upper() == 'N/A':
                continue
            try:
                v = float(s)
                if v > 0:
                    vals.append(v)
            except ValueError:
                continue
        return max(vals) if vals else None
    except Exception:
        return None


def is_output_complete(
    actual_duration: float | None,
    expected_duration: float | None,
    *,
    min_expected_to_enforce: float = 20.0,
    min_ratio: float = 0.90,
) -> tuple[bool, str | None]:
    """Reject truncated outputs when expected VOD duration is known (>= 20s) and actual < 90%."""
    if expected_duration is None or expected_duration < min_expected_to_enforce:
        return True, None
    if actual_duration is None or actual_duration <= 0:
        return False, f'ffmpeg_truncated_output: got 0.0s of expected {expected_duration:.1f}s'
    if actual_duration < expected_duration * min_ratio:
        return False, f'ffmpeg_truncated_output: got {actual_duration:.1f}s of expected {expected_duration:.1f}s'
    return True, None


def _build_ytdlp_hls_fallback_cmd(
    ytdlp_bin: str,
    ffmpeg_bin: str,
    video_url: str,
    output_path: Path,
    headers: dict[str, str] | None = None,
    *,
    preferred_height: int | None = None,
    quality_mode: str = 'auto',
) -> list[str]:
    cmd = [
        ytdlp_bin,
        '--no-playlist',
        '--no-part',
        '--socket-timeout', '20',
        '--abort-on-unavailable-fragments',
        '--fragment-retries', '10',
        '--file-access-retries', '5',
        '--retries', '5',
        '--concurrent-fragments', '4',
        '--ffmpeg-location', str(Path(ffmpeg_bin).parent),
        '--remux-video', 'mp4',
        '-o', str(output_path),
    ]
    q_mode = (quality_mode or 'auto').strip().lower()
    if q_mode == 'cap' and preferred_height and preferred_height > 0:
        h = int(preferred_height)
        cmd += [
            '-f',
            f'bv*[height<={h}][vcodec^=avc]+ba/bv*[height<={h}][vcodec^=hvc]+ba/bv*[height<={h}][vcodec^=hev]+ba/b[height<={h}]/bv*[height<={h}]+ba/b',
        ]
    elif q_mode == 'best':
        cmd += ['-f', 'bv*[vcodec^=avc]+ba/bv*[vcodec^=hvc]+ba/bv*[vcodec^=hev]+ba/bv*+ba/b']
    else:
        cmd += [
            '-f',
            'bv*[height<=1080][vcodec^=avc]+ba/bv*[height<=1080][vcodec^=hvc]+ba/bv*[height<=1080][vcodec^=hev]+ba/b[height<=1080]/bv*[height<=1080]+ba/b',
        ]
    for k, v in (headers or {}).items():
        if v:
            cmd += ['--add-headers', f'{k}: {v}']
    cmd.append(video_url)
    return cmd


def _offline_mp4_idle_payload() -> dict[str, object]:
    return {
        'status': 'idle',
        'percent': 0,
        'stage': 'idle',
        'elapsed_seconds': 0.0,
        'expected_duration': None,
        'current_seconds': 0.0,
        'detail': '',
    }


def _prune_offline_progress_locked(now: float) -> None:
    expired = []
    for key, entry in _OFFLINE_PROGRESS.items():
        age = now - float(entry.get('_updated_mono', now))
        ttl = _OFFLINE_PROGRESS_TERMINAL_TTL_S if entry.get('status') in ('ready', 'failed') else _OFFLINE_PROGRESS_STALE_TTL_S
        if age > ttl:
            expired.append(key)
    for key in expired:
        _OFFLINE_PROGRESS.pop(key, None)
    if len(_OFFLINE_PROGRESS) > _OFFLINE_PROGRESS_MAX_ENTRIES:
        oldest = sorted(_OFFLINE_PROGRESS.items(), key=lambda kv: float(kv[1].get('_updated_mono', 0.0)))
        for key, _ in oldest[: len(_OFFLINE_PROGRESS) - _OFFLINE_PROGRESS_MAX_ENTRIES]:
            _OFFLINE_PROGRESS.pop(key, None)


def _set_offline_progress(
    cache_key: str,
    *,
    status: str,
    stage: str,
    percent: int | None = None,
    expected_duration: float | None = None,
    current_seconds: float | None = None,
    detail: str | None = None,
    reset_clock: bool = False,
    urls: tuple[str, ...] | None = None,
    title: str | None = None,
    is_nsfw: bool | None = None,
) -> None:
    now = time.monotonic()
    with _OFFLINE_PROGRESS_LOCK:
        _prune_offline_progress_locked(now)
        prev = _OFFLINE_PROGRESS.get(cache_key)
        started = now if (prev is None or reset_clock) else float(prev.get('_started_mono', now))
        prev_pct = 0 if (prev is None or reset_clock) else int(prev.get('percent') or 0)
        new_pct = prev_pct if percent is None else max(0, min(100, int(percent)))
        if status == 'running' and not reset_clock:
            new_pct = max(prev_pct, new_pct)
        _OFFLINE_PROGRESS[cache_key] = {
            'status': status,
            'percent': new_pct,
            'stage': stage,
            'elapsed_seconds': round(max(0.0, now - started), 1),
            'expected_duration': (
                round(expected_duration, 2)
                if expected_duration is not None and expected_duration > 0
                else (None if reset_clock else (prev or {}).get('expected_duration'))
            ),
            'current_seconds': round(
                max(0.0, current_seconds if current_seconds is not None else (0.0 if reset_clock else float((prev or {}).get('current_seconds') or 0.0))),
                2,
            ),
            'detail': detail if detail is not None else ('' if reset_clock else str((prev or {}).get('detail') or '')),
            '_started_mono': started,
            '_updated_mono': now,
            '_urls': urls if urls is not None else (prev or {}).get('_urls', ()),
            '_title': title if title is not None else (prev or {}).get('_title', ''),
            '_is_nsfw': bool(is_nsfw) if is_nsfw is not None else bool((prev or {}).get('_is_nsfw', False)),
        }


def get_offline_mp4_progress(cache_key: str) -> dict[str, object]:
    now = time.monotonic()
    with _OFFLINE_PROGRESS_LOCK:
        _prune_offline_progress_locked(now)
        entry = _OFFLINE_PROGRESS.get(cache_key)
        if not entry:
            return _offline_mp4_idle_payload()
        elapsed = (
            round(max(0.0, now - float(entry.get('_started_mono', now))), 1)
            if entry.get('status') == 'running'
            else float(entry.get('elapsed_seconds') or 0.0)
        )
        return {
            'status': entry['status'],
            'percent': entry['percent'],
            'stage': entry['stage'],
            'elapsed_seconds': elapsed,
            'expected_duration': entry['expected_duration'],
            'current_seconds': entry['current_seconds'],
            'detail': entry['detail'],
        }


def _parse_ffmpeg_time_us(key: str, raw_val: str) -> int | None:
    val = raw_val.strip()
    if not val or val == 'N/A':
        return None
    if key in ('out_time_us', 'out_time_ms'):
        try:
            us = int(val)
            return us if us >= 0 else None
        except ValueError:
            return None
    if key == 'out_time':
        m = _OUT_TIME_RE.match(val)
        if not m:
            return None
        total_s = int(m.group('h')) * 3600 + int(m.group('m')) * 60 + float(m.group('s'))
        return int(total_s * 1_000_000)
    return None


async def _run_subprocess_with_progress(
    cmd: list[str],
    *,
    cache_key: str,
    expected_duration: float | None = None,
    stderr_limit_bytes: int = 64 * 1024,
    stall_timeout_seconds: float = OFFLINE_MP4_STALL_TIMEOUT_S,
    max_runtime_seconds: float | None = OFFLINE_MP4_MAX_RUNTIME_S,
) -> tuple[int, bytes]:
    expected_us = int(expected_duration * 1_000_000) if expected_duration and expected_duration > 0 else None
    exec_kwargs: dict[str, object] = {
        'stdout': asyncio.subprocess.PIPE,
        'stderr': asyncio.subprocess.PIPE,
    }
    if sys.platform == 'win32':
        exec_kwargs['creationflags'] = getattr(subprocess, 'CREATE_NO_WINDOW', 0)
    try:
        proc = await asyncio.create_subprocess_exec(*cmd, **exec_kwargs)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f'ffmpeg_start_failed: {exc}') from exc

    stdout = getattr(proc, 'stdout', None)
    stderr = getattr(proc, 'stderr', None)
    # Graceful fallback for _FakeProc mocks in unit tests that only implement communicate()
    if stdout is None or not callable(getattr(stdout, 'readline', None)):
        try:
            coro = proc.communicate()
            if max_runtime_seconds and max_runtime_seconds > 0:
                _, stderr_bytes = await asyncio.wait_for(coro, timeout=max_runtime_seconds)
            else:
                _, stderr_bytes = await coro
            return int(proc.returncode or 0), (stderr_bytes or b'')[-stderr_limit_bytes:]
        except BaseException:
            _kill_process_tree(proc)
            try:
                await proc.wait()
            except Exception:
                pass
            raise

    started_mono = time.monotonic()
    last_activity_mono = started_mono
    done_event = asyncio.Event()

    async def _read_progress() -> None:
        nonlocal last_activity_mono
        last_emit = 0.0
        while True:
            line_bytes = await stdout.readline()
            if not line_bytes:
                break
            last_activity_mono = time.monotonic()
            line = line_bytes.decode('utf-8', errors='ignore').strip()
            if '=' not in line:
                continue
            key, raw_val = line.split('=', 1)
            key = key.strip()
            if key in ('out_time_us', 'out_time_ms', 'out_time'):
                out_us = _parse_ffmpeg_time_us(key, raw_val)
                if out_us is None:
                    continue
                now = time.monotonic()
                if now - last_emit < 0.25:
                    continue
                last_emit = now
                cur_s = out_us / 1_000_000.0
                pct = max(1, min(99, int((out_us / expected_us) * 100))) if expected_us else None
                _set_offline_progress(
                    cache_key,
                    status='running',
                    stage='remuxing',
                    percent=pct,
                    current_seconds=cur_s,
                )
            elif key == 'progress' and raw_val.strip() == 'end':
                _set_offline_progress(cache_key, status='running', stage='remuxing', percent=99)

    async def _drain_stderr() -> bytes:
        nonlocal last_activity_mono
        if stderr is None or not callable(getattr(stderr, 'read', None)):
            return b''
        buf = bytearray()
        while True:
            chunk = await stderr.read(4096)
            if not chunk:
                break
            last_activity_mono = time.monotonic()
            buf.extend(chunk)
            if len(buf) > stderr_limit_bytes * 2:
                del buf[: len(buf) - stderr_limit_bytes]
        return bytes(buf[-stderr_limit_bytes:])

    async def _watchdog() -> None:
        if stall_timeout_seconds <= 0 and (not max_runtime_seconds or max_runtime_seconds <= 0):
            return
        poll_interval = max(0.05, min(2.0, stall_timeout_seconds / 4.0 if stall_timeout_seconds > 0 else 2.0))
        while not done_event.is_set():
            try:
                await asyncio.wait_for(done_event.wait(), timeout=poll_interval)
                return
            except asyncio.TimeoutError:
                now = time.monotonic()
                if max_runtime_seconds and max_runtime_seconds > 0 and (now - started_mono) >= max_runtime_seconds:
                    _kill_process_tree(proc)
                    raise TimeoutError(f'ffmpeg_max_runtime_exceeded: {int(max_runtime_seconds)}s')
                if stall_timeout_seconds > 0 and (now - last_activity_mono) >= stall_timeout_seconds:
                    _kill_process_tree(proc)
                    raise TimeoutError(f'ffmpeg_stall_timeout: no progress for {int(stall_timeout_seconds)}s')

    io_task = asyncio.ensure_future(asyncio.gather(_read_progress(), _drain_stderr()))
    watchdog_task = asyncio.ensure_future(_watchdog())
    try:
        done, _pending = await asyncio.wait({io_task, watchdog_task}, return_when=asyncio.FIRST_COMPLETED)
        if watchdog_task in done and not io_task.done():
            exc = watchdog_task.exception()
            if exc is not None:
                io_task.cancel()
                try:
                    await io_task
                except BaseException:
                    pass
                try:
                    await proc.wait()
                except Exception:
                    pass
                raise exc
        done_event.set()
        if not watchdog_task.done():
            watchdog_task.cancel()
            try:
                await watchdog_task
            except BaseException:
                pass
        _, err_bytes = await io_task
        rc = await proc.wait()
        return int(rc or 0), err_bytes
    except BaseException:
        done_event.set()
        for t in (io_task, watchdog_task):
            if not t.done():
                t.cancel()
                try:
                    await t
                except BaseException:
                    pass
        _kill_process_tree(proc)
        try:
            await proc.wait()
        except Exception:
            pass
        raise


async def _prepare_offline_mp4_cache_file(
    cache_key: str,
    video_url: str,
    audio_url: str | None,
    referer: str,
    *,
    headers_fn=None,
    expected_duration: float | None = None,
    preferred_height: int | None = None,
    quality_mode: str = 'auto',
) -> Path:
    """Return path to a complete cached MP4, remuxing once per key via single-flight lock."""
    cache_dir = _get_offline_cache_dir()
    final_path = cache_dir / f'{cache_key}.mp4'
    lock = _get_offline_single_flight_lock(cache_key)
    q_mode = (quality_mode or 'auto').strip().lower()
    if q_mode not in ('auto', 'best', 'cap'):
        q_mode = 'auto'
    pref_h = (
        int(preferred_height)
        if isinstance(preferred_height, (int, float))
        and not isinstance(preferred_height, bool)
        and preferred_height > 0
        else None
    )
    host_log = (urlsplit(video_url or '').hostname or '').lower()

    async with lock:
        _pin_offline_key(cache_key)
        try:
            cache_dir.mkdir(parents=True, exist_ok=True)
            now = time.time()
            ttl, _, _ = _get_offline_cache_limits()
            ffprobe_bin = shutil.which('ffprobe')
            headers_dict = _collect_offline_headers_dict(video_url, referer, headers_fn=headers_fn)
            safety = get_content_safety_service()

            eff_video_url = video_url
            eff_audio_url = audio_url
            eff_expected: float | None = (
                float(expected_duration)
                if expected_duration is not None and expected_duration > 0
                else None
            )

            # Fast-path cache hit BEFORE any remote HLS fetch or ffprobe (avoids CDN storms on Range chunks).
            if final_path.is_file():
                try:
                    st = final_path.stat()
                    lease_active = _has_active_offline_lease(cache_key, file_path=final_path, stat_result=st)
                    if st.st_size > 0 and (ttl <= 0 or (now - st.st_mtime) < ttl or lease_active):
                        # When no active lease exists yet and caller supplied expected_duration >= 20s,
                        # run a single ffprobe check once to evict any cold truncated cache file from disk.
                        if (not lease_active) and ffprobe_bin and eff_expected and eff_expected >= 20.0:
                            cached_dur = await asyncio.to_thread(probe_media_duration, ffprobe_bin, final_path)
                            ok_cached, reason_cached = is_output_complete(cached_dur, eff_expected)
                            if not ok_cached:
                                _offline_logger.warning(
                                    '[OFFLINE-MP4] Evicting truncated cache key=%s host=%s reason=%s',
                                    cache_key[:12], host_log, reason_cached,
                                )
                                try:
                                    final_path.unlink(missing_ok=True)
                                except OSError:
                                    pass
                            else:
                                _touch_offline_atime(final_path, st, now)
                                _grant_offline_lease(cache_key, file_path=final_path, stat_result=st)
                                _set_offline_progress(
                                    cache_key,
                                    status='ready',
                                    stage='ready',
                                    percent=100,
                                    current_seconds=cached_dur,
                                    detail='Ready',
                                    urls=(video_url, audio_url or '', referer or ''),
                                )
                                _offline_logger.info(
                                    '[OFFLINE-MP4] cache_hit key=%s host=%s quality=%s/%s size=%d dur=%s',
                                    cache_key[:12], host_log, q_mode, pref_h, st.st_size, cached_dur,
                                )
                                return final_path
                        else:
                            _touch_offline_atime(final_path, st, now)
                            _grant_offline_lease(cache_key, file_path=final_path, stat_result=st)
                            _set_offline_progress(
                                cache_key,
                                status='ready',
                                stage='ready',
                                percent=100,
                                detail='Ready',
                                urls=(video_url, audio_url or '', referer or ''),
                            )
                            _offline_logger.info(
                                '[OFFLINE-MP4] cache_hit key=%s host=%s quality=%s/%s size=%d lease=%s',
                                cache_key[:12], host_log, q_mode, pref_h, st.st_size, lease_active,
                            )
                            return final_path
                    elif not lease_active:
                        try:
                            final_path.unlink(missing_ok=True)
                        except OSError:
                            pass
                except OSError:
                    pass

            # Single master playlist fetch reused for BOTH quality-aware variant selection and VOD duration probe
            sel_vcodec_hint: str | None = None
            sel_acodec_hint: str | None = None
            if _is_hls_url(video_url) and not audio_url:
                master_text = await asyncio.to_thread(_fetch_text_sync, video_url, headers_dict)
                if master_text:
                    if '#EXT-X-STREAM-INF' in master_text:
                        sel_vid, sel_aud, sel_vcodec_hint, sel_acodec_hint = select_hls_variant_for_quality_with_codecs(
                            master_text,
                            video_url,
                            preferred_height=pref_h,
                            quality_mode=q_mode,
                        )
                        if sel_vid:
                            safety.assert_url_allowed(sel_vid, allow_safe_asset_rescue=True)
                            if sel_aud:
                                safety.assert_url_allowed(sel_aud, allow_safe_asset_rescue=True)
                            eff_video_url = sel_vid
                            eff_audio_url = sel_aud
                            if ffprobe_bin or eff_expected is None:
                                child_text = await asyncio.to_thread(_fetch_text_sync, sel_vid, headers_dict)
                                hls_dur = parse_hls_playlist_duration_text(child_text or '')
                                if hls_dur and hls_dur > 0:
                                    eff_expected = max(eff_expected, hls_dur) if eff_expected else hls_dur
                    else:
                        hls_dur = parse_hls_playlist_duration_text(master_text)
                        if hls_dur and hls_dur > 0:
                            eff_expected = max(eff_expected, hls_dur) if eff_expected else hls_dur
                elif ffprobe_bin or eff_expected is None:
                    hls_dur = await asyncio.to_thread(parse_hls_expected_duration, video_url, headers_dict)
                    if hls_dur and hls_dur > 0:
                        eff_expected = max(eff_expected, hls_dur) if eff_expected else hls_dur

            _cleanup_offline_mp4_cache(cache_dir, now=now, protected_keys={cache_key})

            ffmpeg_bin = _resolve_ffmpeg_bin()
            if not ffmpeg_bin:
                _set_offline_progress(cache_key, status='failed', stage='failed', detail='ffmpeg_unavailable', reset_clock=True)
                raise HTTPException(status_code=503, detail='ffmpeg_unavailable')

            _set_offline_progress(
                cache_key,
                status='running',
                stage='remuxing',
                percent=1,
                expected_duration=eff_expected,
                current_seconds=0.0,
                detail='Remuxing stream to MP4',
                reset_clock=True,
                urls=(video_url, audio_url or '', referer or ''),
            )
            _offline_logger.info(
                '[OFFLINE-MP4] start key=%s host=%s quality=%s/%s fmp4=%s has_audio=%s expected_dur=%s',
                cache_key[:12], host_log, q_mode, pref_h, _is_fmp4_hls_url(eff_video_url), bool(eff_audio_url), eff_expected,
            )

            part_path = cache_dir / f'{cache_key}.{uuid.uuid4().hex[:8]}.part'
            attempts = _build_offline_ffmpeg_attempts(
                ffmpeg_bin,
                eff_video_url,
                eff_audio_url,
                referer,
                part_path,
                headers_fn=headers_fn,
                video_codec_hint=sel_vcodec_hint,
                audio_codec_hint=sel_acodec_hint,
            )
            last_error = ''
            truncated_detected = False
            remux_sem = _get_offline_remux_semaphore()
            try:
                async with remux_sem:
                    for cmd in attempts:
                        part_path.unlink(missing_ok=True)
                        try:
                            rc, stderr_bytes = await _run_subprocess_with_progress(
                                cmd,
                                cache_key=cache_key,
                                expected_duration=eff_expected,
                            )
                        except TimeoutError as t_exc:
                            last_error = str(t_exc)
                            _offline_logger.warning(
                                '[OFFLINE-MP4] watchdog_timeout key=%s host=%s err=%s',
                                cache_key[:12], host_log, last_error,
                            )
                            continue
                        if rc == 0 and part_path.is_file():
                            try:
                                if part_path.stat().st_size > 0:
                                    _set_offline_progress(cache_key, status='running', stage='verifying', percent=99, detail='Verifying MP4 integrity')
                                    actual_dur = await asyncio.to_thread(probe_media_duration, ffprobe_bin, part_path) if ffprobe_bin else None
                                    ok_out, trunc_reason = is_output_complete(actual_dur, eff_expected) if ffprobe_bin else (True, None)
                                    if ok_out:
                                        try:
                                            _, post_ios_probe = await asyncio.to_thread(
                                                _ensure_ios_compatible_mp4,
                                                ffmpeg_bin,
                                                ffprobe_bin,
                                                part_path,
                                                source_duration=eff_expected,
                                                cache_key=cache_key,
                                            )
                                            ios_ok, ios_reason = _evaluate_ios_compatibility(post_ios_probe)
                                            if not ios_ok:
                                                _offline_logger.warning(
                                                    '[OFFLINE-MP4] ios_compat_warning key=%s reason=%s',
                                                    cache_key[:12], ios_reason,
                                                )
                                        except OSError as disk_exc:
                                            part_path.unlink(missing_ok=True)
                                            last_error = str(disk_exc)
                                            truncated_detected = True
                                            _offline_logger.warning(
                                                '[OFFLINE-MP4] ios_gate_disk_abort key=%s err=%s',
                                                cache_key[:12], last_error[:200],
                                            )
                                            break
                                        except Exception as retag_exc:
                                            part_path.unlink(missing_ok=True)
                                            last_error = str(retag_exc)
                                            _offline_logger.warning(
                                                '[OFFLINE-MP4] ios_gate_failed key=%s err=%s',
                                                cache_key[:12], last_error[:200],
                                            )
                                            continue
                                        _safe_replace_mp4(part_path, final_path, cache_key)
                                        st_new = final_path.stat()
                                        _touch_offline_atime(final_path, st_new, time.time())
                                        _grant_offline_lease(cache_key, file_path=final_path, stat_result=st_new)
                                        _cleanup_offline_mp4_cache(cache_dir, protected_keys={cache_key})
                                        _set_offline_progress(
                                            cache_key,
                                            status='ready',
                                            stage='ready',
                                            percent=100,
                                            current_seconds=actual_dur,
                                            detail='Ready',
                                            urls=(video_url, audio_url or '', referer or ''),
                                        )
                                        _offline_logger.info(
                                            '[OFFLINE-MP4] ready key=%s host=%s quality=%s/%s size=%d dur=%s expected=%s',
                                            cache_key[:12], host_log, q_mode, pref_h, st_new.st_size, actual_dur, eff_expected,
                                        )
                                        return final_path
                                    # Truncated output! Never cache; delete and break to yt-dlp fallback.
                                    part_path.unlink(missing_ok=True)
                                    last_error = trunc_reason or 'ffmpeg_truncated_output'
                                    truncated_detected = True
                                    _offline_logger.warning(
                                        '[OFFLINE-MP4] rejected_truncated key=%s host=%s reason=%s',
                                        cache_key[:12], host_log, last_error,
                                    )
                                    break
                            except OSError as exc:
                                last_error = str(exc)
                        else:
                            stderr_text = ''
                            if isinstance(stderr_bytes, (bytes, bytearray)):
                                stderr_text = stderr_bytes.decode('utf-8', errors='replace').strip()
                            last_error = stderr_text[-400:] or f'exit_code_{rc}'

                    # Secondary fallback: yt-dlp concurrent HLS fragment downloader with --abort-on-unavailable-fragments
                    ytdlp_bin = shutil.which('yt-dlp') if _is_hls_url(video_url) and not audio_url and 'insufficient_disk_space_for_remux' not in last_error else None
                    if ytdlp_bin:
                        part_path.unlink(missing_ok=True)
                        _set_offline_progress(cache_key, status='running', stage='remuxing', percent=5, detail='Retrying HLS download via yt-dlp')
                        ytdlp_cmd = _build_ytdlp_hls_fallback_cmd(
                            ytdlp_bin,
                            ffmpeg_bin,
                            video_url,
                            part_path,
                            headers=headers_dict,
                            preferred_height=pref_h,
                            quality_mode=q_mode,
                        )
                        try:
                            rc_yt, stderr_yt = await _run_subprocess_with_progress(
                                ytdlp_cmd,
                                cache_key=cache_key,
                                expected_duration=eff_expected,
                            )
                        except TimeoutError as t_exc:
                            rc_yt, stderr_yt = -1, str(t_exc).encode('utf-8', errors='replace')
                        # yt-dlp --remux-video mp4 may write part_path or part_path.mp4
                        yt_out = part_path if part_path.is_file() else Path(f'{part_path}.mp4')
                        if rc_yt == 0 and yt_out.is_file() and yt_out.stat().st_size > 0:
                            _set_offline_progress(cache_key, status='running', stage='verifying', percent=99, detail='Verifying MP4 integrity')
                            actual_dur = await asyncio.to_thread(probe_media_duration, ffprobe_bin, yt_out) if ffprobe_bin else None
                            ok_out, trunc_reason = is_output_complete(actual_dur, eff_expected) if ffprobe_bin else (True, None)
                            if ok_out:
                                try:
                                    await asyncio.to_thread(
                                        _ensure_ios_compatible_mp4,
                                        ffmpeg_bin,
                                        ffprobe_bin,
                                        yt_out,
                                        source_duration=eff_expected,
                                        cache_key=cache_key,
                                    )
                                except Exception as retag_exc:
                                    yt_out.unlink(missing_ok=True)
                                    last_error = str(retag_exc)
                                    _offline_logger.warning(
                                        '[OFFLINE-MP4] ios_gate_failed_ytdlp key=%s err=%s',
                                        cache_key[:12], last_error[:200],
                                    )
                                else:
                                    _safe_replace_mp4(yt_out, final_path, cache_key)
                                    st_new = final_path.stat()
                                    _touch_offline_atime(final_path, st_new, time.time())
                                    _grant_offline_lease(cache_key, file_path=final_path, stat_result=st_new)
                                    _cleanup_offline_mp4_cache(cache_dir, protected_keys={cache_key})
                                    _set_offline_progress(
                                        cache_key,
                                        status='ready',
                                        stage='ready',
                                        percent=100,
                                        current_seconds=actual_dur,
                                        detail='Ready',
                                        urls=(video_url, audio_url or '', referer or ''),
                                    )
                                    _offline_logger.info(
                                        '[OFFLINE-MP4] ready_ytdlp key=%s host=%s quality=%s/%s size=%d dur=%s expected=%s',
                                        cache_key[:12], host_log, q_mode, pref_h, st_new.st_size, actual_dur, eff_expected,
                                    )
                                    return final_path
                            else:
                                yt_out.unlink(missing_ok=True)
                                last_error = trunc_reason or last_error
                        else:
                            yt_out.unlink(missing_ok=True)
                            if not truncated_detected and isinstance(stderr_yt, (bytes, bytearray)):
                                yt_err = stderr_yt.decode('utf-8', errors='replace').strip()
                                if yt_err:
                                    last_error = yt_err[-400:]

                detail_msg = last_error if 'ffmpeg_truncated_output' in last_error else f'ffmpeg_remux_failed: {last_error or "empty_output"}'
                _offline_logger.warning(
                    '[OFFLINE-MP4] failed key=%s host=%s quality=%s/%s detail=%s',
                    cache_key[:12], host_log, q_mode, pref_h, detail_msg[:200],
                )
                _set_offline_progress(cache_key, status='failed', stage='failed', detail=detail_msg[:200])
                raise HTTPException(status_code=502, detail=detail_msg)
            finally:
                try:
                    if part_path.exists():
                        part_path.unlink(missing_ok=True)
                    alt_yt = Path(f'{part_path}.mp4')
                    if alt_yt.exists():
                        alt_yt.unlink(missing_ok=True)
                except OSError:
                    pass
        finally:
            _unpin_offline_key(cache_key)


class TimelineVideoInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    profile_url: str
    profile_name: str = Field(min_length=1, max_length=1000)
    video_url: str
    video_id: str = Field(min_length=1, max_length=512)
    title: str = Field(default='', max_length=1000)
    thumbnail_url: str | None = None
    stream_url: str | None = None

    @field_validator('profile_url', 'video_url', 'thumbnail_url', 'stream_url')
    @classmethod
    def valid_url(cls, value):
        return https_url(value) if value is not None else None


class TimelineOfflineVideoInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    profile_url: str
    profile_name: str = Field(min_length=1, max_length=1000)
    video_url: str
    video_id: str = Field(min_length=1, max_length=512)
    title: str = Field(default='', max_length=1000)
    thumbnail_url: str | None = None
    stream_url: str | None = None
    preferred_height: int | None = Field(default=None, ge=144, le=4320)
    quality_mode: Literal['auto', 'best', 'cap'] = 'auto'

    @field_validator('profile_url', 'video_url')
    @classmethod
    def valid_required_url(cls, value):
        return https_url(value)

    @field_validator('thumbnail_url', 'stream_url')
    @classmethod
    def valid_optional_url(cls, value):
        if value is None:
            return None
        s = str(value).strip()
        if not s:
            return None
        # Allow relative /api/proxy-video-stream URLs stored inside playlist items
        if s.startswith('/api/proxy-video-stream'):
            return s
        return https_url(s)


class OfflineMp4PrepareInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    url: str
    referer: str = ''
    expected_duration: float | None = None
    preferred_height: int | None = Field(default=None, ge=144, le=4320)
    quality_mode: Literal['auto', 'best', 'cap'] = 'auto'
    notify_on_ready: bool = False
    title: str | None = Field(default=None, max_length=500)


class TimelineStatusInput(BaseModel):
    model_config = ConfigDict(extra='forbid')
    urls: list[str] = Field(max_length=500)


class TimelineVideoSaver:
    def __init__(self, service, resolve, sanitize_folder, folder_db, resolve_offline_fn=None, headers_fn=None):
        self.service, self.resolve, self.sanitize_folder = service, resolve, sanitize_folder
        self.folder_db = Path(folder_db)
        self.resolve_offline_fn = resolve_offline_fn
        self.headers_fn = headers_fn

    def validate(self, item):
        https_url(item.profile_url)
        https_url(item.video_url)
        if not video_identity(item.video_url):
            raise ExecutionError('unsupported_media_route')

    def read_metadata(self):
        path = Path(self.service.metadata_file)
        if not path.exists():
            return {}
        try:
            value = json.loads(path.read_text(encoding='utf-8'))
            if not isinstance(value, dict):
                raise ValueError('invalid metadata')
            return value
        except (OSError, ValueError) as exc:
            raise ExecutionError('video_metadata_unavailable') from exc

    def reserve_folder(self, profile_key, profile_name, current):
        self.folder_db.parent.mkdir(parents=True, exist_ok=True)
        with sqlite3.connect(self.folder_db, timeout=10) as db:
            db.execute('CREATE TABLE IF NOT EXISTS folders (profile TEXT PRIMARY KEY, folder TEXT NOT NULL UNIQUE COLLATE NOCASE)')
            columns = {row[1] for row in db.execute('PRAGMA table_info(folders)')}
            if 'directory_identity' not in columns:
                db.execute('ALTER TABLE folders ADD COLUMN directory_identity TEXT')
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT folder, directory_identity FROM folders WHERE profile = ?', (profile_key,)).fetchone()
            from_metadata = next((v.get('folder') for v in current.values()
                                  if v.get('timeline_profile_identity') == profile_key and v.get('folder')), None)
            folder = row[0] if row else from_metadata
            if row and row[1]:
                base = Path(self.service.base_dir)
                original = base / folder
                if not original.is_dir() or self.directory_identity(original) != row[1]:
                    renamed = next((p for p in base.iterdir() if p.is_dir() and not p.is_symlink()
                                    and self.directory_identity(p) == row[1]), None)
                    if renamed:
                        folder = renamed.name
                    elif original.exists():
                        raise ExecutionError('profile_folder_conflict')
            if not folder:
                name = self.sanitize_folder(profile_name, default='')
                if not name:
                    raise ExecutionError('invalid_profile_name')
                used = {str(v.get('folder') or '').casefold() for v in current.values()}
                used.update(p.name.casefold() for p in Path(self.service.base_dir).iterdir() if p.is_dir())
                used.update(r[0].casefold() for r in db.execute('SELECT folder FROM folders'))
                folder = name
                if folder.casefold() in used:
                    suffix = hashlib.sha256(profile_key.encode()).hexdigest()[:10]
                    folder = self.sanitize_folder(f'{name[:100]} - {suffix}', default='')
                    if folder.casefold() in used:
                        raise ExecutionError('profile_folder_conflict')
            if self.sanitize_folder(folder, default='') != folder:
                raise ExecutionError('invalid_video_destination')
            try:
                db.execute('INSERT INTO folders(profile, folder) VALUES (?, ?) ON CONFLICT(profile) DO UPDATE SET folder=excluded.folder',
                           (profile_key, folder))
            except sqlite3.IntegrityError as exc:
                raise ExecutionError('profile_folder_conflict') from exc
            return folder

    @staticmethod
    def directory_identity(path):
        try:
            stat = path.stat()
            return f'{stat.st_dev}:{stat.st_ino}' if stat.st_ino else None
        except OSError:
            return None

    def remember_folder_identity(self, profile_key, target):
        identity = self.directory_identity(target)
        if identity:
            with sqlite3.connect(self.folder_db, timeout=10) as db:
                db.execute('UPDATE folders SET directory_identity = ? WHERE profile = ?', (identity, profile_key))

    @staticmethod
    def existing(metadata, source_key):
        for video_id, entry in metadata.items():
            try:
                if video_identity(entry.get('source_url') or '') == source_key:
                    return {'id': video_id, 'folder': entry.get('folder') or 'Geral', 'already_saved': True}
            except (ValueError, TypeError):
                continue
        return None

    def statuses(self, urls):
        safety = get_content_safety_service()
        safe_locked = safety.is_enabled()
        with connector_config_paths_for_scan():
            requested = []
            for url in urls:
                key = None
                if not safe_locked or not safety.classify_url(url, allow_safe_asset_rescue=True).is_nsfw:
                    try:
                        key = video_identity(url)
                    except (ValueError, TypeError):
                        pass
                requested.append(key)

            pending = {key for key in requested if key}
            if not pending:
                return [None] * len(requested)
            pending_providers = (
                {key[0] for key in pending}
                if video_identity.__module__ == __name__
                and all(isinstance(key, tuple) and len(key) == 2 for key in pending)
                else None
            )

            with self.service._meta_lock:
                metadata = self.read_metadata()
            index = {}
            for video_id, entry in metadata.items():
                if not isinstance(entry, dict):
                    continue
                src_url = entry.get('source_url') or ''
                if not src_url:
                    continue
                try:
                    if pending_providers is not None:
                        clean_src = https_url(src_url)
                        provider = resolve_provider(clean_src)
                        host_key = f'host:{_canonical_source_host(clean_src)}'
                        if provider.provider_id not in pending_providers and host_key not in pending_providers:
                            continue
                        key = video_identity(clean_src)
                    else:
                        key = video_identity(src_url)
                except (ValueError, TypeError):
                    continue
                if key not in pending or (safe_locked and safety.classify_video(entry).is_nsfw):
                    continue
                index[key] = {'id': video_id, 'folder': entry.get('folder') or 'Geral'}
                pending.remove(key)
                if not pending:
                    break
            return [index.get(key) for key in requested]

    async def save(self, item):
        self.validate(item)
        safety = get_content_safety_service()
        safety.assert_url_allowed(item.video_url, title=getattr(item, "title", "") or "", allow_safe_asset_rescue=True)
        safety.assert_url_allowed(item.profile_url, title=getattr(item, "profile_name", "") or "", allow_safe_asset_rescue=True)
        if item.stream_url:
            safety.assert_url_allowed(item.stream_url, title=getattr(item, "title", "") or "", allow_safe_asset_rescue=True)
        source_key, profile_key = video_identity(item.video_url), identity_url(item.profile_url)
        if not source_key:
            raise ExecutionError('unsupported_media_route')
        service = self.service
        with service._meta_lock:
            found = self.existing(self.read_metadata(), source_key)
        if found:
            return found

        metadata = None
        try:
            metadata = await self.resolve(source_key[1], item.video_url)
        except ExecutionError as exc:
            if str(exc) == 'video_stream_unresolved' and item.stream_url and item.stream_url != item.video_url:
                metadata = {'stream_url': item.stream_url}
            else:
                raise
        stream = metadata.get('stream_url') if isinstance(metadata, dict) else None
        if (not stream or stream == item.video_url) and item.stream_url and item.stream_url != item.video_url:
            metadata = {'stream_url': item.stream_url}
            stream = item.stream_url
        if not stream or stream == item.video_url:
            raise ExecutionError('video_stream_unresolved')
        https_url(stream)

        with service._meta_lock:
            current = self.read_metadata()
            found = self.existing(current, source_key)
            if found:
                return found
            folder = self.reserve_folder(profile_key, item.profile_name, current)
            base = Path(service.base_dir).resolve()
            target = base / folder
            if target.resolve() != target or target.resolve().parent != base:
                raise ExecutionError('invalid_video_destination')
            target.mkdir(parents=True, exist_ok=True)
            self.remember_folder_identity(profile_key, target)
            video_id = hashlib.sha256((':'.join(source_key)).encode()).hexdigest()[:24]
            if video_id in current:
                raise ExecutionError('video_identity_conflict')
            proxy = f'/api/proxy-video-stream?url={quote(stream, safe="")}&referer={quote(item.video_url, safe="")}'
            now = time.strftime('%Y-%m-%d %H:%M:%S')
            thumbnail = item.thumbnail_url or metadata.get('thumbnail_url')
            try:
                thumbnail = https_url(thumbnail) if thumbnail else None
            except (ValueError, TypeError):
                thumbnail = None
            entry = {'id': video_id, 'title': item.title, 'folder': folder,
                     'rel_path': f'{folder}/remote_{video_id}.mp4', 'storage_location': 'stream_url',
                     'custom_stream_url': proxy, 'source_url': item.video_url, 'source_id': source_key[1],
                     'source_origin': 'web', 'source_thumbnail_url': thumbnail,
                     'timeline_profile_identity': profile_key, 'is_favorite': False, 'file_size_bytes': 0,
                     'created_at': now, 'updated_at': now}
            for field in ('width', 'height', 'duration_seconds'):
                value = metadata.get(field)
                if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0:
                    entry[field] = value
            try:
                safety_svc = get_content_safety_service()
                if (
                    safety_svc.classify_url(item.video_url, source_id=source_key[1]).is_nsfw
                    or safety_svc.classify_url(stream, source_id=source_key[1]).is_nsfw
                ):
                    entry['safety_origin_hint'] = 'nsfw'
            except Exception as exc:
                logging.getLogger(__name__).debug("safety_origin_hint_skip video=%s err=%s", video_id, exc)
            current[video_id] = entry
            if not service._save_metadata(current):
                raise ExecutionError('video_persist_failed')
            saved = self.read_metadata().get(video_id)
            if not saved or saved.get('source_url') != item.video_url or saved.get('custom_stream_url') != proxy:
                raise ExecutionError('video_persistence_unverified')
            return {'id': video_id, 'folder': folder, 'already_saved': False}


    async def resolve_offline(self, item):
        """Resolve a downloadable progressive stream (or remuxed MP4) for local offline storage."""
        from .content_safety_service import SafeModeBlockedError
        from .video_playback_diagnostics import SourceVideoUnavailableError

        safety = get_content_safety_service()
        raw_page = (item.video_url or '').strip()
        raw_stream = (item.stream_url or '').strip()
        pref_h = getattr(item, 'preferred_height', None)
        q_mode = (getattr(item, 'quality_mode', 'auto') or 'auto').strip().lower()
        if q_mode not in ('auto', 'best', 'cap'):
            q_mode = 'auto'
        has_custom_quality = (pref_h is not None) or (q_mode != 'auto')
        # Unwrap /api/proxy-video-stream or /api/profile-hub/timeline/offline-mp4 wrapper URLs
        raw_stream = _unwrap_internal_proxy_url(raw_stream, max_depth=4)

        if raw_page:
            safety.assert_url_allowed(raw_page, title=getattr(item, "title", "") or "", allow_safe_asset_rescue=True)
        if raw_stream and raw_stream.startswith(('http://', 'https://')):
            safety.assert_url_allowed(raw_stream, title=getattr(item, "title", "") or "", allow_safe_asset_rescue=True)

        def _is_hls(u: str) -> bool:
            return _is_hls_url(u)

        def _has_mux_audio(u: str) -> bool:
            return _has_mux_audio_url(u)

        def _is_volatile_cdn(u: str) -> bool:
            return _is_volatile_cdn_url(u)

        def _is_direct_video(u: str) -> bool:
            if not u or not u.startswith(('http://', 'https://')):
                return False
            if _is_hls(u) or _has_mux_audio(u) or _is_volatile_cdn(u) or _is_placeholder_video_url(u):
                return False
            path_low = urlsplit(u).path.lower()
            return path_low.endswith(('.mp4', '.m4v', '.webm', '.mov', '.gif'))

        def _mime_for(u: str) -> str:
            path_low = urlsplit(u).path.lower()
            if path_low.endswith('.webm'):
                return 'video/webm'
            if path_low.endswith('.mov'):
                return 'video/quicktime'
            if path_low.endswith('.gif'):
                return 'image/gif'
            return 'video/mp4'

        def _build_proxy(stream_u: str, ref_u: str, needs_remux: bool, expected_dur: float | None = None) -> str:
            if needs_remux:
                base_u = f'/api/profile-hub/timeline/offline-mp4?url={quote(stream_u, safe="")}&referer={quote(ref_u, safe="")}'
                if expected_dur is not None and expected_dur > 0:
                    base_u += f'&expected_duration={round(float(expected_dur), 2)}'
                if has_custom_quality:
                    if pref_h is not None:
                        base_u += f'&preferred_height={int(pref_h)}'
                    base_u += f'&quality_mode={q_mode}'
                return base_u
            return f'/api/proxy-video-stream?url={quote(stream_u, safe="")}&referer={quote(ref_u, safe="")}&nocache=1'

        referer = raw_page or raw_stream
        # Fast path: already a direct, non-expiring, self-contained progressive video URL
        # (unless user explicitly requested a custom quality and we have a watch page to re-resolve from).
        if raw_stream and _is_direct_video(raw_stream) and not (has_custom_quality and raw_page and raw_page.startswith(('http://', 'https://')) and raw_page != raw_stream):
            https_url(raw_stream)
            return {
                'stream_url': raw_stream,
                'proxy_url': _build_proxy(raw_stream, referer, False),
                'is_hls': False,
                'mime_type': _mime_for(raw_stream),
                'thumbnail_url': item.thumbnail_url,
            }

        # Resolve fresh progressive MP4 (or direct H.264+AAC / muxed / HLS) from page_url
        metadata = None
        if raw_page and raw_page.startswith(('http://', 'https://')):
            try:
                source_key = video_identity(raw_page)
                vid = source_key[1] if source_key else hashlib.sha256(raw_page.encode()).hexdigest()[:16]
                resolver = self.resolve_offline_fn or self.resolve
                resolver_kwargs = {}
                try:
                    sig_params = inspect.signature(resolver).parameters
                    if 'preferred_height' in sig_params:
                        resolver_kwargs['preferred_height'] = pref_h
                    if 'quality_mode' in sig_params:
                        resolver_kwargs['quality_mode'] = q_mode
                except (TypeError, ValueError):
                    resolver_kwargs = {}
                metadata = await resolver(vid, raw_page, **resolver_kwargs)
            except (SafeModeBlockedError, SourceVideoUnavailableError):
                raise
            except Exception as exc:
                _offline_logger.debug("offline video resolve fallback for %s: %s", raw_page, exc)
                metadata = None

        resolved_stream = metadata.get('stream_url') if isinstance(metadata, dict) else None
        if resolved_stream and _is_placeholder_video_url(resolved_stream):
            resolved_stream = None
        if resolved_stream and resolved_stream.startswith(('http://', 'https://')):
            is_hls_flag = _is_hls(resolved_stream)
            vcodec_meta = str((metadata.get('vcodec') if isinstance(metadata, dict) else '') or '').strip().lower()
            acodec_meta = str((metadata.get('acodec') if isinstance(metadata, dict) else '') or '').strip().lower()
            needs_codec_remux = _is_hevc_codec_hint(vcodec_meta) or _is_opus_or_vorbis_hint(acodec_meta)
            ios_compatible = not (
                vcodec_meta.startswith(('vp9', 'vp09', 'av1', 'av01'))
            )
            needs_remux = is_hls_flag or _has_mux_audio(resolved_stream) or needs_codec_remux
            raw_dur = metadata.get('duration_seconds') if isinstance(metadata, dict) else None
            dur_val = float(raw_dur) if isinstance(raw_dur, (int, float)) and not isinstance(raw_dur, bool) and raw_dur > 0 else None
            return {
                'stream_url': resolved_stream,
                'proxy_url': _build_proxy(resolved_stream, referer, needs_remux, dur_val),
                'is_hls': is_hls_flag,
                'mime_type': 'video/mp4' if needs_remux else _mime_for(resolved_stream),
                'duration_seconds': metadata.get('duration_seconds') if isinstance(metadata, dict) else None,
                'width': metadata.get('width') if isinstance(metadata, dict) else None,
                'height': metadata.get('height') if isinstance(metadata, dict) else None,
                'iosCompatible': ios_compatible,
                'vcodec': vcodec_meta or None,
                'acodec': acodec_meta or None,
                'thumbnail_url': item.thumbnail_url or (metadata.get('thumbnail_url') if isinstance(metadata, dict) else None),
            }

        # Fallback: caller provided an HLS or muxed stream URL
        if raw_stream and (_is_hls(raw_stream) or _has_mux_audio(raw_stream)):
            https_url(raw_stream)
            return {
                'stream_url': raw_stream,
                'proxy_url': _build_proxy(raw_stream, referer, True),
                'is_hls': _is_hls(raw_stream),
                'mime_type': 'video/mp4',
                'thumbnail_url': item.thumbnail_url,
            }

        if raw_stream and raw_stream.startswith(('http://', 'https://')):
            if _is_placeholder_video_url(raw_stream):
                raise ExecutionError('video_stream_unresolved')
            if _is_volatile_cdn(raw_stream) and (not raw_page or raw_page == raw_stream):
                raise ExecutionError('offline_volatile_url_expired')
            if raw_stream != raw_page:
                https_url(raw_stream)
                return {
                    'stream_url': raw_stream,
                    'proxy_url': _build_proxy(raw_stream, referer, False),
                    'is_hls': False,
                    'mime_type': _mime_for(raw_stream),
                    'thumbnail_url': item.thumbnail_url,
                }

        raise ExecutionError('video_stream_unresolved')


def _emit_timeline_save_notification(
    title_pt: str,
    title_en: str,
    msg_pt: str,
    msg_en: str,
    *,
    notif_type: str = 'success',
    link_view_id: str | None = 'videos',
    is_nsfw: bool = False,
    tag: str | None = None,
) -> None:
    """Non-blocking notification hook for timeline video saves."""
    try:
        safety = get_content_safety_service()
        if is_nsfw and safety.is_enabled():
            return
        from .notifications_service import get_notifications_service

        svc = get_notifications_service()
        cfg = svc.get_config()
        is_en = cfg.get('language') == 'en-US'
        payload: dict[str, object] = {
            'type': notif_type,
            'category': 'local',
            'title': (title_en if is_en else title_pt)[:200],
            'message': (msg_en if is_en else msg_pt)[:1000],
            'isNsfw': bool(is_nsfw),
        }
        if link_view_id:
            payload['linkViewId'] = link_view_id
        if tag:
            payload['tag'] = tag
        loop = asyncio.get_running_loop()
        loop.create_task(svc.publish_notification(payload))
    except Exception:
        pass


def timeline_video_router(saver):
    router = APIRouter()

    @router.post('/api/profile-hub/timeline/saved-video-status')
    def saved_video_status(body: TimelineStatusInput):
        try:
            return {'items': saver.statuses(body.urls)}
        except ExecutionError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

    @router.post('/api/profile-hub/timeline/save-video')
    async def save_video(item: TimelineVideoInput):
        label = (item.title or item.profile_name or 'Vídeo').strip()[:120]
        is_nsfw = False
        try:
            safety = get_content_safety_service()
            is_nsfw = bool(
                safety.classify_url(item.video_url, allow_safe_asset_rescue=True).is_nsfw
                or safety.classify_url(item.profile_url, allow_safe_asset_rescue=True).is_nsfw
            )
        except Exception:
            is_nsfw = False
        try:
            result = await saver.save(item)
            if isinstance(result, dict) and not result.get('already_saved'):
                folder = result.get('folder') or 'Geral'
                _emit_timeline_save_notification(
                    'Vídeo salvo na galeria',
                    'Video saved to gallery',
                    f'"{label}" foi salvo na pasta {folder}.',
                    f'"{label}" was saved to folder {folder}.',
                    notif_type='success',
                    link_view_id='videos',
                    is_nsfw=is_nsfw,
                    tag=f'timeline-save-{result.get("id") or item.video_id}',
                )
            return result
        except ExecutionError as exc:
            _emit_timeline_save_notification(
                'Erro ao salvar vídeo',
                'Failed to save video',
                f'Não foi possível salvar "{label}": {exc}',
                f'Could not save "{label}": {exc}',
                notif_type='error',
                link_view_id='profile-hub',
                is_nsfw=is_nsfw,
                tag=f'timeline-save-err-{item.video_id}',
            )
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except ValueError as exc:
            _emit_timeline_save_notification(
                'Erro ao salvar vídeo',
                'Failed to save video',
                f'Não foi possível salvar "{label}": {exc}',
                f'Could not save "{label}": {exc}',
                notif_type='error',
                link_view_id='profile-hub',
                is_nsfw=is_nsfw,
                tag=f'timeline-save-err-{item.video_id}',
            )
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.post('/api/profile-hub/timeline/resolve-offline-video')
    async def resolve_offline_video(item: TimelineOfflineVideoInput):
        from .video_playback_diagnostics import SourceVideoUnavailableError
        try:
            return await saver.resolve_offline(item)
        except SourceVideoUnavailableError as exc:
            _offline_logger.info(
                '[OFFLINE-RESOLVE] source_unavailable video_id=%s detail=%s',
                item.video_id, getattr(exc, 'reason', str(exc)),
            )
            raise HTTPException(status_code=410, detail='source_unavailable') from exc
        except ExecutionError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    async def _notify_offline_ready_web_push(
        cache_key: str,
        *,
        video_url: str,
        audio_url: str | None,
        referer: str,
        title: str | None,
    ) -> None:
        try:
            safety = get_content_safety_service()
            clean_title = (title or '').strip()
            is_nsfw = _is_entry_nsfw(
                (video_url, audio_url or '', referer or ''),
                title=clean_title,
            )
            if is_nsfw and safety.is_enabled():
                return
            from .notifications_service import get_notifications_service

            svc = get_notifications_service()
            cfg = svc.get_config()
            is_en = cfg.get('language') == 'en-US'
            label = clean_title[:120] or ('Offline video' if is_en else 'Vídeo offline')
            item_payload: dict[str, object] = {
                'category': 'local',
                'title': 'Offline video ready' if is_en else 'Vídeo offline pronto',
                'message': (
                    f'"{label}" is ready for offline saving.'
                    if is_en
                    else f'"{label}" está pronto para salvar offline.'
                ),
                'isNsfw': is_nsfw,
                'offlineReady': True,
                'tag': f'offline-ready-{cache_key[:12]}',
                'linkViewId': 'videos',
            }
            await svc.dispatch_to_channels(item_payload, channel='web_push')
        except Exception as exc:
            _offline_logger.debug('[OFFLINE-MP4] web_push skipped key=%s err=%s', cache_key[:12], exc)

    @router.post('/api/profile-hub/timeline/offline-mp4/prepare')
    async def offline_mp4_prepare(body: OfflineMp4PrepareInput):
        """Start (or deduplicate) an async MP4 remux job and return immediately so iOS Safari never times out at 60s."""
        from ..core.network_profiles import split_mux_audio_url

        if not body.url or not body.url.startswith(('http://', 'https://')):
            raise HTTPException(status_code=400, detail='Invalid stream URL')
        video_url, audio_url = split_mux_audio_url(body.url)
        video_url = video_url or body.url
        safety = get_content_safety_service()
        safety.assert_url_allowed(video_url, allow_safe_asset_rescue=True)
        if audio_url:
            safety.assert_url_allowed(audio_url, allow_safe_asset_rescue=True)
        if body.referer and body.referer.startswith(('http://', 'https://')):
            safety.assert_url_allowed(body.referer, allow_safe_asset_rescue=True)

        q_mode = (body.quality_mode or 'auto').strip().lower()
        pref_h = body.preferred_height
        cache_key = offline_mp4_cache_key(body.url, body.referer, pref_h, q_mode)
        cache_dir = _get_offline_cache_dir()
        final_path = cache_dir / f'{cache_key}.mp4'
        now = time.time()
        ttl, _, _ = _get_offline_cache_limits()
        headers_resp = {'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*'}
        entry_urls = (video_url, audio_url or '', body.referer or '')
        entry_title = (body.title or '').strip()
        entry_is_nsfw = _is_entry_nsfw(entry_urls, title=entry_title)

        # Immediate cache hit check (complete MP4 within TTL or active sliding lease)
        if final_path.is_file():
            try:
                st = final_path.stat()
                lease_active = _has_active_offline_lease(cache_key, file_path=final_path, stat_result=st)
                if st.st_size > 0 and (ttl <= 0 or (now - st.st_mtime) < ttl or lease_active):
                    cache_ok = True
                    ffprobe_bin = shutil.which('ffprobe')
                    if (not lease_active) and ffprobe_bin and body.expected_duration and body.expected_duration >= 20.0:
                        cached_dur = await asyncio.to_thread(probe_media_duration, ffprobe_bin, final_path)
                        cache_ok, _ = is_output_complete(cached_dur, body.expected_duration)
                    if cache_ok:
                        _touch_offline_atime(final_path, st, now)
                        _grant_offline_lease(cache_key, file_path=final_path, stat_result=st)
                        _set_offline_progress(
                            cache_key,
                            status='ready',
                            stage='ready',
                            percent=100,
                            detail='Ready',
                            urls=entry_urls,
                            title=entry_title,
                            is_nsfw=entry_is_nsfw,
                        )
                        return JSONResponse(
                            content={'status': 'ready', 'cache_key': cache_key, 'percent': 100, 'size_bytes': st.st_size},
                            headers=headers_resp,
                        )
            except OSError:
                pass

        loop = asyncio.get_running_loop()
        with _offline_prepare_tasks_lock:
            tasks_map = _offline_prepare_tasks.get(loop)
            if tasks_map is None:
                tasks_map = {}
                _offline_prepare_tasks[loop] = tasks_map
            existing_task = tasks_map.get(cache_key)

        if existing_task is None or existing_task.done():
            _set_offline_progress(
                cache_key,
                status='running',
                stage='remuxing',
                percent=1,
                expected_duration=body.expected_duration,
                current_seconds=0.0,
                detail='Preparing MP4',
                reset_clock=True,
                urls=entry_urls,
                title=entry_title,
                is_nsfw=entry_is_nsfw,
            )

            async def _runner() -> None:
                try:
                    await _prepare_offline_mp4_cache_file(
                        cache_key,
                        video_url,
                        audio_url,
                        body.referer,
                        headers_fn=getattr(saver, 'headers_fn', None),
                        expected_duration=body.expected_duration,
                        preferred_height=pref_h,
                        quality_mode=q_mode,
                    )
                    _grant_offline_lease(cache_key)
                    if body.notify_on_ready:
                        await _notify_offline_ready_web_push(
                            cache_key,
                            video_url=video_url,
                            audio_url=audio_url,
                            referer=body.referer,
                            title=entry_title,
                        )
                except asyncio.CancelledError:
                    _set_offline_progress(cache_key, status='failed', stage='failed', detail='cancelled')
                    raise
                except HTTPException as exc:
                    _set_offline_progress(cache_key, status='failed', stage='failed', detail=str(exc.detail)[:200])
                except Exception as exc:
                    _offline_logger.warning('[OFFLINE-MP4] prepare_task_error key=%s err=%s', cache_key[:12], exc)
                    _set_offline_progress(cache_key, status='failed', stage='failed', detail=str(exc)[:200])
                finally:
                    with _offline_prepare_tasks_lock:
                        current_map = _offline_prepare_tasks.get(loop)
                        if current_map is not None and current_map.get(cache_key) is task:
                            current_map.pop(cache_key, None)
                            _offline_prepare_task_meta.pop(cache_key, None)

            task = loop.create_task(_runner())
            with _offline_prepare_tasks_lock:
                tasks_map[cache_key] = task
                _offline_prepare_task_meta[cache_key] = {
                    'urls': entry_urls,
                    'title': entry_title,
                    'is_nsfw': entry_is_nsfw,
                }

        prog = get_offline_mp4_progress(cache_key)
        return JSONResponse(
            content={'status': prog['status'] if prog['status'] != 'idle' else 'running', 'cache_key': cache_key, 'percent': prog['percent']},
            headers=headers_resp,
        )

    @router.get('/api/profile-hub/timeline/offline-mp4/progress')
    async def offline_mp4_progress(
        url: str,
        referer: str = '',
        preferred_height: int | None = None,
        quality_mode: str = 'auto',
    ):
        """Return live server-side remux progress for an in-flight /offline-mp4 job."""
        from ..core.network_profiles import split_mux_audio_url

        if url and url.startswith(('http://', 'https://')):
            video_url, audio_url = split_mux_audio_url(url)
            safety = get_content_safety_service()
            safety.assert_url_allowed(video_url or url, allow_safe_asset_rescue=True)
            if audio_url:
                safety.assert_url_allowed(audio_url, allow_safe_asset_rescue=True)
            if referer and referer.startswith(('http://', 'https://')):
                safety.assert_url_allowed(referer, allow_safe_asset_rescue=True)
        elif referer and referer.startswith(('http://', 'https://')):
            get_content_safety_service().assert_url_allowed(referer, allow_safe_asset_rescue=True)

        cache_key = offline_mp4_cache_key(url, referer, preferred_height, quality_mode)
        prog = get_offline_mp4_progress(cache_key)
        if prog['status'] == 'idle':
            final_path = _get_offline_cache_dir() / f'{cache_key}.mp4'
            if final_path.is_file():
                try:
                    st = final_path.stat()
                    ttl, _, _ = _get_offline_cache_limits()
                    if st.st_size > 0 and (ttl <= 0 or (time.time() - st.st_mtime) < ttl or _has_active_offline_lease(cache_key)):
                        prog = {
                            'status': 'ready',
                            'percent': 100,
                            'stage': 'ready',
                            'elapsed_seconds': 0.0,
                            'expected_duration': None,
                            'current_seconds': 0.0,
                            'detail': 'Ready',
                            'size_bytes': st.st_size,
                        }
                except OSError:
                    pass
        return JSONResponse(
            content=prog,
            headers={'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*'},
        )

    @router.api_route('/api/profile-hub/timeline/offline-mp4', methods=['GET', 'HEAD'])
    async def stream_offline_mp4(
        request: Request,
        url: str,
        referer: str = '',
        expected_duration: float | None = None,
        preferred_height: int | None = None,
        quality_mode: str = 'auto',
    ):
        """Remux/cache HLS, DASH _mux_audio, or progressive streams to MP4 with full HTTP Range support."""
        from ..core.network_profiles import split_mux_audio_url

        if not url or not url.startswith(('http://', 'https://')):
            raise HTTPException(status_code=400, detail='Invalid stream URL')
        video_url, audio_url = split_mux_audio_url(url)
        video_url = video_url or url
        safety = get_content_safety_service()
        safety.assert_url_allowed(video_url, allow_safe_asset_rescue=True)
        if audio_url:
            safety.assert_url_allowed(audio_url, allow_safe_asset_rescue=True)
        if referer and referer.startswith(('http://', 'https://')):
            safety.assert_url_allowed(referer, allow_safe_asset_rescue=True)

        # Estimate total bytes from clen query params when available
        estimated_bytes = 0
        for part_u in (video_url, audio_url):
            if not part_u:
                continue
            try:
                clen_vals = parse_qs(urlsplit(part_u).query).get('clen')
                if clen_vals and clen_vals[0].isdigit():
                    estimated_bytes += int(clen_vals[0])
            except Exception:
                pass

        cache_key = offline_mp4_cache_key(url, referer, preferred_height, quality_mode)
        _pin_offline_key(cache_key)
        pin_transferred = False
        try:
            final_path = await _prepare_offline_mp4_cache_file(
                cache_key,
                video_url,
                audio_url,
                referer,
                headers_fn=getattr(saver, 'headers_fn', None),
                expected_duration=expected_duration,
                preferred_height=preferred_height,
                quality_mode=quality_mode,
            )
            st = final_path.stat()
            total_size = st.st_size
            etag = _make_offline_etag(cache_key, st)
            last_modified = formatdate(st.st_mtime, usegmt=True)
            _touch_offline_atime(final_path, st)
            _grant_offline_lease(cache_key, file_path=final_path, stat_result=st)

            base_headers = {
                'Access-Control-Allow-Origin': '*',
                'Access-Control-Expose-Headers': OFFLINE_MP4_EXPOSE_HEADERS,
                'Cache-Control': 'no-store',
                'Accept-Ranges': 'bytes',
                'ETag': etag,
                'Last-Modified': last_modified,
                'X-ImageX-Offline-Remux': 'mp4',
                'X-ImageX-Estimated-Size': str(estimated_bytes if estimated_bytes > 0 else total_size),
            }

            range_header = request.headers.get('range')
            if_range_header = request.headers.get('if-range')
            use_range = bool(range_header) and _if_range_matches(if_range_header, etag, st.st_mtime)

            status_code = 200
            start, end = 0, max(0, total_size - 1)
            if use_range:
                range_kind, bounds = _parse_byte_range(range_header, total_size)
                if range_kind == 'unsatisfiable':
                    base_headers['Content-Range'] = f'bytes */{total_size}'
                    return Response(status_code=416, headers=base_headers)
                if range_kind == 'ok' and bounds is not None:
                    status_code = 206
                    start, end = bounds
                    base_headers['Content-Range'] = f'bytes {start}-{end}/{total_size}'

            content_length = (end - start + 1) if total_size > 0 else 0
            base_headers['Content-Length'] = str(content_length)

            if request.method.upper() == 'HEAD':
                return Response(status_code=status_code, media_type='video/mp4', headers=base_headers)

            unpinned = False

            def _unpin_once() -> None:
                nonlocal unpinned
                if not unpinned:
                    unpinned = True
                    _unpin_offline_key(cache_key)

            pin_transferred = True

            async def _iter_mp4_range():
                try:
                    with open(final_path, 'rb') as fp:
                        fp.seek(start)
                        remaining = content_length
                        while remaining > 0:
                            chunk = await asyncio.to_thread(fp.read, min(65536, remaining))
                            if not chunk:
                                break
                            remaining -= len(chunk)
                            yield chunk
                finally:
                    _unpin_once()

            return StreamingResponse(
                _iter_mp4_range(),
                status_code=status_code,
                media_type='video/mp4',
                headers=base_headers,
                background=BackgroundTask(_unpin_once),
            )
        finally:
            if not pin_transferred:
                _unpin_offline_key(cache_key)

    return router
