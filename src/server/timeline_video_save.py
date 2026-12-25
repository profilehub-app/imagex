"""Save a timeline video without importing application startup or personal storage."""
from __future__ import annotations

import hashlib
import json
import sqlite3
import time
import asyncio
import re
from pathlib import Path
from urllib.parse import quote, urljoin, urlsplit, urlunsplit

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, ConfigDict, Field, field_validator

from .profile_hub_execution import ExecutionError, https_url
from .profile_directory_manifest import recognize_profile_input
from .profile_hub_providers import match_ytdlp_video_id, resolve_provider
from .profile_directory_transport import directory_pool
from .connector_registry import connector_config_paths_for_scan
from .content_safety_service import get_content_safety_service
from src.core.network_profiles import codec_compatibility_rank


def select_playable_format(info):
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
    def rank(fmt):
        height = fmt.get('height') if isinstance(fmt.get('height'), (float, int)) else 0
        bitrate = fmt.get('tbr') if isinstance(fmt.get('tbr'), (float, int)) else 0
        fid = str(fmt.get('format_id') or '').lower()
        fid_tier = 2 if 'high' in fid or 'hd' in fid else (1 if 'med' in fid or 'mid' in fid else 0)
        return height or 0, codec_compatibility_rank(fmt), fid_tier, bitrate or 0
    best = max(candidates, key=rank)
    return {'stream_url': best['url'], 'width': best.get('width'), 'height': best.get('height'),
            'duration_seconds': info.get('duration'), 'thumbnail_url': info.get('thumbnail')}


async def resolve_progressive_video(video_id, page_url, get_headers, load_cookies):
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
        return select_playable_format(info)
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
            current[video_id] = entry
            if not service._save_metadata(current):
                raise ExecutionError('video_persist_failed')
            saved = self.read_metadata().get(video_id)
            if not saved or saved.get('source_url') != item.video_url or saved.get('custom_stream_url') != proxy:
                raise ExecutionError('video_persistence_unverified')
            return {'id': video_id, 'folder': folder, 'already_saved': False}


    async def resolve_offline(self, item):
        """Resolve a downloadable progressive stream (or remuxed MP4) for local offline storage."""
        from urllib.parse import parse_qs

        safety = get_content_safety_service()
        raw_page = (item.video_url or '').strip()
        raw_stream = (item.stream_url or '').strip()
        # Unwrap relative /api/proxy-video-stream?url=... entries saved in playlists
        unwrap_guard = 0
        while raw_stream.startswith('/api/proxy-video-stream') and 'url=' in raw_stream and unwrap_guard < 4:
            unwrap_guard += 1
            parsed_q = parse_qs(urlsplit(raw_stream).query)
            inner = parsed_q.get('url', [''])[0]
            if not inner:
                break
            raw_stream = inner

        if raw_page:
            safety.assert_url_allowed(raw_page, title=getattr(item, "title", "") or "", allow_safe_asset_rescue=True)
        if raw_stream and raw_stream.startswith(('http://', 'https://')):
            safety.assert_url_allowed(raw_stream, title=getattr(item, "title", "") or "", allow_safe_asset_rescue=True)

        def _is_hls(u: str) -> bool:
            low = u.lower()
            # Check HLS markers BEFORE file extension: xHamster and similar CDNs serve
            # master HLS playlists with URLs like .../media=hls4/multi=.../_TPL_.av1.mp4
            if any(marker in low for marker in (
                '.m3u8',
                'media=hls',
                '/hls/',
                '/hls_variant/',
                '/hls_playlist/',
                'format=hls',
                '_tpl_.',
                '/multi=',
            )):
                return True
            return False

        def _has_mux_audio(u: str) -> bool:
            return '_mux_audio=' in u

        def _is_volatile_cdn(u: str) -> bool:
            host = (urlsplit(u).hostname or '').lower()
            return 'googlevideo.com' in host or 'expire=' in u.lower()

        def _is_direct_video(u: str) -> bool:
            if not u or not u.startswith(('http://', 'https://')):
                return False
            if _is_hls(u) or _has_mux_audio(u) or _is_volatile_cdn(u):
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

        def _build_proxy(stream_u: str, ref_u: str, needs_remux: bool) -> str:
            if needs_remux:
                return f'/api/profile-hub/timeline/offline-mp4?url={quote(stream_u, safe="")}&referer={quote(ref_u, safe="")}'
            return f'/api/proxy-video-stream?url={quote(stream_u, safe="")}&referer={quote(ref_u, safe="")}'

        referer = raw_page or raw_stream
        # Fast path: already a direct, non-expiring, self-contained progressive video URL
        if raw_stream and _is_direct_video(raw_stream):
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
                metadata = await resolver(vid, raw_page)
            except Exception as exc:
                import logging
                logging.getLogger(__name__).debug("offline video resolve fallback for %s: %s", raw_page, exc)
                metadata = None

        resolved_stream = metadata.get('stream_url') if isinstance(metadata, dict) else None
        if resolved_stream and resolved_stream.startswith(('http://', 'https://')):
            is_hls_flag = _is_hls(resolved_stream)
            needs_remux = is_hls_flag or _has_mux_audio(resolved_stream)
            return {
                'stream_url': resolved_stream,
                'proxy_url': _build_proxy(resolved_stream, referer, needs_remux),
                'is_hls': is_hls_flag,
                'mime_type': 'video/mp4' if needs_remux else _mime_for(resolved_stream),
                'duration_seconds': metadata.get('duration_seconds') if isinstance(metadata, dict) else None,
                'width': metadata.get('width') if isinstance(metadata, dict) else None,
                'height': metadata.get('height') if isinstance(metadata, dict) else None,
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

        if raw_stream and raw_stream.startswith(('http://', 'https://')) and raw_stream != raw_page:
            https_url(raw_stream)
            return {
                'stream_url': raw_stream,
                'proxy_url': _build_proxy(raw_stream, referer, False),
                'is_hls': False,
                'mime_type': _mime_for(raw_stream),
                'thumbnail_url': item.thumbnail_url,
            }

        raise ExecutionError('video_stream_unresolved')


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
        try:
            return await saver.save(item)
        except ExecutionError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.post('/api/profile-hub/timeline/resolve-offline-video')
    async def resolve_offline_video(item: TimelineOfflineVideoInput):
        try:
            return await saver.resolve_offline(item)
        except ExecutionError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @router.get('/api/profile-hub/timeline/offline-mp4')
    async def stream_offline_mp4(url: str, referer: str = ''):
        """Remux an HLS or _mux_audio DASH stream to progressive fragmented MP4 for offline storage."""
        import shutil
        from fastapi.responses import StreamingResponse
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
        ffmpeg_bin = shutil.which('ffmpeg')
        if not ffmpeg_bin:
            raise HTTPException(status_code=503, detail='ffmpeg_unavailable')

        from urllib.parse import parse_qs

        def _ffmpeg_headers_str(target_u: str, ref_u: str) -> str:
            hdrs = {}
            if callable(getattr(saver, 'headers_fn', None)):
                try:
                    raw_h = saver.headers_fn(target_u, ref_u or target_u) or {}
                    for k, v in raw_h.items():
                        if k.lower() in ('user-agent', 'referer', 'cookie', 'origin', 'accept', 'accept-language') and v:
                            hdrs[k] = str(v)
                except Exception as exc:
                    import logging
                    logging.getLogger(__name__).debug("offline ffmpeg headers_fn failed: %s", exc)
            if ref_u and ref_u.startswith(('http://', 'https://')) and not any(k.lower() == 'referer' for k in hdrs):
                hdrs['Referer'] = ref_u
            return ''.join(f'{k}: {v}\r\n' for k, v in hdrs.items())

        cmd = [ffmpeg_bin, '-hide_banner', '-loglevel', 'error']
        cmd += ['-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '2']
        h_vid = _ffmpeg_headers_str(video_url, referer)
        if h_vid:
            cmd += ['-headers', h_vid]
        cmd += ['-i', video_url]
        if audio_url:
            cmd += ['-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '2']
            h_aud = _ffmpeg_headers_str(audio_url, referer)
            if h_aud:
                cmd += ['-headers', h_aud]
            cmd += ['-i', audio_url, '-c:v', 'copy', '-c:a', 'copy', '-shortest']
        else:
            cmd += ['-c', 'copy', '-bsf:a', 'aac_adtstoasc']
        cmd += [
            '-movflags', 'frag_keyframe+empty_moov+faststart',
            '-f', 'mp4',
            'pipe:1',
        ]
        # Estimate total bytes from clen query params so the UI shows smooth real % progress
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
        try:
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
        except Exception as exc:
            raise HTTPException(status_code=500, detail=f'ffmpeg_start_failed: {exc}') from exc

        async def _iter_mp4():
            try:
                assert proc.stdout is not None
                while True:
                    chunk = await proc.stdout.read(65536)
                    if not chunk:
                        break
                    yield chunk
            finally:
                if proc.returncode is None:
                    proc.kill()
                    try:
                        await proc.wait()
                    except Exception as exc:
                        import logging
                        logging.getLogger(__name__).debug("offline ffmpeg wait failed: %s", exc)

        resp_headers = {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Expose-Headers': 'X-ImageX-Estimated-Size, X-ImageX-Offline-Remux',
            'Cache-Control': 'no-store',
            'X-ImageX-Offline-Remux': 'mp4',
        }
        if estimated_bytes > 0:
            resp_headers['X-ImageX-Estimated-Size'] = str(estimated_bytes)

        return StreamingResponse(
            _iter_mp4(),
            media_type='video/mp4',
            headers=resp_headers,
        )

    return router
