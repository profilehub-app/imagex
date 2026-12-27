"""Opt-in loopback music experiment. Never mounted by default."""
import asyncio
import base64
from collections import OrderedDict
import time
from hashlib import file_digest, sha256
import hmac
from io import BytesIO
import ipaddress
import logging
import os
from pathlib import Path
import re
import secrets
import shutil
import sqlite3
from stat import S_ISREG
from tempfile import SpooledTemporaryFile, TemporaryDirectory
from threading import BoundedSemaphore, Lock
from typing import Callable, Literal
from .music_catalog_models import ArtOwner
from urllib.parse import unquote
import uuid
from weakref import WeakValueDictionary

import httpx
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from PIL import Image
from pydantic import BaseModel, ConfigDict, Field
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool

from .music_catalog_engine import MusicCatalogEngine, MusicCatalogRegistry
from .music_catalog_router import MusicRouterDeps, create_music_catalog_router
from .music_collab_router import create_music_collab_router
from .music_collab_service import MusicCollabService
from .music_devices_router import create_music_devices_router
from .music_library_sync_router import create_music_library_sync_router
from .music_devices_service import MusicDeviceRegistry
from .music_import_router import create_music_import_router
from .music_import_service import MusicImportService
from .music_jam_service import MusicJamRegistry
from .music_library import MusicLibrary
from .music_local_folders import create_music_local_folders_router
from .music_metadata_models import (
    CoverUrlInput,
    EditionSearchInput,
    MusicCoverArt,
    MusicRecording,
    MusicReleaseEdition,
    RecordingSourcePatchInput,
    ReleasePatchInput,
    SharedCatalogAlbumInput,
    TrackMetadataPatchInput,
    format_artist_credit,
)
from .music_notifications_poller import save_explicit_artist_watch
from .notifications_service import NotificationsService, get_notifications_service
from .proxy_image_guard import is_valid_image_response, sniff_image_mime
from .music_sources.cover_guard import (
    MAX_INPUT_BYTES,
    CoverRejectedError,
    validate_cover_bytes,
    validate_cover_url,
)
from .music_sources.local import (
    AudioProbeUnavailable,
    InvalidAudio,
    LocalMusicImport,
    _probe,
    probe_audiobook_chapters,
)
from .music_sources.lyrics_parser import extract_embedded_lyrics
from .music_sources.musicbrainz import fetch_release_cover, search_release_editions
from .music_sources.offline import export_audio, export_mp3
from .music_sources.podcast_rss import PodcastRssCatalogProvider
from .music_sources.stream_proxy import (
    ResolvedAudioStream,
    StreamUnavailableError,
    evict_remuxed_m4a_cache,
    has_remuxed_m4a_cached,
    open_proxied_audio_stream,
    resolve_public_youtube_audio_stream,
    resolve_public_youtube_video_stream,
)
from .music_sources.tagger import detect_audio_format, embed_tags_and_cover
from .music_sources.telemetry import QualityProfile
from .music_sources.youtube import PlaylistLinkError, YouTubePreviewError, playlist_id_from_link, preview_playlist, video_id_from_link
from .music_sources.youtube_music_catalog import YoutubeMusicCatalogProvider
from .music_sources.youtube_session import (
    cancel_youtube_session_connect,
    disconnect_youtube_session,
    get_session_epoch,
    get_youtube_session_snapshot,
    get_youtube_session_status,
    start_youtube_session_connect,
)
from urllib.parse import urlsplit as _urlsplit
from pydantic import ConfigDict as _PydanticConfigDict, ValidationError as _PydanticValidationError

_LOCAL = {"localhost", "127.0.0.1", "::1"}
_STRICT_LOOPBACK_IPS = {"127.0.0.1", "::1"}
_STRICT_LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
_PROXY_TUNNEL_HEADERS = (
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
    "x-real-ip",
    "cf-connecting-ip",
    "true-client-ip",
    "forwarded",
)


class _YouTubeSessionActionPayload(BaseModel):
    model_config = _PydanticConfigDict(extra="forbid")
_CATALOG_ART_PROXY_RE = re.compile(r"^/api/music/catalog/v1/([a-z0-9_-]+)/art/(ea_[a-f0-9]{20})$")
_COVER_DATA_URL_RE = re.compile(r"^data:image/(?:jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$", re.IGNORECASE)
_EXT_COVER_MIME_TO_EXT = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/avif": "avif",
}
_EXT_COVER_EXT_TO_MIME = tuple((ext, mime) for mime, ext in _EXT_COVER_MIME_TO_EXT.items())
_EXT_COVER_CACHE_HEADERS = {
    "Cache-Control": "private, max-age=86400",
    "X-Content-Type-Options": "nosniff",
}


def _atomic_write_cover_bytes(target_path: Path, image_bytes: bytes) -> Path:
    """Write cover bytes atomically via sibling temp file + flush/fsync + os.replace."""
    target_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target_path.parent / f".{target_path.name}.{os.getpid()}.{uuid.uuid4().hex}.tmp"
    try:
        with open(tmp_path, "wb") as handle:
            handle.write(image_bytes)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, target_path)
    except BaseException:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise
    return target_path
_LAN_COOKIE = "imagex_music_lan"
_LAN_COOKIE_MAX_AGE = 400 * 24 * 60 * 60
_MIN_LAN_TOKEN_LEN = 24


class SavedCatalogAudio(BaseModel):
    model_config = ConfigDict(extra="forbid")
    provider: str = Field(pattern=r"^[a-z0-9_]+$", max_length=64)
    id: str = Field(pattern=r"^[A-Za-z0-9_-]+$", max_length=128)
    edition_id: str | None = Field(default=None, max_length=256)
    version: str | None = Field(default=None, max_length=256)
    duration_ms: int | None = Field(default=None, gt=0)


class SavedCatalogOccurrence(BaseModel):
    model_config = ConfigDict(extra="forbid")
    entry_id: str = Field(min_length=1, max_length=256)
    source_id: str | None = Field(default=None, max_length=256)
    kind: Literal["album", "playlist"]
    collection_id: str = Field(min_length=1, max_length=256)
    locale: Literal["pt-BR", "en-US"]
    market: str = Field(pattern=r"^[A-Z]{2}$")
    position: int = Field(ge=1)
    audio: SavedCatalogAudio


class CatalogPlaylistTrack(BaseModel):
    model_config = ConfigDict(extra="forbid")
    recording: MusicRecording
    catalogOccurrence: SavedCatalogOccurrence | None = None
    artOwner: ArtOwner | None = None
    source_occurrence_id: str | None = Field(default=None, max_length=256)
    catalog_source_id: str | None = Field(default=None, max_length=256)
    release_id: str | None = Field(default=None, max_length=128)
    art_path: str | None = Field(default=None, pattern=r"^/api/music/catalog/v1/[a-z0-9_]+/art/[A-Za-z0-9_-]+$", max_length=2048)


class CatalogPlaylistSnapshot(BaseModel):
    model_config = ConfigDict(extra="forbid")
    playlist_id: str = Field(pattern=r"^catalog-playlist:[a-z0-9_]+:[a-zA-Z0-9_.:-]+$", max_length=192)
    name: str = Field(min_length=1, max_length=160)
    description: str = Field(default="", max_length=500)
    cover_url: str | None = Field(default=None, pattern=r"^/api/music/", max_length=2048)
    tracks: list[CatalogPlaylistTrack] = Field(max_length=2000)
_DEVICE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")


_TAILSCALE_IPV4_NET = ipaddress.ip_network("100.64.0.0/10")
_TAILSCALE_IPV6_NET = ipaddress.ip_network("fd7a:115c:a1e0::/48")


def _is_tailscale_ip(host: str | None) -> bool:
    if not host:
        return False
    try:
        ip = ipaddress.ip_address(host.strip("[]"))
        if isinstance(ip, ipaddress.IPv4Address):
            return ip in _TAILSCALE_IPV4_NET
        return ip in _TAILSCALE_IPV6_NET
    except ValueError:
        return False


def _is_private_ip(host: str | None) -> bool:
    if not host:
        return False
    try:
        ip = ipaddress.ip_address(host.strip("[]"))
        if ip.is_private or ip.is_loopback:
            return True
        if isinstance(ip, ipaddress.IPv4Address):
            return ip in _TAILSCALE_IPV4_NET
        return ip in _TAILSCALE_IPV6_NET
    except ValueError:
        return False


def _strip_host_port(raw_host: str | None) -> str:
    if not raw_host:
        return ""
    h = raw_host.split(",")[0].strip().lower()
    if h.startswith("["):
        end = h.find("]")
        return h[1:end] if end > 0 else h.strip("[]")
    if ":" in h:
        return h.split(":", 1)[0]
    return h


def _is_private_tailscale_request(request: Request) -> bool:
    """Return True only for private Tailnet access (direct MagicDNS/IP or local `tailscale serve`).

    Explicitly rejects Cloudflare tunnels (`cf-connecting-ip`), Tailscale Funnel
    (`tailscale-funnel-request`), and any forwarded chain containing a public internet IP.
    """
    if not request.client:
        return False
    if "cf-connecting-ip" in request.headers or "tailscale-funnel-request" in request.headers:
        return False

    client_host = request.client.host
    if not (_is_private_ip(client_host) or client_host in _LOCAL):
        return False

    eff_host = _strip_host_port(
        request.headers.get("x-forwarded-host")
        or request.headers.get("host")
        or request.url.hostname
    )
    is_ts_host = eff_host.endswith(".ts.net") or _is_tailscale_ip(eff_host)
    if not is_ts_host:
        return False

    # Validate forwarded IPs if present (e.g. `tailscale serve` proxying from 127.0.0.1)
    xff = request.headers.get("x-forwarded-for") or ""
    xri = request.headers.get("x-real-ip") or ""
    forwarded_ips = [p.strip() for p in xff.split(",") if p.strip()]
    if xri.strip():
        forwarded_ips.append(xri.strip())
    if forwarded_ips:
        if client_host not in _LOCAL and not _is_private_ip(client_host):
            return False
        if not all(_is_private_ip(ip_str) or ip_str in _LOCAL for ip_str in forwarded_ips):
            return False
    return True
_MUTATING_METHODS = {"POST", "PATCH", "PUT", "DELETE"}
_HEADERS = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}

_MIME_EXTENSIONS = {
    "audio/flac": ".flac",
    "audio/wav": ".wav",
    "audio/mp4": ".m4a",
    "audio/ogg": ".opus",
    "audio/mpeg": ".mp3",
}
_EXT_TO_MIME = {
    ".flac": "audio/flac",
    ".wav": "audio/wav",
    ".m4a": "audio/mp4",
    ".opus": "audio/ogg",
    ".ogg": "audio/ogg",
    ".mp3": "audio/mpeg",
}
_DEMUXER_BY_FORMAT = {
    "mp3": "mp3",
    "flac": "flac",
    "m4a": "mov",
    "opus": "ogg",
    "ogg": "ogg",
}


def _detect_blob_mime(header: bytes) -> str:
    if header.startswith(b"fLaC"):
        return "audio/flac"
    if header[:4] in (b"RIFF", b"RF64", b"RIFX") and header[8:12] == b"WAVE":
        return "audio/wav"
    if len(header) >= 12 and header[4:8] == b"ftyp":
        return "audio/mp4"
    if header.startswith(b"OggS"):
        return "audio/ogg"
    return "audio/mpeg"


class YouTubePreviewInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    url: str = Field(min_length=1, max_length=2048)


class YouTubeOfflineInput(YouTubePreviewInput):
    quality: QualityProfile = "balanced"
    supported_audio_codecs: list[str] | None = Field(default=None, max_length=32)


class PlaylistEntryInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str | None = Field(default=None, pattern=r"^[a-f0-9]{32}$")
    track_id: str = Field(pattern=r"^[a-f0-9]{32}$")


class PlaylistInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str | None = Field(default=None, pattern=r"^[a-f0-9]{32}$")
    name: str = Field(max_length=120)
    items: list[PlaylistEntryInput] = Field(max_length=500)


class RetagInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    track_id: str = Field(pattern=r"^[a-f0-9]{32}$")
    recording_id: str | None = Field(default=None, min_length=1, max_length=128)
    release_id: str | None = Field(default=None, min_length=1, max_length=128)


class MusicNotificationsPrefsInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    musicReleasesEnabled: bool | None = None
    musicPodcastsEnabled: bool | None = None
    musicImportsEnabled: bool | None = None
    musicQuietUntil: str | None = Field(default=None, max_length=64)


class MusicArtistWatchInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    artistKey: str = Field(min_length=1, max_length=256)
    name: str = Field(default="", max_length=256)
    providerId: str | None = Field(default=None, max_length=64)
    providerArtistId: str | None = Field(default=None, max_length=256)
    enabled: bool


class LanPairInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    token: str = Field(min_length=_MIN_LAN_TOKEN_LEN, max_length=256)


class LanAccessPolicy(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    requires_pairing: bool


class AutoCoverInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    album_title: str = Field(min_length=1, max_length=300)
    album_artist: str = Field(min_length=1, max_length=300)
    track_count: int | None = Field(default=None, ge=1, le=9999)
    allow_itunes_fallback: bool = True


class MusicExportInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    track_id: str = Field(pattern=r"^[a-f0-9]{32}$")
    quality: QualityProfile = "source_original"
    supported_audio_codecs: list[str] | None = Field(default=None, max_length=32)
    recording_id: str | None = Field(default=None, min_length=1, max_length=128)
    release_id: str | None = Field(default=None, min_length=1, max_length=128)


class _RedactCatalogMedia(logging.Filter):
    def filter(self, record):
        args = record.args
        if isinstance(args, tuple) and len(args) >= 3 and isinstance(args[2], str):
            if args[2].startswith("/api/music/media/catalog/"):
                record.args = (*args[:2], "/api/music/media/catalog/[redacted]", *args[3:])
        return True


def create_music_router(
    data: Path, ffprobe: Path | None, safe_mode_enabled, *,
    ffmpeg_path: Callable[[], str | None] | None = None,
    downloaded_video: Callable[[str], tuple[Path, str] | None] | None = None,
    youtube_audio: Callable[..., tuple[Path, dict, str]] | None = None,
    youtube_preview_public: Callable[[str], dict] | None = None,
    metadata_search_editions: Callable[..., tuple[str, list]] | None = None,
    stream_resolver: Callable[[str], ResolvedAudioStream] | None = None,
    stream_client_factory: Callable[[], httpx.AsyncClient] | None = None,
    catalog_registry: MusicCatalogRegistry | None = None,
    on_stream_activity: Callable[[], None] | None = None,
    desktop_host: bool = False,
) -> APIRouter:
    router = APIRouter(prefix="/api/music", include_in_schema=False)

    export_slot = BoundedSemaphore(1)
    pairing_lock = Lock()
    pairing_file = data / "lan-pairing-token"
    require_lan_pairing_file = data / "require-lan-pairing"

    def configured_lan_token() -> str:
        token = os.getenv("IMAGEX_MUSIC_LAN_TOKEN")
        if token is None and desktop_host:
            try:
                token = pairing_file.read_text(encoding="ascii")
            except (OSError, UnicodeError):
                pass
        token = (token or "").strip()
        return token if len(token) >= _MIN_LAN_TOKEN_LEN else ""

    def lan_requires_pairing() -> bool:
        return not desktop_host or require_lan_pairing_file.is_file()

    def provided_lan_token(request: Request) -> str:
        return (request.headers.get("x-imagex-music-token") or request.cookies.get(_LAN_COOKIE) or "").strip()

    def matches_lan_token(request: Request, token: str) -> bool:
        return bool(token and hmac.compare_digest(provided_lan_token(request).encode(), token.encode()))

    def is_local_request(request: Request) -> bool:
        if not request.client:
            return False
        client_host = request.client.host
        url_host = request.url.hostname
        if any(k in request.headers for k in ("cf-connecting-ip", "x-forwarded-for", "forwarded")):
            return False
        if client_host in _LOCAL and url_host in _LOCAL:
            return True
        # Uvicorn reports the accepted socket address, independently of the Host header.
        server = request.scope.get("server")
        return bool(desktop_host and server and client_host == server[0] == url_host
                    and _is_private_ip(client_host))

    def _parse_host_header(raw_host: str | None) -> tuple[str, int | None] | None:
        if not raw_host:
            return None
        cleaned = raw_host.strip()
        if "@" in cleaned or "/" in cleaned or "\\" in cleaned:
            return None
        try:
            parsed = _urlsplit("http://" + cleaned)
            if parsed.username or parsed.password:
                return None
            hostname = (parsed.hostname or "").strip().lower()
            if not hostname:
                return None
            return hostname, parsed.port
        except ValueError:
            return None

    def is_strict_loopback_request(request: Request) -> bool:
        """Strict loopback check for YouTube session routes (never accepts private LAN IPs or cross-port CSRF)."""
        if not desktop_host or not request.client:
            return False
        if any(h in request.headers for h in _PROXY_TUNNEL_HEADERS):
            return False
        client_host = (request.client.host or "").strip().lower()
        if client_host not in _STRICT_LOOPBACK_IPS:
            return False
        raw_host = request.headers.get("host") or request.url.netloc or ""
        host_parsed = _parse_host_header(raw_host)
        if host_parsed is None:
            return False
        host_name, host_port = host_parsed
        if host_name not in _STRICT_LOOPBACK_HOSTS:
            return False
        sec_fetch = (request.headers.get("sec-fetch-site") or "").strip().lower()
        is_mutating = (request.method or "GET").upper() not in ("GET", "HEAD", "OPTIONS")
        if sec_fetch:
            allowed_fetch_sites = ("same-origin", "none") if is_mutating else ("same-origin", "same-site", "none")
            if sec_fetch not in allowed_fetch_sites:
                return False
        origin = (request.headers.get("origin") or "").strip()
        if origin:
            if origin.lower() == "null":
                return False
            try:
                origin_parsed = _urlsplit(origin)
                origin_host = (origin_parsed.hostname or "").strip().lower()
                if origin_parsed.scheme not in ("http", "https") or origin_host not in _STRICT_LOOPBACK_HOSTS:
                    return False
                if is_mutating and host_port is not None and origin_parsed.port is not None and origin_parsed.port != host_port:
                    return False
            except ValueError:
                return False
        return True

    def _assert_youtube_session_access(request: Request) -> None:
        no_store_headers = {**_HEADERS, "Cache-Control": "no-store"}
        if any(h in request.headers for h in _PROXY_TUNNEL_HEADERS):
            raise HTTPException(404, "not_found", headers=no_store_headers)
        if not is_strict_loopback_request(request):
            raise HTTPException(403, "desktop_host_required", headers=no_store_headers)

    async def _validate_empty_session_action_body(request: Request) -> None:
        no_store_headers = {**_HEADERS, "Cache-Control": "no-store"}
        if any(k.lower() in ("cookie", "cookies", "cookiefile") for k in request.query_params.keys()):
            raise HTTPException(400, "raw_cookies_forbidden", headers=no_store_headers)
        raw_body = await request.body()
        if not raw_body or not raw_body.strip():
            return
        try:
            parsed = json.loads(raw_body.decode("utf-8"))
        except Exception:
            raise HTTPException(400, "raw_cookies_forbidden", headers=no_store_headers) from None
        if not isinstance(parsed, dict):
            raise HTTPException(400, "raw_cookies_forbidden", headers=no_store_headers)
        try:
            _YouTubeSessionActionPayload.model_validate(parsed)
        except _PydanticValidationError:
            raise HTTPException(400, "raw_cookies_forbidden", headers=no_store_headers) from None

    def _allowed_origins(request: Request) -> set[str]:
        base = str(request.base_url).rstrip("/")
        allowed = {base}
        if desktop_host:
            fwd_proto = (request.headers.get("x-forwarded-proto") or "").split(",")[0].strip().lower()
            fwd_host = (request.headers.get("x-forwarded-host") or request.headers.get("host") or "").split(",")[0].strip()
            scheme = fwd_proto if fwd_proto in ("http", "https") else request.url.scheme
            netloc = fwd_host or request.url.netloc
            if netloc:
                allowed.add(f"{scheme}://{netloc}".rstrip("/"))
                # Cloudflare Quick Tunnels terminate TLS externally while forwarding HTTP locally.
                if scheme == "http" and request.url.hostname and not _is_private_ip(request.url.hostname) and request.url.hostname not in _LOCAL:
                    allowed.add(f"https://{netloc}".rstrip("/"))
        return allowed

    _catalog_engine_ref: list[MusicCatalogEngine] = []

    def _check_network_and_origin(request: Request, *, require_lan_auth: bool = True) -> None:
        if not request.client:
            raise HTTPException(404)
        client_host = request.client.host
        url_host = request.url.hostname
        forwarded = any(k in request.headers for k in ("cf-connecting-ip", "x-forwarded-for", "forwarded"))
        private_host = _is_private_ip(url_host) or url_host in _LOCAL
        local_request = is_local_request(request)

        # Keep the isolated LAN strict and the desktop's explicit tunnel hosts working.
        if not desktop_host or private_host:
            if forwarded or (not local_request and not (_is_private_ip(client_host) and private_host)):
                raise HTTPException(404)

        if not local_request and lan_requires_pairing():
            lan_token = configured_lan_token()
            if not desktop_host and not lan_token:
                raise HTTPException(404)
            if require_lan_auth and not matches_lan_token(request, lan_token):
                raise HTTPException(
                    401,
                    "lan_token_required",
                    headers={**_HEADERS, "X-ImageX-Stream-Error": "lan_token_required"},
                )

        origin = request.headers.get("origin")
        if (origin and origin.rstrip("/") not in _allowed_origins(request)) or (
            request.method in _MUTATING_METHODS and not origin
        ):
            raise HTTPException(403, "local_origin_required")
        if safe_mode_enabled():
            if _catalog_engine_ref:
                _catalog_engine_ref[0].invalidate_for_safe_mode()
            raise HTTPException(
                403,
                "music_unclassified_in_safe_mode",
                headers={**_HEADERS, "X-ImageX-Stream-Error": "music_unclassified_in_safe_mode"},
            )

    def _owner_scope_for_request(request: Request, media_device: str = "") -> str:
        raw_dev = (request.headers.get("x-imagex-device-id") or media_device).strip()
        device_id = raw_dev if _DEVICE_ID_RE.fullmatch(raw_dev) else "default"
        if is_local_request(request):
            return f"loopback:{device_id}"
        lan_token = configured_lan_token()
        if matches_lan_token(request, lan_token):
            owner = lan_token
        else:
            owner = f"unpaired:{request.client.host if request.client else ''}"
        digest = sha256(f"{owner}:{device_id}".encode("utf-8")).hexdigest()[:16]
        return f"lan:{digest}"

    def guard(request: Request) -> None:
        _check_network_and_origin(request, require_lan_auth=True)

    def library_sync_guard(request: Request) -> None:
        """Guard for shared library sync: blocks unauthenticated public tunnels even when desktop Wi-Fi pairing is off."""
        guard(request)
        if not request.client:
            raise HTTPException(404)
        client_host = request.client.host
        url_host = request.url.hostname
        forwarded = any(
            k in request.headers
            for k in ("cf-connecting-ip", "x-forwarded-for", "forwarded", "x-real-ip")
        )
        private_host = _is_private_ip(url_host) or url_host in _LOCAL
        private_client = _is_private_ip(client_host) or client_host in _LOCAL
        is_private_tailscale = _is_private_tailscale_request(request)
        is_public_tunnel = (not is_private_tailscale) and (forwarded or not private_host or not private_client)
        if is_public_tunnel:
            lan_token = configured_lan_token()
            if not lan_token:
                raise HTTPException(403, "public_tunnel_sync_disabled_without_auth", headers=_HEADERS)
            if not matches_lan_token(request, lan_token):
                raise HTTPException(401, "public_tunnel_auth_required", headers=_HEADERS)

    def require_desktop_settings(request: Request) -> None:
        if not desktop_host or not is_local_request(request):
            raise HTTPException(404)
        guard(request)

    def set_lan_cookie(response: Response, request: Request, token: str) -> None:
        response.set_cookie(
            key=_LAN_COOKIE,
            value=token,
            httponly=True,
            secure=(request.url.scheme == "https"),
            samesite="strict",
            path="/api/music",
            max_age=_LAN_COOKIE_MAX_AGE,
        )

    def renew_lan_cookie(request: Request, response: JSONResponse) -> JSONResponse:
        """Extend browser pairing on successful library reads, including older cookies."""
        cookie = request.cookies.get(_LAN_COOKIE)
        if cookie and not is_local_request(request):
            token = configured_lan_token()
            if hmac.compare_digest(cookie.encode(), token.encode()):
                set_lan_cookie(response, request, token)
        return response

    def library() -> MusicLibrary:
        return MusicLibrary(data / "catalogue.sqlite3")

    def track_summary(track: dict) -> dict:
        return {**{key: value for key, value in track.items() if key != "lyrics"},
                "has_lyrics": bool(track["lyrics"])}

    def _save_validated_cover(self_validated, source_label: str, source_url: str | None) -> MusicCoverArt:
        covers_dir = data / "covers"
        ext = ".png" if self_validated.mime_type == "image/png" else ".jpg"
        cover_id = f"{self_validated.sha256}{ext}"
        _atomic_write_cover_bytes(covers_dir / cover_id, self_validated.image_bytes)
        return MusicCoverArt(
            cover_id=cover_id,
            source=source_label,  # type: ignore[arg-type]
            mime_type=self_validated.mime_type,  # type: ignore[arg-type]
            width=self_validated.width,
            height=self_validated.height,
            byte_size=len(self_validated.image_bytes),
            sha256=self_validated.sha256,
            source_url=source_url,
            approved_manual_crop=self_validated.approved_manual_crop,
        )

    def _collect_track_tags_and_cover(
        lib: MusicLibrary,
        track: dict,
        recording_id: str | None,
        release_id: str | None,
    ) -> tuple[dict, dict, bytes | None, str | None]:
        if not recording_id or not release_id:
            auto_rec_id, auto_rel_id = lib.find_track_release_context(track["id"])
            recording_id = recording_id or auto_rec_id
            release_id = release_id or auto_rel_id

        tag_data: dict = {
            "title": track["title"],
            "artist": track["artist"],
            "album": track["album"],
            "album_artist": track["album_artist"],
            "genre": track["genre"],
            "release_date": track["release_date"],
            "track_number": track["track_number"],
            "disc_number": track["disc_number"],
            "lyrics": track["lyrics"],
        }
        track_updates: dict = {}
        cover_bytes: bytes | None = None
        cover_mime: str | None = None

        if recording_id:
            rec = lib.get_recording(recording_id)
            if rec is None:
                raise HTTPException(404, "recording_not_found")
            formatted_artist = format_artist_credit(rec.track_artists, rec.featuring_artists)
            tag_data["title"] = f"{rec.title} ({rec.version_tag})" if rec.version_tag else rec.title
            if formatted_artist:
                tag_data["artist"] = formatted_artist
            if rec.isrc:
                tag_data["isrc"] = rec.isrc
            track_updates["title"] = tag_data["title"]
            if formatted_artist:
                track_updates["artist"] = formatted_artist

        if release_id:
            rel = lib.get_release_edition(release_id)
            if rel is None:
                raise HTTPException(404, "release_not_found")
            tag_data["album"] = rel.album_title
            tag_data["album_artist"] = rel.album_artist
            if rel.release_date:
                tag_data["release_date"] = rel.release_date
            elif rel.release_year:
                tag_data["release_date"] = str(rel.release_year)
            if rel.total_tracks:
                tag_data["total_tracks"] = rel.total_tracks
            if rel.total_discs:
                tag_data["total_discs"] = rel.total_discs
            track_updates["album"] = rel.album_title
            track_updates["album_artist"] = rel.album_artist
            if tag_data.get("release_date"):
                track_updates["release_date"] = tag_data["release_date"]
            if recording_id:
                for rel_track in rel.tracks:
                    if rel_track.recording_id == recording_id:
                        tag_data["track_number"] = rel_track.track_number
                        tag_data["disc_number"] = rel_track.disc_number
                        track_updates["track_number"] = rel_track.track_number
                        track_updates["disc_number"] = rel_track.disc_number
                        break
            if rel.cover_art is not None:
                cpath = data / "covers" / rel.cover_art.cover_id
                if cpath.is_file() and not cpath.is_symlink():
                    cover_bytes = cpath.read_bytes()
                    cover_mime = rel.cover_art.mime_type

        return tag_data, track_updates, cover_bytes, cover_mime

    @router.get("/lan/access")
    def get_desktop_lan_access(request: Request):
        require_desktop_settings(request)
        return JSONResponse({"requires_pairing": lan_requires_pairing()}, headers=_HEADERS)

    @router.put("/lan/access")
    def set_desktop_lan_access(policy: LanAccessPolicy, request: Request):
        require_desktop_settings(request)
        with pairing_lock:
            try:
                if policy.requires_pairing:
                    data.mkdir(parents=True, exist_ok=True)
                    require_lan_pairing_file.touch()
                else:
                    require_lan_pairing_file.unlink(missing_ok=True)
            except OSError:
                raise HTTPException(503, "lan_settings_unavailable", headers=_HEADERS) from None
        return JSONResponse(policy.model_dump(), headers=_HEADERS)

    @router.post("/lan/pairing-code")
    def desktop_pairing_code(request: Request):
        require_desktop_settings(request)
        with pairing_lock:
            token = configured_lan_token()
            if not token and os.getenv("IMAGEX_MUSIC_LAN_TOKEN") is None:
                try:
                    data.mkdir(parents=True, exist_ok=True)
                    token = secrets.token_urlsafe(24)
                    fd = os.open(pairing_file, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
                    with os.fdopen(fd, "w", encoding="ascii") as file:
                        file.write(token)
                except FileExistsError:
                    token = configured_lan_token()
                except OSError:
                    raise HTTPException(503, "lan_pairing_unavailable", headers=_HEADERS) from None
        if not token:
            raise HTTPException(503, "lan_pairing_unavailable", headers=_HEADERS)
        return JSONResponse({"token": token}, headers=_HEADERS)

    @router.post("/lan/pair")
    def lan_pair(payload: LanPairInput, request: Request):
        """Opt-in private-LAN pairing: sets an HttpOnly SameSite=Strict cookie for mobile PWA audio."""
        _check_network_and_origin(request, require_lan_auth=False)
        lan_token = configured_lan_token()
        if not lan_token:
            raise HTTPException(404)
        if not hmac.compare_digest(payload.token.strip().encode(), lan_token.encode()):
            raise HTTPException(401, "invalid_lan_token", headers=_HEADERS)
        res = JSONResponse({"paired": True}, headers=_HEADERS)
        set_lan_cookie(res, request, lan_token)
        return res

    @router.post("/lan/unpair")
    def lan_unpair(request: Request):
        _check_network_and_origin(request, require_lan_auth=False)
        res = JSONResponse({"paired": False}, headers=_HEADERS)
        res.delete_cookie(key=_LAN_COOKIE, path="/api/music")
        return res

    @router.get("/catalog")
    def catalogue(request: Request):
        guard(request)
        catalogue = library().catalogue()
        catalogue["tracks"] = [track_summary(track) for track in catalogue["tracks"]]
        return renew_lan_cookie(request, JSONResponse(catalogue, headers=_HEADERS))

    @router.post("/youtube/preview")
    def youtube_preview(payload: YouTubePreviewInput, request: Request):
        guard(request)
        try:
            list_id = playlist_id_from_link(payload.url)
        except PlaylistLinkError:
            raise HTTPException(422, "invalid_youtube_playlist_link") from None
        key = os.getenv("IMAGEX_YOUTUBE_DATA_API_KEY", "").strip()
        if not key and not youtube_preview_public:
            raise HTTPException(503, "youtube_data_api_not_configured") from None
        try:
            if key:
                with httpx.Client(timeout=6, follow_redirects=False, trust_env=False) as client:
                    result = preview_playlist(client, key, list_id)
            else:
                result = youtube_preview_public(list_id)
        except YouTubePreviewError as exc:
            raise HTTPException(502, str(exc), headers=_HEADERS) from None
        guard(request)
        return JSONResponse(result, headers=_HEADERS)

    def _save_youtube_offline_by_id(
        video_id: str,
        quality: QualityProfile,
        supported_audio_codecs: list[str] | None,
        request: Request,
        *,
        device_only: bool = False,
    ) -> Response:
        guard(request)
        ffmpeg = ffmpeg_path() if ffmpeg_path else None
        if not ffmpeg or not ffprobe or not youtube_audio:
            raise HTTPException(503, "audio_tools_unavailable")
        if not re.fullmatch(r"[A-Za-z0-9_-]{11}", video_id):
            raise HTTPException(422, "invalid_youtube_video_link")
        if not export_slot.acquire(blocking=False):
            raise HTTPException(429, "audio_export_busy")
        try:
            guard(request)
            data.mkdir(parents=True, exist_ok=True)
            with TemporaryDirectory(prefix=".youtube-", dir=data) as temp:
                staging = Path(temp)
                try:
                    source, tags, title = youtube_audio(video_id, staging, cancelled=safe_mode_enabled)
                except Exception as exc:
                    guard(request)
                    from .music_sources.ytdlp_guard import YouTubeBotCheckError, classify_ytdlp_youtube_error
                    err_code = classify_ytdlp_youtube_error(exc, "youtube_audio_unavailable")
                    retry_after = str(exc.retry_after_s) if isinstance(exc, YouTubeBotCheckError) else "30"
                    if err_code == "stream_bot_check":
                        raise HTTPException(
                            503,
                            "stream_bot_check",
                            headers={**_HEADERS, "X-ImageX-Stream-Error": "stream_bot_check", "Retry-After": retry_after},
                        ) from None
                    if err_code == "stream_rate_limited":
                        raise HTTPException(
                            429,
                            "stream_rate_limited",
                            headers={**_HEADERS, "X-ImageX-Stream-Error": "stream_rate_limited", "Retry-After": retry_after},
                        ) from None
                    raise HTTPException(502, "youtube_audio_unavailable") from None
                guard(request)
                exported = export_audio(
                    source,
                    staging,
                    stem="offline",
                    ffmpeg=Path(ffmpeg),
                    ffprobe=ffprobe,
                    metadata=tags,
                    fallback_title="".join(c for c in title if c.isprintable())[:300] or video_id,
                    quality=quality,
                    supported_audio_codecs=supported_audio_codecs,
                    musicbrainz_user_agent=os.getenv("IMAGEX_MUSICBRAINZ_USER_AGENT", "").strip(),
                )
                guard(request)
                approved = getattr(request.state, "catalog_audio", None)
                if approved:
                    from .music_sources.album_audio_matcher import duration_tolerance_ms
                    if approved.id != video_id or (approved.duration_ms and (not exported.duration_ms or
                            abs(approved.duration_ms - exported.duration_ms) > duration_tolerance_ms(approved.duration_ms))):
                        raise HTTPException(409, "catalog_recording_changed", headers=_HEADERS)
                if device_only:
                    with exported.output_path.open("rb") as result_file:
                        digest = file_digest(result_file, "sha256").hexdigest()
                        result_file.seek(0)
                        content = result_file.read()
                    guard(request)
                    device_headers = {
                        **_HEADERS,
                        "X-ImageX-Audio-SHA256": digest,
                        "X-ImageX-Audio-Id": video_id,
                        "X-ImageX-Audio-Telemetry": exported.telemetry.model_dump_json(),
                    }
                    if exported.duration_ms is not None and exported.duration_ms > 0:
                        device_headers["X-ImageX-Audio-Duration-Ms"] = str(int(exported.duration_ms))
                    return Response(
                        content,
                        media_type=_EXT_TO_MIME.get(exported.output_path.suffix, "application/octet-stream"),
                        headers=device_headers,
                    )
                with exported.output_path.open("rb") as result_file:
                    track = LocalMusicImport(library(), data / "blobs", ffprobe=ffprobe).import_audio(
                        exported.output_path.name, result_file
                    )
            guard(request)
            response_body = {**track_summary(track), "telemetry": exported.telemetry.model_dump()}
            return JSONResponse(response_body, headers=_HEADERS)
        except InvalidAudio:
            raise HTTPException(422, "invalid_audio_for_export") from None
        except AudioProbeUnavailable:
            raise HTTPException(503, "audio_tools_unavailable") from None
        finally:
            export_slot.release()

    @router.post("/youtube/offline")
    def youtube_offline(payload: YouTubeOfflineInput, request: Request):
        guard(request)
        try:
            video_id = video_id_from_link(payload.url)
        except PlaylistLinkError:
            raise HTTPException(422, "invalid_youtube_video_link") from None
        return _save_youtube_offline_by_id(video_id, payload.quality, payload.supported_audio_codecs, request)

    @router.post("/offline/videos/{video_id}")
    def offline_video(video_id: str, request: Request):
        guard(request)
        if not downloaded_video or not re.fullmatch(r"[a-zA-Z0-9_-]{1,100}", video_id):
            raise HTTPException(404, "offline_video_not_found")
        saved = downloaded_video(video_id)
        if not saved:
            raise HTTPException(404, "offline_video_not_found")
        ffmpeg = ffmpeg_path() if ffmpeg_path else None
        if not ffmpeg or not ffprobe:
            raise HTTPException(503, "audio_tools_unavailable")
        if not export_slot.acquire(blocking=False):
            raise HTTPException(429, "audio_export_busy")
        staging = None
        keep_for_delivery = False
        try:
            guard(request)
            source, title = saved
            title = "".join(c for c in title if c.isprintable())[:160].strip() or "Audio"
            data.mkdir(parents=True, exist_ok=True)
            staging = TemporaryDirectory(prefix=".export-", dir=data)
            output = Path(staging.name) / "offline.mp3"
            export_mp3(source, output, ffmpeg=Path(ffmpeg), ffprobe=ffprobe,
                       metadata={}, fallback_title=title,
                       musicbrainz_user_agent=os.getenv("IMAGEX_MUSICBRAINZ_USER_AGENT", "").strip())
            guard(request)
            safe_name = re.sub(r'[^\w .-]', "_", title).strip(". ") or "Audio"
            response = FileResponse(output, media_type="audio/mpeg", filename=safe_name + ".mp3",
                                    headers=_HEADERS, background=BackgroundTask(staging.cleanup))
            keep_for_delivery = True
            return response
        except InvalidAudio:
            raise HTTPException(422, "invalid_audio_for_export") from None
        except AudioProbeUnavailable:
            raise HTTPException(503, "audio_tools_unavailable") from None
        finally:
            export_slot.release()
            if staging and not keep_for_delivery:
                staging.cleanup()

    @router.post("/playlists")
    def save_playlist(payload: PlaylistInput, request: Request):
        guard(request)
        try:
            saved = library().save_local_playlist(payload.name, [item.model_dump() for item in payload.items], payload.id)
        except KeyError:
            raise HTTPException(404, "playlist_not_found") from None
        except ValueError:
            raise HTTPException(422, "invalid_playlist") from None
        guard(request)
        return JSONResponse(saved, headers=_HEADERS)

    @router.get("/playlists/saved-catalog")
    def list_saved_catalog_playlists(request: Request):
        guard(request)
        snapshots = library().list_saved_catalog_playlists()
        guard(request)
        return JSONResponse({"playlists": snapshots}, headers=_HEADERS)

    @router.put("/playlists/saved-catalog")
    def save_catalog_playlist(snapshot: CatalogPlaylistSnapshot, request: Request):
        guard(request)
        if any(track.recording.track_id or track.recording.manual_override_fields for track in snapshot.tracks):
            raise HTTPException(422, "invalid_catalog_playlist", headers=_HEADERS)
        saved = library().save_catalog_playlist(snapshot.playlist_id, snapshot.model_dump(mode="json"))
        guard(request)
        return JSONResponse(saved, headers=_HEADERS)

    @router.post("/tracks")
    async def import_track(request: Request):
        guard(request)
        if not ffprobe:
            raise HTTPException(503, "audio_probe_unavailable")
        name = unquote(request.headers.get("x-imagex-filename", ""))
        is_m4b = name.strip().lower().endswith(".m4b")
        limit = 500 * 1024 * 1024 if is_m4b else 100 * 1024 * 1024
        with SpooledTemporaryFile(max_size=1024 * 1024) as body:
            size = 0
            async for chunk in request.stream():
                size += len(chunk)
                if size > limit:
                    raise HTTPException(413, "audio_too_large")
                body.write(chunk)
            body.seek(0)
            guard(request)

            def save():
                guard(request)
                return LocalMusicImport(
                    library(), data / "blobs", ffprobe=ffprobe, max_bytes=limit
                ).import_audio(name, body)

            try:
                track = await run_in_threadpool(save)
            except InvalidAudio:
                raise HTTPException(422, "invalid_audio") from None
            except AudioProbeUnavailable:
                raise HTTPException(503, "audio_probe_unavailable") from None
        guard(request)
        return JSONResponse(track_summary(track), headers=_HEADERS)

    @router.get("/tracks/{track_id}/lyrics")
    def lyrics(track_id: str, request: Request, format: str | None = None):
        guard(request)
        if not re.fullmatch(r"[a-f0-9]{32}", track_id):
            raise HTTPException(404)
        track = library().find_track(track_id)
        text = track["lyrics"] if track and track["source"] == "local" else ""
        if format == "structured":
            blob: Path | None = None
            if track and track["source"] == "local":
                digest = track["source_id"]
                if re.fullmatch(r"[a-f0-9]{64}", digest):
                    candidate = data / "blobs" / digest
                    if candidate.is_file() and not candidate.is_symlink():
                        blob = candidate
            parsed = extract_embedded_lyrics(blob, fallback_text=text)
            if not parsed["lines"]:
                raise HTTPException(404, "lyrics_not_available", headers=_HEADERS)
            guard(request)
            return JSONResponse({**parsed, "text": text or parsed["plain_text"]}, headers=_HEADERS)
        if not text:
            raise HTTPException(404, "lyrics_not_available", headers=_HEADERS)
        guard(request)
        return JSONResponse({"text": text}, headers=_HEADERS)

    @router.get("/lyrics/lookup")
    async def lookup_remote_lyrics(
        request: Request,
        title: str = "",
        artist: str = "",
        duration_sec: int | None = None,
    ):
        guard(request)
        clean_title = " ".join((title or "").strip().split())
        clean_artist = " ".join((artist or "").strip().split())
        if not clean_title:
            raise HTTPException(422, "title_required", headers=_HEADERS)

        from .music_sources.lyrics_parser import parse_lrc

        timeout = httpx.Timeout(connect=2.5, read=4.5, write=2.5, pool=2.5)
        candidate: dict | None = None
        try:
            async with httpx.AsyncClient(timeout=timeout, trust_env=False) as client:
                params: dict[str, str | int] = {"track_name": clean_title}
                if clean_artist:
                    params["artist_name"] = clean_artist
                if duration_sec and duration_sec > 0:
                    params["duration"] = int(duration_sec)
                resp = await client.get(
                    "https://lrclib.net/api/get",
                    params=params,
                    headers={"User-Agent": "IMAGEX-MusicHub/1.0"},
                )
                if resp.status_code == 200:
                    data_obj = resp.json()
                    if isinstance(data_obj, dict) and (data_obj.get("syncedLyrics") or data_obj.get("plainLyrics")):
                        candidate = data_obj
                if candidate is None:
                    q_text = f"{clean_title} {clean_artist}".strip()
                    sresp = await client.get(
                        "https://lrclib.net/api/search",
                        params={"q": q_text},
                        headers={"User-Agent": "IMAGEX-MusicHub/1.0"},
                    )
                    if sresp.status_code == 200:
                        rows = sresp.json()
                        if isinstance(rows, list):
                            for row in rows:
                                if isinstance(row, dict) and (row.get("syncedLyrics") or row.get("plainLyrics")):
                                    candidate = row
                                    break
        except httpx.HTTPError:
            candidate = None

        guard(request)
        if not candidate:
            raise HTTPException(404, "lyrics_not_available", headers=_HEADERS)

        synced_raw = str(candidate.get("syncedLyrics") or "").strip()
        plain_raw = str(candidate.get("plainLyrics") or "").strip()
        if synced_raw:
            parsed = parse_lrc(synced_raw)
            if parsed["lines"]:
                return JSONResponse(
                    {
                        "synced": parsed["synced"],
                        "lines": parsed["lines"],
                        "plain_text": parsed["plain_text"] or plain_raw,
                        "source": "lrclib",
                        "text": plain_raw or parsed["plain_text"],
                    },
                    headers=_HEADERS,
                )
        if plain_raw:
            plain_lines = [{"time_ms": None, "text": ln.strip()} for ln in plain_raw.splitlines() if ln.strip()]
            return JSONResponse(
                {
                    "synced": False,
                    "lines": plain_lines,
                    "plain_text": plain_raw,
                    "source": "lrclib",
                    "text": plain_raw,
                },
                headers=_HEADERS,
            )
        raise HTTPException(404, "lyrics_not_available", headers=_HEADERS)

    @router.get("/tracks/{track_id}/chapters")
    def track_chapters(track_id: str, request: Request):
        guard(request)
        if not re.fullmatch(r"[a-f0-9]{32}", track_id):
            raise HTTPException(404)
        track = library().find_track(track_id)
        digest = track["source_id"] if track and track["source"] == "local" else ""
        if not re.fullmatch(r"[a-f0-9]{64}", digest):
            raise HTTPException(404)
        blob = data / "blobs" / digest
        if blob.is_symlink() or not blob.is_file():
            raise HTTPException(404)
        chapters = probe_audiobook_chapters(ffprobe, blob)
        guard(request)
        return JSONResponse({"track_id": track_id, "chapters": chapters}, headers=_HEADERS)

    @router.api_route("/tracks/{track_id}/audio", methods=["GET", "HEAD"])
    def audio(track_id: str, request: Request, attachment: bool = False):
        guard(request)
        if not re.fullmatch(r"[a-f0-9]{32}", track_id):
            raise HTTPException(404)
        track = library().find_track(track_id)
        digest = track["source_id"] if track and track["source"] == "local" else ""
        if not re.fullmatch(r"[a-f0-9]{64}", digest):
            raise HTTPException(404)
        blob = data / "blobs" / digest
        if blob.is_symlink() or not blob.is_file():
            raise HTTPException(404)
        with blob.open("rb") as f:
            header = f.read(16)
        mime = _detect_blob_mime(header)
        guard(request)
        headers = {**_HEADERS, "X-ImageX-Audio-SHA256": digest}
        if attachment:
            title = re.sub(r'[^\w .-]', "_", track["title"][:140]).strip(". ") or "Audio"
            extension = _MIME_EXTENSIONS[mime]
            return FileResponse(blob, media_type=mime, filename=title + extension, headers=headers)
        return FileResponse(blob, media_type=mime, headers=headers)

    # ---- Stage S3: Zero-Disk Streaming & Isolated Export ----

    def _stream_http_error(exc: StreamUnavailableError) -> HTTPException:
        code = str(exc)
        error_headers = {**_HEADERS, "X-ImageX-Stream-Error": code}
        if code == "stream_rate_limited":
            return HTTPException(429, code, headers={**error_headers, "Retry-After": "10"})
        if code in ("stream_bot_check", "stream_network_offline"):
            return HTTPException(503, code, headers={**error_headers, "Retry-After": "10"})
        if code == "stream_geo_blocked":
            return HTTPException(451, code, headers=error_headers)
        if code in ("stream_age_restricted", "stream_private_or_members", "stream_premium_or_drm"):
            return HTTPException(403, code, headers=error_headers)
        if code == "stream_track_unavailable":
            return HTTPException(404, code, headers=error_headers)
        if code == "stream_not_ready":
            return HTTPException(409, code, headers=error_headers)
        return HTTPException(502, code, headers=error_headers)

    # Browsers probe a file with multiple Range requests. Keep the descriptor and
    # its two-byte probe only in RAM. Recheck access and recording on every request.
    stream_cache = OrderedDict()
    stream_locks = WeakValueDictionary()
    video_stream_cache = OrderedDict()
    video_locks = WeakValueDictionary()
    applied_refresh_tokens: OrderedDict[tuple, str] = OrderedDict()
    neg_stream_cache: OrderedDict[tuple, tuple[float, str]] = OrderedDict()
    # Separated concurrency pools (Etapa 3 Trilha A.1, inspired by INV-013)
    interactive_slots = asyncio.Semaphore(2)
    background_slots = asyncio.Semaphore(1)
    extraction_slots = interactive_slots
    active_extraction_tasks: set[asyncio.Task] = set()
    inflight_lock = asyncio.Lock()

    class _InflightEntry:
        __slots__ = ("task", "waiters", "superseded")

        def __init__(self, task: asyncio.Task):
            self.task = task
            self.waiters = 0
            self.superseded = False

    inflight_extractions: dict[tuple, _InflightEntry] = {}

    class _ClientDisconnectedError(Exception):
        """Internal sentinel raised when the HTTP client closed before streaming began."""

    def _record_applied_refresh_token(key: tuple, token: str) -> None:
        if not token:
            return
        applied_refresh_tokens[key] = token
        applied_refresh_tokens.move_to_end(key)
        while len(applied_refresh_tokens) > 64:
            applied_refresh_tokens.popitem(last=False)

    def _get_negative_stream_error(key: tuple) -> str | None:
        hit = neg_stream_cache.get(key)
        if not hit:
            return None
        if hit[0] <= time.monotonic():
            neg_stream_cache.pop(key, None)
            return None
        neg_stream_cache.move_to_end(key)
        return hit[1]

    def _record_negative_stream_error(key: tuple, code: str, *, expected_session_epoch: int | None = None) -> None:
        if expected_session_epoch is not None and expected_session_epoch != get_session_epoch():
            return
        if code == "stream_network_offline":
            ttl = 4.0
        elif code == "stream_bot_check":
            ttl = 30.0
        elif code == "stream_rate_limited":
            ttl = 8.0
        elif code in (
            "stream_geo_blocked",
            "stream_age_restricted",
            "stream_private_or_members",
            "stream_premium_or_drm",
            "stream_track_unavailable",
            "stream_not_ready",
            "stream_identity_mismatch",
        ):
            ttl = 15.0
        else:
            ttl = 0.0
        if ttl <= 0:
            return
        neg_stream_cache[key] = (time.monotonic() + ttl, code)
        neg_stream_cache.move_to_end(key)
        while len(neg_stream_cache) > 64:
            neg_stream_cache.popitem(last=False)

    async def _run_extracted(fn, *args, priority: str = "interactive", **kwargs):
        """Run blocking yt-dlp extraction while keeping the class semaphore slot held until the thread exits."""
        loop = asyncio.get_running_loop()
        result_future: asyncio.Future = loop.create_future()
        slot_sem = background_slots if priority == "background" else interactive_slots

        async def _runner() -> None:
            async with slot_sem:
                try:
                    res = await run_in_threadpool(fn, *args, **kwargs)
                except BaseException as exc:
                    if not result_future.done():
                        result_future.set_exception(exc)
                    return
                if not result_future.done():
                    result_future.set_result(res)

        task = loop.create_task(_runner())
        active_extraction_tasks.add(task)
        task.add_done_callback(active_extraction_tasks.discard)
        return await asyncio.shield(result_future)

    async def _coalesced_extract(
        inflight_key: tuple,
        fn,
        *args,
        priority: str = "interactive",
        supersede: bool = False,
        **kwargs,
    ):
        """Single-flight coalescing per (kind, video_id, mode, session_epoch).

        Only the leader acquires the semaphore; waiters shield the leader task without
        acquiring a semaphore (zero deadlock). Cancelling one waiter (e.g. iOS Safari HEAD)
        never cancels the shared extraction while other waiters remain.
        """
        loop = asyncio.get_running_loop()
        async with inflight_lock:
            existing = inflight_extractions.get(inflight_key)
            if existing is not None and not existing.task.done():
                if supersede:
                    existing.superseded = True
                    existing = None
            if existing is None or existing.task.done():
                task = loop.create_task(_run_extracted(fn, *args, priority=priority, **kwargs))
                entry = _InflightEntry(task)
                inflight_extractions[inflight_key] = entry
            else:
                entry = existing
            entry.waiters += 1

        try:
            return await asyncio.shield(entry.task)
        finally:
            async with inflight_lock:
                entry.waiters = max(0, entry.waiters - 1)
                if entry.waiters == 0 and not entry.task.done():
                    entry.task.cancel()
                if inflight_extractions.get(inflight_key) is entry and (entry.task.done() or entry.waiters == 0):
                    inflight_extractions.pop(inflight_key, None)

    @router.get("/stream/{item_id}/telemetry")
    async def stream_telemetry(item_id: str, request: Request):
        """Cache-only telemetry endpoint: returns 204 No Content on cache miss without calling yt-dlp."""
        guard(request)
        if not re.fullmatch(r"[A-Za-z0-9_-]{11}", item_id):
            raise HTTPException(422, "invalid_stream_id")
        scope = _owner_scope_for_request(request, request.query_params.get("device", ""))
        session_epoch = get_session_epoch()
        key = (catalog_engine.cache.safety_generation, scope, item_id, session_epoch)
        cached = stream_cache.get(key)
        if not (cached and cached[0] > time.monotonic()):
            return Response(status_code=204, headers=_HEADERS)
        stream_cache.move_to_end(key)
        resolved = cached[1]
        guard(request)
        return JSONResponse(resolved.telemetry.model_dump(), headers=_HEADERS)

    @router.api_route("/stream/{item_id}", methods=["GET", "HEAD"])
    async def stream_audio(item_id: str, request: Request):
        """Stream audio strictly in memory (zero disk writes) or serve local blob if already offline."""
        guard(request)
        # Offline priority: if item_id is an existing 32-hex local track ID, serve directly from local blob
        if re.fullmatch(r"[a-f0-9]{32}", item_id):
            def _lookup_local_offline() -> tuple[Path, str, str] | None:
                track = library().find_track(item_id)
                if track and track["source"] == "local":
                    digest = track["source_id"]
                    blob = data / "blobs" / digest
                    if re.fullmatch(r"[a-f0-9]{64}", digest) and not blob.is_symlink() and blob.is_file():
                        with blob.open("rb") as f:
                            mime = _detect_blob_mime(f.read(16))
                        return blob, mime, digest
                return None

            local_hit = await run_in_threadpool(_lookup_local_offline)
            if local_hit is not None:
                blob, mime, digest = local_hit
                guard(request)
                return FileResponse(
                    blob,
                    media_type=mime,
                    headers={
                        **_HEADERS,
                        "X-ImageX-Playback-Source": "local_offline",
                        "X-ImageX-Audio-SHA256": digest,
                    },
                )
            raise HTTPException(
                404,
                "track_not_found",
                headers={**_HEADERS, "X-ImageX-Stream-Error": "track_not_found"},
            )

        if not re.fullmatch(r"[A-Za-z0-9_-]{11}", item_id):
            raise HTTPException(
                422,
                "invalid_stream_id",
                headers={**_HEADERS, "X-ImageX-Stream-Error": "invalid_stream_id"},
            )
        return await _serve_audio(request, item_id)

    access_logger = logging.getLogger("uvicorn.access")
    if not any(isinstance(item, _RedactCatalogMedia) for item in access_logger.filters):
        access_logger.addFilter(_RedactCatalogMedia())

    @router.api_route("/media/catalog/{binding_id}", methods=["GET", "HEAD"])
    async def catalog_audio(binding_id: str, request: Request, device: str = ""):
        from .music_catalog_engine import CatalogError
        guard(request)
        try:
            sessions = active_registry.get("youtube_music").collection_sessions
            audio = sessions.authorized_audio(binding_id, _owner_scope_for_request(request, device),
                                              catalog_engine.cache.safety_generation)
        except CatalogError as exc:
            raise HTTPException(
                exc.status_code,
                exc.detail,
                headers={**_HEADERS, "X-ImageX-Stream-Error": str(exc.detail)},
            ) from None
        return await _serve_audio(request, audio.id, approved=audio)

    @router.api_route("/stream/{item_id}/video", methods=["GET", "HEAD"])
    async def stream_video(item_id: str, request: Request, mode: Literal["visual", "muxed"] = "visual"):
        """Zero-disk Range-aware MP4 H.264 stream proxy for tracks with a confirmed music video."""
        guard(request)
        if not re.fullmatch(r"[A-Za-z0-9_-]{11}", item_id):
            raise HTTPException(422, "invalid_stream_id", headers=_HEADERS)
        video_only = mode != "muxed"
        scope = _owner_scope_for_request(request, request.query_params.get("device", ""))
        requested_refresh = request.query_params.get("refresh") == "1"
        manual_retry = requested_refresh and request.query_params.get("manual") == "1"
        refresh_token = (request.query_params.get("_r") or "").strip()
        force_refresh = requested_refresh and request.method != "HEAD"
        req_priority = (
            "background"
            if (request.query_params.get("priority") == "background" or (request.headers.get("x-imagex-stream-priority") or "").strip().lower() == "background")
            else "interactive"
        )

        async def resolve_video(rejected: ResolvedAudioStream | None):
            nonlocal force_refresh
            if await request.is_disconnected():
                raise _ClientDisconnectedError()
            is_safe_blocked = bool(safe_mode_enabled())
            req_epoch, cookie_path = get_youtube_session_snapshot(safe_mode_blocked=is_safe_blocked)
            auth_label = "auth" if cookie_path else "anon"
            key = (catalog_engine.cache.safety_generation, scope, item_id, video_only, req_epoch)
            cached = video_stream_cache.get(key)
            effective_force_refresh = force_refresh
            if (
                effective_force_refresh
                and refresh_token
                and applied_refresh_tokens.get(key) == refresh_token
            ):
                effective_force_refresh = False
            if not effective_force_refresh and cached and cached[0] > time.monotonic() and cached[1] is not rejected:
                video_stream_cache.move_to_end(key)
                return cached[1]
            force_refresh = False
            video_stream_cache.pop(key, None)
            if not manual_retry:
                neg = _get_negative_stream_error(key)
                if neg:
                    raise StreamUnavailableError(neg)
            guard(request)
            inflight_key = ("video_visual" if video_only else "video_muxed", item_id, auth_label, req_epoch)
            try:
                stream = await _coalesced_extract(
                    inflight_key,
                    resolve_public_youtube_video_stream,
                    item_id,
                    priority=req_priority,
                    supersede=manual_retry,
                    video_only=video_only,
                    bypass_video_cooldown=manual_retry,
                    cookiefile_override=cookie_path,
                    session_epoch=req_epoch,
                    safe_mode_blocked=is_safe_blocked,
                )
            except StreamUnavailableError as exc:
                _record_negative_stream_error(key, str(exc), expected_session_epoch=req_epoch)
                raise
            guard(request)
            if req_epoch == get_session_epoch():
                neg_stream_cache.pop(key, None)
                video_stream_cache[key] = (time.monotonic() + 1800, stream)
                while len(video_stream_cache) > 32:
                    video_stream_cache.popitem(last=False)
                if requested_refresh and refresh_token:
                    _record_applied_refresh_token(key, refresh_token)
            return stream

        try:
            if await request.is_disconnected():
                return Response(status_code=499, headers=_HEADERS)
            status_code, resp_headers, iterator, resolved = await open_proxied_audio_stream(
                resolve_video,
                range_header=request.headers.get("range"),
                if_range_header=request.headers.get("if-range"),
                method=request.method,
                client_factory=stream_client_factory,
            )
        except _ClientDisconnectedError:
            return Response(status_code=499, headers=_HEADERS)
        except StreamUnavailableError as exc:
            raise _stream_http_error(exc) from None

        try:
            guard(request)
            if await request.is_disconnected():
                if iterator is not None:
                    await iterator.aclose()
                return Response(status_code=499, headers=_HEADERS)
        except BaseException:
            if iterator is not None:
                await iterator.aclose()
            raise
        resp_headers["X-ImageX-Media-Kind"] = "music_video"
        resp_headers["X-ImageX-Video-Mode"] = "visual" if video_only else "muxed"
        if resolved.height:
            resp_headers["X-ImageX-Video-Height"] = str(resolved.height)
        if request.method == "HEAD" or iterator is None:
            return Response(status_code=status_code, headers=resp_headers)
        return StreamingResponse(iterator, status_code=status_code, headers=resp_headers)

    stream_diag_logger = logging.getLogger("imagex.music.stream")

    async def _serve_audio(request: Request, item_id: str, approved=None):
        if on_stream_activity is not None:
            try:
                on_stream_activity()
            except Exception:
                pass
        t0 = time.monotonic()
        diag_id = "catalog" if approved is not None else item_id
        req_range = request.headers.get("range")
        req_if_range = request.headers.get("if-range")
        req_ua = (request.headers.get("user-agent") or "")[:64]
        scope = _owner_scope_for_request(request, request.query_params.get("device", ""))
        requested_refresh = request.query_params.get("refresh") == "1"
        manual_retry = requested_refresh and request.query_params.get("manual") == "1"
        refresh_token = (request.query_params.get("_r") or "").strip()
        hard_refresh = request.query_params.get("hard") == "1"
        force_refresh = requested_refresh and request.method != "HEAD"
        req_priority = (
            "background"
            if (request.query_params.get("priority") == "background" or (request.headers.get("x-imagex-stream-priority") or "").strip().lower() == "background")
            else "interactive"
        )
        served_from_neg_cache = False
        key = (catalog_engine.cache.safety_generation, scope, item_id, get_session_epoch())

        async def resolve(rejected: ResolvedAudioStream | None):
            nonlocal force_refresh, served_from_neg_cache, key
            if await request.is_disconnected():
                raise _ClientDisconnectedError()
            is_safe_blocked = bool(safe_mode_enabled())
            req_epoch, cookie_path = get_youtube_session_snapshot(safe_mode_blocked=is_safe_blocked)
            auth_label = "auth" if cookie_path else "anon"
            key = (catalog_engine.cache.safety_generation, scope, item_id, req_epoch)
            cached = stream_cache.get(key)
            effective_force_refresh = force_refresh
            if (
                effective_force_refresh
                and refresh_token
                and applied_refresh_tokens.get(key) == refresh_token
            ):
                effective_force_refresh = False
            now_mono = time.monotonic()
            cached_is_fresh = bool(cached and cached[0] > now_mono and (cached[0] - now_mono) > 1770.0)
            if (
                effective_force_refresh
                and not hard_refresh
                and not manual_retry
                and rejected is None
                and cached
                and cached[0] > now_mono
                and (has_remuxed_m4a_cached(cached[1].url) or cached_is_fresh)
            ):
                effective_force_refresh = False
            if not effective_force_refresh and cached and cached[0] > now_mono and cached[1] is not rejected:
                stream_cache.move_to_end(key)
                return checked(cached[1])
            if hard_refresh and cached:
                evict_remuxed_m4a_cache(cached[1].url)
            force_refresh = False
            stream_cache.pop(key, None)
            if not manual_retry:
                neg = _get_negative_stream_error(key)
                if neg:
                    served_from_neg_cache = True
                    raise StreamUnavailableError(neg)
            guard(request)
            inflight_key = ("audio", item_id, auth_label, req_epoch)
            try:
                if stream_resolver:
                    stream = await _coalesced_extract(
                        inflight_key,
                        stream_resolver,
                        item_id,
                        priority=req_priority,
                        supersede=manual_retry,
                    )
                else:
                    stream = await _coalesced_extract(
                        inflight_key,
                        resolve_public_youtube_audio_stream,
                        item_id,
                        priority=req_priority,
                        supersede=manual_retry,
                        prefer_aac=True,
                        bypass_video_cooldown=manual_retry,
                        cookiefile_override=cookie_path,
                        session_epoch=req_epoch,
                        safe_mode_blocked=is_safe_blocked,
                    )
            except StreamUnavailableError as exc:
                _record_negative_stream_error(key, str(exc), expected_session_epoch=req_epoch)
                raise
            guard(request)
            checked_stream = checked(stream)
            if req_epoch == get_session_epoch():
                neg_stream_cache.pop(key, None)
                # YouTube googlevideo URLs remain valid for hours, and open_proxied_audio_stream
                # already refreshes on 403/410. Keeping the cache TTL at 30 minutes prevents
                # mid-song re-extraction on tracks longer than 90s (which breaks AVFoundation EOF).
                stream_cache[key] = (time.monotonic() + 1800, checked_stream, None)
                while len(stream_cache) > 64:
                    stream_cache.popitem(last=False)
                if requested_refresh and refresh_token:
                    _record_applied_refresh_token(key, refresh_token)
            return checked_stream

        def checked(stream):
            if approved:
                from .music_sources.album_audio_matcher import duration_tolerance_ms
                if stream.resolved_id != approved.id:
                    raise StreamUnavailableError("stream_identity_mismatch")
                if (approved.duration_ms and stream.duration_ms and
                        abs(approved.duration_ms - stream.duration_ms) > duration_tolerance_ms(approved.duration_ms)):
                    raise StreamUnavailableError("stream_duration_mismatch")
            return stream

        probe = (
            approved
            and request.method == "GET"
            and request.headers.get("range") == "bytes=0-1"
            and not request.headers.get("if-range")
        )
        try:
            if await request.is_disconnected():
                return Response(status_code=499, headers=_HEADERS)
            cached = stream_cache.get(key)
            if probe and not force_refresh and cached and cached[0] > time.monotonic() and cached[2]:
                stream_cache.move_to_end(key)
                checked(cached[1])
                payload, headers = cached[2]
                stream_diag_logger.info(
                    "audio_stream id=%s src=probe_cache method=%s range=%r if_range=%r status=206 ttfb_ms=%.1f ua=%r",
                    diag_id, request.method, req_range, req_if_range, (time.monotonic() - t0) * 1000.0, req_ua,
                )
                return Response(content=payload, status_code=206, headers=headers)
            status_code, resp_headers, iterator, resolved = await open_proxied_audio_stream(
                resolve,
                range_header=req_range,
                if_range_header=req_if_range,
                method=request.method,
                client_factory=stream_client_factory,
            )
        except _ClientDisconnectedError:
            return Response(status_code=499, headers=_HEADERS)
        except StreamUnavailableError as exc:
            ttfb_ms = (time.monotonic() - t0) * 1000.0
            is_quiet_head_repeat = (
                request.method == "HEAD"
                and str(exc) in ("stream_bot_check", "stream_rate_limited")
                and (served_from_neg_cache or ttfb_ms < 50.0)
            )
            log_fn = stream_diag_logger.debug if is_quiet_head_repeat else stream_diag_logger.warning
            log_fn(
                "audio_stream id=%s src=error method=%s range=%r err=%s ttfb_ms=%.1f ua=%r",
                diag_id, request.method, req_range, exc, ttfb_ms, req_ua,
            )
            raise _stream_http_error(exc) from None

        try:
            guard(request)
            if await request.is_disconnected():
                if iterator is not None:
                    await iterator.aclose()
                return Response(status_code=499, headers=_HEADERS)
        except BaseException:
            if iterator is not None:
                await iterator.aclose()
            raise
        stream_diag_logger.info(
            "audio_stream id=%s src=proxy method=%s range=%r if_range=%r status=%d cr=%r cl=%r cc=%r ttfb_ms=%.1f ua=%r",
            diag_id,
            request.method,
            req_range,
            req_if_range,
            status_code,
            resp_headers.get("Content-Range"),
            resp_headers.get("Content-Length"),
            resp_headers.get("Cache-Control"),
            (time.monotonic() - t0) * 1000.0,
            req_ua,
        )
        if request.method == "HEAD" or iterator is None:
            return Response(status_code=status_code, headers=resp_headers)
        if (probe and status_code == 206 and resp_headers.get("Content-Length") == "2" and
                re.fullmatch(r"bytes 0-1/[1-9][0-9]*", resp_headers.get("Content-Range", ""))):
            payload = bytearray()
            try:
                async for chunk in iterator:
                    if len(payload) + len(chunk) > 2:
                        raise HTTPException(502, "invalid_stream_probe", headers=_HEADERS)
                    payload.extend(chunk)
            finally:
                await iterator.aclose()
            if len(payload) != 2:
                raise HTTPException(502, "invalid_stream_probe", headers=_HEADERS)
            guard(request)
            cached = stream_cache.get(key)
            if cached and cached[1] is resolved:
                stream_cache[key] = (cached[0], resolved, (bytes(payload), resp_headers))
            return Response(content=bytes(payload), status_code=206, headers=resp_headers)
        return StreamingResponse(iterator, status_code=status_code, headers=resp_headers)

    def _export_local_track_by_id(
        track_id: str,
        quality: QualityProfile,
        supported_audio_codecs: list[str] | None,
        recording_id: str | None,
        release_id: str | None,
        request: Request,
    ) -> Response:
        guard(request)
        lib = library()
        track = lib.find_track(track_id)
        if not track or track["source"] != "local":
            raise HTTPException(404, "track_not_found")
        digest = track["source_id"]
        blob = data / "blobs" / digest
        if not re.fullmatch(r"[a-f0-9]{64}", digest) or blob.is_symlink() or not blob.is_file():
            raise HTTPException(404, "track_blob_not_found")
        ffmpeg = ffmpeg_path() if ffmpeg_path else None
        if not ffmpeg or not ffprobe:
            raise HTTPException(503, "audio_tools_unavailable")
        if not export_slot.acquire(blocking=False):
            raise HTTPException(429, "audio_export_busy")

        staging = None
        keep_for_delivery = False
        try:
            guard(request)
            tag_data, _, cover_bytes, cover_mime = _collect_track_tags_and_cover(
                lib, track, recording_id, release_id
            )
            try:
                src_fmt = detect_audio_format(blob)
            except ValueError:
                raise HTTPException(422, "unsupported_audio_format_for_export") from None

            data.mkdir(parents=True, exist_ok=True)
            staging = TemporaryDirectory(prefix=".export-", dir=data)
            staging_dir = Path(staging.name)
            staged_input = staging_dir / f"source.{src_fmt}"
            shutil.copy2(blob, staged_input)

            exported = export_audio(
                staged_input,
                staging_dir / "out",
                stem="exported",
                ffmpeg=Path(ffmpeg),
                ffprobe=ffprobe,
                metadata=tag_data,
                fallback_title=str(tag_data.get("title") or track["title"] or "Audio"),
                quality=quality,
                supported_audio_codecs=supported_audio_codecs,
                cover_bytes=cover_bytes,
                cover_mime=cover_mime,
                musicbrainz_user_agent=os.getenv("IMAGEX_MUSICBRAINZ_USER_AGENT", "").strip(),
            )
            guard(request)

            safe_title = re.sub(r'[^\w .-]', "_", str(tag_data.get("title") or track["title"])[:140]).strip(". ") or "Audio"
            tr_num = tag_data.get("track_number")
            prefix = f"{int(tr_num):02d} - " if isinstance(tr_num, int) and tr_num >= 1 else ""
            ext = exported.output_path.suffix.lower()
            mime = _EXT_TO_MIME.get(ext, "application/octet-stream")
            export_headers = {
                **_HEADERS,
                "X-ImageX-Processing-Mode": exported.telemetry.processing_mode,
                "X-ImageX-Source-Codec": str(exported.telemetry.source.codec or "unknown"),
                "X-ImageX-Saved-Codec": str((exported.telemetry.saved_file.codec if exported.telemetry.saved_file else None) or "unknown"),
                "X-ImageX-Saved-Lossless": "true" if (exported.telemetry.saved_file and exported.telemetry.saved_file.is_lossless) else "false",
            }
            response = FileResponse(
                exported.output_path,
                media_type=mime,
                filename=f"{prefix}{safe_title}{ext}",
                headers=export_headers,
                background=BackgroundTask(staging.cleanup),
            )
            keep_for_delivery = True
            return response
        except InvalidAudio:
            raise HTTPException(422, "invalid_audio_for_export") from None
        except AudioProbeUnavailable:
            raise HTTPException(503, "audio_tools_unavailable") from None
        finally:
            export_slot.release()
            if staging and not keep_for_delivery:
                staging.cleanup()

    @router.post("/export")
    def export_external_file(payload: MusicExportInput, request: Request):
        """Export a tagged file with embedded cover for external players; cleans up all staging files."""
        return _export_local_track_by_id(
            payload.track_id,
            payload.quality,
            payload.supported_audio_codecs,
            payload.recording_id,
            payload.release_id,
            request,
        )

    # ---- Stage S1 & S2: Metadata Editions, Manual Correction, Covers & In-Place Retagging ----

    @router.post("/metadata/search-editions")
    def metadata_search_editions_route(payload: EditionSearchInput, request: Request):
        guard(request)
        user_agent = os.getenv("IMAGEX_MUSICBRAINZ_USER_AGENT", "").strip()
        search_fn = metadata_search_editions or search_release_editions
        if metadata_search_editions is None and not user_agent:
            raise HTTPException(503, "musicbrainz_user_agent_not_configured")
        status, candidates = search_fn(
            album_title=payload.album_title,
            album_artist=payload.album_artist,
            user_agent=user_agent,
            track_count=payload.track_count,
            observed_tracks=payload.observed_tracks,
            limit=payload.limit,
            cache_dir=data / "metadata_cache",
        )
        guard(request)
        return JSONResponse(
            {
                "verification_status": status,
                "candidates": [c.model_dump() for c in candidates],
            },
            headers=_HEADERS,
        )

    @router.get("/metadata/releases")
    def list_releases(request: Request):
        guard(request)
        editions = library().list_release_editions()
        response = JSONResponse({"releases": [ed.model_dump() for ed in editions]}, headers=_HEADERS)
        return renew_lan_cookie(request, response)

    def _resolve_catalog_cover_source_url(lib: MusicLibrary, raw_url: str | None) -> str | None:
        cleaned = (raw_url or "").strip()
        if not cleaned:
            return None
        match = _CATALOG_ART_PROXY_RE.fullmatch(cleaned)
        if match:
            provider, art_id = match.group(1), match.group(2)
            persisted = lib.get_catalog_alias(f"{provider}_art", "art", art_id)
            if persisted and "|" in persisted:
                _, resolved_url = persisted.split("|", 1)
                cleaned = resolved_url.strip()
            else:
                return None
        try:
            return validate_cover_url(cleaned, require_trusted_host=True)
        except CoverRejectedError:
            return None

    def _persist_catalog_album_cover(
        lib: MusicLibrary,
        cover_source_url: str | None,
        cover_data_url: str | None,
    ) -> MusicCoverArt | None:
        real_source_url = _resolve_catalog_cover_source_url(lib, cover_source_url)

        # Priority 1: validate cover bytes already fetched by client (e.g. cached to IndexedDB)
        if cover_data_url:
            match = _COVER_DATA_URL_RE.fullmatch(cover_data_url.strip())
            if match:
                try:
                    raw_bytes = base64.b64decode(re.sub(r"\s+", "", match.group(1)), validate=True)
                    if 0 < len(raw_bytes) <= MAX_INPUT_BYTES:
                        validated = validate_cover_bytes(raw_bytes, source_url=real_source_url)
                        source_label = "manual_url" if real_source_url else "manual_upload"
                        return _save_validated_cover(validated, source_label, real_source_url)
                except Exception:
                    pass

        # Priority 2: server-side streaming fetch from validated trusted source_url with per-hop SSRF + MAX_INPUT_BYTES cap
        if real_source_url:
            try:
                url = validate_cover_url(real_source_url, require_trusted_host=True)
                with httpx.Client(timeout=8.0, follow_redirects=False, trust_env=False) as client:
                    for _ in range(5):
                        with client.stream("GET", url) as resp:
                            if resp.next_request is not None:
                                url = validate_cover_url(str(resp.next_request.url), require_trusted_host=True)
                                continue
                            if resp.status_code != 200:
                                return None
                            content_len = resp.headers.get("content-length")
                            if content_len and content_len.isdigit() and int(content_len) > MAX_INPUT_BYTES:
                                return None
                            buf = bytearray()
                            for chunk in resp.iter_bytes():
                                buf.extend(chunk)
                                if len(buf) > MAX_INPUT_BYTES:
                                    return None
                            if not buf:
                                return None
                            final_url = validate_cover_url(str(resp.url), require_trusted_host=True)
                            validated = validate_cover_bytes(bytes(buf), source_url=final_url)
                            return _save_validated_cover(validated, "manual_url", final_url)
            except Exception:
                return None

        return None

    @router.put("/metadata/library-albums")
    def save_shared_album(payload: SharedCatalogAlbumInput, request: Request):
        guard(request)
        if not payload.release_id.startswith("catalog:") or not payload.tracks:
            raise HTTPException(422, "invalid_catalog_release", headers=_HEADERS)
        if payload.cover_art or payload.manual_override_fields or any(
            track.release_id != payload.release_id or track.recording is None
            or track.recording.recording_id != track.recording_id or track.recording.track_id is not None
            or track.recording.manual_override_fields
            for track in payload.tracks
        ):
            raise HTTPException(422, "invalid_catalog_release", headers=_HEADERS)
        lib = library()
        existing_release = lib.get_release_edition(payload.release_id)
        existing_cover_on_disk = False
        if existing_release is not None and existing_release.cover_art is not None:
            cid = existing_release.cover_art.cover_id
            if re.fullmatch(r"[a-f0-9]{64}\.(?:jpg|png)", cid):
                cpath = data / "covers" / cid
                existing_cover_on_disk = cpath.is_file() and cpath.stat().st_size > 0
        cover_model: MusicCoverArt | None = None
        if (payload.cover_source_url or payload.cover_data_url) and not existing_cover_on_disk:
            try:
                cover_model = _persist_catalog_album_cover(lib, payload.cover_source_url, payload.cover_data_url)
            except Exception:
                cover_model = None
        edition_data = payload.model_dump(exclude={"cover_source_url", "cover_data_url"})
        edition_data["cover_art"] = cover_model
        edition = MusicReleaseEdition.model_validate(edition_data)
        try:
            saved = lib.upsert_release_edition(edition, create_only=True)
        except (ValueError, sqlite3.IntegrityError):
            raise HTTPException(422, "invalid_catalog_release", headers=_HEADERS) from None
        guard(request)
        return JSONResponse(saved.model_dump(mode="json"), headers=_HEADERS)

    @router.delete("/metadata/library-albums/{release_id:path}")
    def delete_shared_album(release_id: str, request: Request):
        guard(request)
        if not release_id.startswith("catalog:"):
            raise HTTPException(422, "invalid_catalog_release", headers=_HEADERS)
        deleted = library().delete_release_edition(release_id)
        guard(request)
        return JSONResponse({"deleted": deleted, "release_id": release_id}, headers=_HEADERS)

    @router.get("/metadata/releases/{release_id:path}")
    def get_release(release_id: str, request: Request):
        guard(request)
        edition = library().get_release_edition(release_id)
        if edition is None:
            raise HTTPException(404, "release_not_found")
        return JSONResponse(edition.model_dump(), headers=_HEADERS)

    @router.patch("/metadata/release/{release_id:path}")
    def patch_release(release_id: str, payload: ReleasePatchInput, request: Request):
        guard(request)
        try:
            updated = library().patch_release_edition(release_id, payload)
        except KeyError:
            raise HTTPException(404, "release_not_found") from None
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from None
        if updated.cover_art is None and payload.apply_candidate is not None:
            cand_id = payload.apply_candidate.release_id or ""
            mbid = cand_id.removeprefix("mb-release:") if cand_id.startswith("mb-release:") else ""
            ua = os.getenv("IMAGEX_MUSICBRAINZ_USER_AGENT", "").strip()
            if mbid and ua:
                fetched = fetch_release_cover(
                    mbid,
                    user_agent=ua,
                    album_title=updated.album_title,
                    album_artist=updated.album_artist,
                    track_count=updated.total_tracks,
                    allow_itunes_fallback=True,
                )
                if fetched is not None:
                    validated_cov, src_lbl, src_url = fetched
                    cover_model = _save_validated_cover(validated_cov, src_lbl, src_url)
                    updated = library().set_release_cover(release_id, cover_model)
        guard(request)
        return JSONResponse(updated.model_dump(), headers=_HEADERS)

    @router.post("/metadata/release/{release_id:path}/auto-cover")
    def auto_resolve_release_cover(release_id: str, payload: AutoCoverInput, request: Request):
        """Resolve official edition cover via MusicBrainz + Cover Art Archive (validated by cover_guard)."""
        guard(request)
        ua = os.getenv("IMAGEX_MUSICBRAINZ_USER_AGENT", "").strip()
        if not ua:
            raise HTTPException(503, "musicbrainz_user_agent_not_configured")
        search_fn = metadata_search_editions or search_release_editions
        _, candidates = search_fn(
            album_title=payload.album_title,
            album_artist=payload.album_artist,
            user_agent=ua,
            track_count=payload.track_count,
            limit=5,
            cache_dir=data / "metadata_cache",
        )
        cover_model: MusicCoverArt | None = None
        for cand in candidates:
            cid = cand.release_id or ""
            if not cid.startswith("mb-release:"):
                continue
            mbid = cid.removeprefix("mb-release:")
            fetched = fetch_release_cover(
                mbid,
                user_agent=ua,
                album_title=payload.album_title,
                album_artist=payload.album_artist,
                track_count=payload.track_count,
                allow_itunes_fallback=payload.allow_itunes_fallback,
            )
            if fetched is not None:
                validated_cov, src_lbl, src_url = fetched
                cover_model = _save_validated_cover(validated_cov, src_lbl, src_url)
                break
        if cover_model is None:
            raise HTTPException(404, "official_cover_not_found")
        lib = library()
        if lib.get_release_edition(release_id) is None:
            from .music_metadata_models import MusicReleaseEdition
            lib.upsert_release_edition(
                MusicReleaseEdition(
                    release_id=release_id,
                    album_title=payload.album_title,
                    album_artist=payload.album_artist,
                    total_tracks=payload.track_count,
                    cover_art=cover_model,
                    verification_status="verified",
                )
            )
            updated = lib.get_release_edition(release_id)
        else:
            updated = lib.set_release_cover(release_id, cover_model)
        guard(request)
        return JSONResponse(updated.model_dump(), headers=_HEADERS)

    @router.patch("/metadata/track/{recording_id:path}")
    def patch_track_metadata(recording_id: str, payload: TrackMetadataPatchInput, request: Request):
        guard(request)
        try:
            updated = library().patch_recording(recording_id, payload)
        except KeyError:
            raise HTTPException(404, "recording_not_found") from None
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from None
        guard(request)
        return JSONResponse(updated.model_dump(), headers=_HEADERS)

    @router.patch("/metadata/recordings/{recording_id:path}/source")
    def patch_recording_source(recording_id: str, payload: RecordingSourcePatchInput, request: Request):
        library_sync_guard(request)
        try:
            updated = library().update_recording_source(
                recording_id,
                source_ref=payload.source_ref,
                duration_ms=payload.duration_ms,
                release_id=payload.release_id,
            )
        except KeyError:
            raise HTTPException(404, "recording_not_found") from None
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from None
        library_sync_guard(request)
        return JSONResponse(updated.model_dump(), headers=_HEADERS)

    @router.post("/metadata/release/{release_id:path}/cover")
    async def upload_release_cover(release_id: str, request: Request):
        guard(request)
        if library().get_release_edition(release_id) is None:
            raise HTTPException(404, "release_not_found")

        content_type = (request.headers.get("content-type") or "").lower()
        source_label = "manual_upload"
        source_url = None
        allow_manual_crop = False

        if content_type.startswith("application/json"):
            try:
                body = CoverUrlInput.model_validate(await request.json())
            except Exception:
                raise HTTPException(422, "invalid_cover_request") from None
            allow_manual_crop = body.allow_manual_crop
            try:
                safe_url = validate_cover_url(
                    body.url,
                    require_trusted_host=True,
                    allow_manual_crop=allow_manual_crop,
                )
            except CoverRejectedError as exc:
                raise HTTPException(422, exc.reason) from None
            try:
                async with httpx.AsyncClient(timeout=8, follow_redirects=True, trust_env=False) as client:
                    res = await client.get(safe_url)
                    res.raise_for_status()
                    raw_bytes = res.content
                    source_url = str(res.url)
                    validate_cover_url(source_url, require_trusted_host=True, allow_manual_crop=allow_manual_crop)
            except CoverRejectedError as exc:
                raise HTTPException(422, exc.reason) from None
            except httpx.HTTPError:
                raise HTTPException(502, "cover_download_failed") from None
            source_label = "manual_url"
        elif content_type.startswith("multipart/form-data"):
            form = await request.form()
            file_obj = form.get("file")
            if file_obj is None or not hasattr(file_obj, "read"):
                raise HTTPException(422, "cover_file_required")
            allow_manual_crop = str(form.get("allow_manual_crop", "")).lower() in {"1", "true", "yes"}
            raw_bytes = await file_obj.read(MAX_INPUT_BYTES + 1)
            if len(raw_bytes) > MAX_INPUT_BYTES:
                raise HTTPException(413, "cover_too_large")
        else:
            raise HTTPException(415, "unsupported_cover_content_type")

        try:
            validated = validate_cover_bytes(
                raw_bytes,
                source_url=source_url,
                allow_manual_crop=allow_manual_crop,
            )
        except CoverRejectedError as exc:
            raise HTTPException(422, exc.reason) from None

        covers_dir = data / "covers"
        ext = ".png" if validated.mime_type == "image/png" else ".jpg"
        cover_id = f"{validated.sha256}{ext}"
        target = covers_dir / cover_id
        _atomic_write_cover_bytes(target, validated.image_bytes)

        cover_model = MusicCoverArt(
            cover_id=cover_id,
            source=source_label,  # type: ignore[arg-type]
            mime_type=validated.mime_type,  # type: ignore[arg-type]
            width=validated.width,
            height=validated.height,
            byte_size=len(validated.image_bytes),
            sha256=validated.sha256,
            source_url=source_url,
            approved_manual_crop=validated.approved_manual_crop,
        )
        updated = library().set_release_cover(release_id, cover_model)
        guard(request)
        return JSONResponse(updated.model_dump(), headers=_HEADERS)

    @router.get("/metadata/external-cover")
    async def get_external_cover(request: Request, url: str = ""):
        guard(request)
        try:
            safe_url = validate_cover_url(url, require_trusted_host=True)
        except CoverRejectedError as exc:
            raise HTTPException(422, exc.reason, headers=_HEADERS) from None

        digest = sha256(safe_url.encode("utf-8")).hexdigest()
        ext_cache_dir = data / "covers" / "ext_cache"
        for ext, mime in _EXT_COVER_EXT_TO_MIME:
            cached_path = ext_cache_dir / f"{digest}.{ext}"
            if cached_path.is_file() and not cached_path.is_symlink():
                try:
                    cached_bytes = await run_in_threadpool(cached_path.read_bytes)
                except OSError:
                    continue
                if 0 < len(cached_bytes) <= MAX_INPUT_BYTES and sniff_image_mime(cached_bytes) == mime:
                    guard(request)
                    return Response(
                        content=cached_bytes,
                        media_type=mime,
                        headers=_EXT_COVER_CACHE_HEADERS,
                    )

        current_url = safe_url
        raw_bytes: bytes | None = None
        resp_status = 0
        resp_ct = ""
        fetch_exc: HTTPException | None = None
        try:
            async with httpx.AsyncClient(timeout=8.0, follow_redirects=False, trust_env=False) as client:
                for hop in range(6):
                    async with client.stream("GET", current_url) as resp:
                        if resp.status_code in (301, 302, 303, 307, 308) or resp.next_request is not None:
                            if hop >= 5 or resp.next_request is None:
                                fetch_exc = HTTPException(502, "cover_redirect_failed", headers=_HEADERS)
                                break
                            current_url = validate_cover_url(str(resp.next_request.url), require_trusted_host=True)
                            continue
                        resp_status = resp.status_code
                        resp_ct = resp.headers.get("content-type", "")
                        if resp_status != 200:
                            fetch_exc = HTTPException(502, "cover_download_failed", headers=_HEADERS)
                            break
                        content_len = (resp.headers.get("content-length") or "").strip()
                        if content_len.isdigit() and int(content_len) > MAX_INPUT_BYTES:
                            fetch_exc = HTTPException(502, "cover_too_large", headers=_HEADERS)
                            break
                        buf = bytearray()
                        async for chunk in resp.aiter_bytes():
                            buf.extend(chunk)
                            if len(buf) > MAX_INPUT_BYTES:
                                fetch_exc = HTTPException(502, "cover_too_large", headers=_HEADERS)
                                break
                        if fetch_exc is not None:
                            break
                        validate_cover_url(str(resp.url), require_trusted_host=True)
                        raw_bytes = bytes(buf)
                        break
        except CoverRejectedError as exc:
            fetch_exc = HTTPException(422, exc.reason, headers=_HEADERS)
        except httpx.HTTPError:
            fetch_exc = HTTPException(502, "cover_download_failed", headers=_HEADERS)

        guard(request)
        if fetch_exc is not None:
            raise fetch_exc
        if raw_bytes is None:
            raise HTTPException(502, "cover_download_failed", headers=_HEADERS)

        is_valid, mime = is_valid_image_response(resp_status, resp_ct, raw_bytes)
        ext = _EXT_COVER_MIME_TO_EXT.get(mime or "")
        if not is_valid or not mime or not ext:
            raise HTTPException(502, "invalid_cover_image", headers=_HEADERS)

        cache_path = ext_cache_dir / f"{digest}.{ext}"
        try:
            await run_in_threadpool(_atomic_write_cover_bytes, cache_path, raw_bytes)
        except OSError as exc:
            logging.getLogger("imagex.music.cover").debug("external_cover_cache_write_failed: %s", type(exc).__name__)
        return Response(
            content=raw_bytes,
            media_type=mime,
            headers=_EXT_COVER_CACHE_HEADERS,
        )

    @router.get("/metadata/covers/{cover_id}")
    def get_cover(cover_id: str, request: Request, local_only: bool = False):
        guard(request)
        if not re.fullmatch(r"[a-f0-9]{64}\.(?:jpg|png)", cover_id):
            raise HTTPException(404)
        cover_path = data / "covers" / cover_id
        if cover_path.is_symlink():
            raise HTTPException(404)
        mime = "image/png" if cover_id.endswith(".png") else "image/jpeg"
        if local_only:
            try:
                if not S_ISREG(cover_path.stat().st_mode):
                    raise HTTPException(404, headers=_HEADERS)
                with cover_path.open("rb") as handle:
                    cover_bytes = handle.read(MAX_INPUT_BYTES + 1)
            except FileNotFoundError:
                raise HTTPException(404, headers=_HEADERS) from None
            except OSError:
                raise HTTPException(503, "cover_storage_unavailable", headers=_HEADERS) from None
            if not cover_bytes or len(cover_bytes) > MAX_INPUT_BYTES:
                raise HTTPException(404, headers=_HEADERS)
            # Stored covers already passed the import guard. Decode the original
            # bytes to detect disk damage without changing the stored image.
            image_format = "PNG" if mime == "image/png" else "JPEG"
            try:
                with Image.open(BytesIO(cover_bytes), formats=[image_format]) as image:
                    image.load()
            except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
                raise HTTPException(404, headers=_HEADERS) from None
            return Response(cover_bytes, media_type=mime, headers=_HEADERS)
        if not cover_path.is_file():
            # Self-heal: attempt to re-fetch missing cover from stored source_url
            healed = False
            try:
                source_url = library().find_cover_source_url(cover_id)
                if source_url:
                    url = validate_cover_url(source_url)
                    with httpx.Client(timeout=8.0, follow_redirects=False, trust_env=False) as client:
                        # Allow normal CDN redirects, but validate each URL before issuing a request.
                        for _ in range(5):
                            resp = client.get(url)
                            if resp.next_request is None:
                                break
                            url = validate_cover_url(str(resp.next_request.url))
                        if resp.status_code == 200 and resp.content:
                            final_url = str(resp.url)
                            validate_cover_url(final_url)
                            validated = validate_cover_bytes(resp.content, source_url=final_url)
                            _atomic_write_cover_bytes(cover_path, validated.image_bytes)
                            healed = True
            except Exception:
                healed = False
            if not healed or not cover_path.is_file():
                raise HTTPException(404)
        return FileResponse(cover_path, media_type=mime, headers=_HEADERS)

    @router.post("/metadata/retag")
    def retag_track_in_place(payload: RetagInput, request: Request):
        """Re-apply confirmed metadata and validated cover art via Mutagen without re-encoding."""
        guard(request)
        lib = library()
        track = lib.find_track(payload.track_id)
        if not track or track["source"] != "local":
            raise HTTPException(404, "track_not_found")
        old_digest = track["source_id"]
        blobs_dir = data / "blobs"
        blob = blobs_dir / old_digest
        if blob.is_symlink() or not blob.is_file():
            raise HTTPException(404, "track_blob_not_found")

        tag_data, track_updates, cover_bytes, cover_mime = _collect_track_tags_and_cover(
            lib, track, payload.recording_id, payload.release_id
        )

        try:
            fmt = detect_audio_format(blob)
        except ValueError:
            raise HTTPException(422, "unsupported_audio_format_for_retag") from None

        with TemporaryDirectory(prefix=".retag-", dir=blobs_dir) as temp:
            staged = Path(temp) / f"retag.{fmt}"
            shutil.copy2(blob, staged)
            embed_tags_and_cover(staged, tag_data, cover_bytes=cover_bytes, cover_mime=cover_mime, format_hint=fmt)
            if ffprobe is not None and fmt in _DEMUXER_BY_FORMAT:
                try:
                    _probe(ffprobe, staged, _DEMUXER_BY_FORMAT[fmt])
                except InvalidAudio:
                    raise HTTPException(422, "retagged_audio_invalid") from None
                except AudioProbeUnavailable:
                    raise HTTPException(503, "audio_probe_unavailable") from None
            new_digest = sha256(staged.read_bytes()).hexdigest()
            new_blob = blobs_dir / new_digest
            if new_digest != old_digest:
                os.replace(staged, new_blob)

        try:
            updated_track, prev_digest, still_used = lib.replace_local_blob(
                payload.track_id, new_digest, **track_updates
            )
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from None

        if prev_digest != new_digest and not still_used:
            (blobs_dir / prev_digest).unlink(missing_ok=True)

        guard(request)
        return JSONResponse(
            {
                "track": track_summary(updated_track),
                "format": fmt,
                "has_cover": bool(cover_bytes),
                "reencoded": False,
            },
            headers=_HEADERS,
        )

    # ---- Phase 2 (C2-C3) & Phase 7 (P1): Catalog v1, Podcasts RSS & Local Folders Sub-Routers ----
    active_registry = catalog_registry
    if active_registry is None:
        active_registry = MusicCatalogRegistry()
        active_registry.register(
            YoutubeMusicCatalogProvider(
                library,
                playlist_preview_fn=youtube_preview_public,
            )
        )
        active_registry.register(PodcastRssCatalogProvider(library))
    catalog_engine = MusicCatalogEngine(active_registry, safe_mode_check=safe_mode_enabled)
    _catalog_engine_ref.append(catalog_engine)
    router_deps = MusicRouterDeps(
        data=data,
        ffprobe=ffprobe,
        safe_mode_enabled=safe_mode_enabled,
        guard=guard,
        is_loopback_request=is_local_request,
        owner_scope_for_request=_owner_scope_for_request,
        library=library,
        engine=catalog_engine,
        save_youtube_offline_by_id=_save_youtube_offline_by_id,
        export_local_track_by_id=_export_local_track_by_id,
        prepare_youtube_device_audio=lambda sid, quality, codecs, req: _save_youtube_offline_by_id(sid, quality, codecs, req, device_only=True),
    )
    router.include_router(create_music_catalog_router(router_deps))
    router.include_router(create_music_local_folders_router(router_deps))
    import_service = MusicImportService(library)
    router.include_router(create_music_import_router(router_deps, import_service))
    devices_registry = MusicDeviceRegistry()
    router.include_router(create_music_devices_router(router_deps, devices_registry))
    router.include_router(create_music_library_sync_router(router_deps, devices_registry, sync_guard=library_sync_guard))
    collab_service = MusicCollabService(library)
    jam_registry = MusicJamRegistry()
    router.include_router(create_music_collab_router(router_deps, collab_service, jam_registry))

    # ---- Phase 8 (N1): Music Notifications Facade (active on both server.py & music_lan_app.py) ----
    _notif_service_holder: dict[str, NotificationsService] = {}

    def _music_notif_service() -> NotificationsService:
        svc = _notif_service_holder.get("svc")
        if svc is None:
            # Use isolated data dir when running against a temp test directory, else global singleton
            svc = NotificationsService(data_dir=data) if data.name != "music" else get_notifications_service()
            _notif_service_holder["svc"] = svc
        return svc

    @router.get("/notifications/feed")
    def get_music_notifications_feed(request: Request):
        guard(request)
        owner_scope = _owner_scope_for_request(request)
        items = _music_notif_service().get_feed(safe_mode_enabled=safe_mode_enabled(), category="music")
        filtered = [
            it for it in items
            if not it.get("ownerScope") or it.get("ownerScope") == owner_scope
        ]
        guard(request)
        return JSONResponse({"items": filtered}, headers=_HEADERS)

    @router.post("/notifications/mark-read")
    def mark_music_notifications_read(request: Request):
        guard(request)
        updated = _music_notif_service().mark_all_read(
            safe_mode_enabled=safe_mode_enabled(), category="music"
        )
        guard(request)
        return JSONResponse({"updated": updated}, headers=_HEADERS)

    @router.get("/notifications/preferences")
    def get_music_notifications_preferences(request: Request):
        guard(request)
        cfg = _music_notif_service().get_config(safe_mode_enabled=safe_mode_enabled())
        return JSONResponse(
            {
                "musicReleasesEnabled": bool(cfg.get("musicReleasesEnabled", False)),
                "musicPodcastsEnabled": bool(cfg.get("musicPodcastsEnabled", False)),
                "musicImportsEnabled": bool(cfg.get("musicImportsEnabled", True)),
                "musicQuietUntil": cfg.get("musicQuietUntil"),
            },
            headers=_HEADERS,
        )

    @router.post("/notifications/preferences")
    def update_music_notifications_preferences(payload: MusicNotificationsPrefsInput, request: Request):
        guard(request)
        updates = payload.model_dump(exclude_unset=True)
        cfg = _music_notif_service().update_config(updates, safe_mode_enabled=safe_mode_enabled())
        return JSONResponse(
            {
                "musicReleasesEnabled": bool(cfg.get("musicReleasesEnabled", False)),
                "musicPodcastsEnabled": bool(cfg.get("musicPodcastsEnabled", False)),
                "musicImportsEnabled": bool(cfg.get("musicImportsEnabled", True)),
                "musicQuietUntil": cfg.get("musicQuietUntil"),
            },
            headers=_HEADERS,
        )

    @router.post("/notifications/artists/watch")
    def sync_music_artist_watch(payload: MusicArtistWatchInput, request: Request):
        guard(request)
        svc = _music_notif_service()
        record = save_explicit_artist_watch(
            data,
            artist_key=payload.artistKey,
            name=payload.name,
            provider_id=payload.providerId,
            provider_artist_id=payload.providerArtistId,
            enabled=payload.enabled,
        )

        # Mirror into Notification Engine v2 SQLite store when available
        store = getattr(svc, "store", None)
        if store is not None:
            prov = record.get("providerId") or "youtube_music"
            aid = record.get("providerArtistId") or record["artistKey"]
            tkey = f"music_artist:{prov}:{aid}"
            try:
                if payload.enabled and callable(getattr(store, "upsert_target", None)):
                    store.upsert_target(
                        target_key=tkey,
                        kind="music_artist",
                        url_or_id=f"{prov}:{aid}",
                        display_name=record.get("name") or record["artistKey"],
                        source=prov,
                    )
                elif not payload.enabled:
                    for remover_name in ("delete_target", "remove_target"):
                        remover = getattr(store, remover_name, None)
                        if callable(remover):
                            remover(tkey)
                            break
            except Exception:
                pass

        if payload.enabled:
            cfg = svc.update_config(
                {"musicReleasesEnabled": True},
                safe_mode_enabled=safe_mode_enabled(),
            )
        else:
            cfg = svc.get_config(safe_mode_enabled=safe_mode_enabled())

        wakeup = getattr(svc, "trigger_scheduler_wakeup", None)
        if callable(wakeup):
            try:
                wakeup("music_artist_watch")
            except Exception:
                pass

        guard(request)
        return JSONResponse(
            {
                "artistKey": record["artistKey"],
                "name": record["name"],
                "providerId": record["providerId"],
                "providerArtistId": record["providerArtistId"],
                "enabled": bool(record["enabled"]),
                "musicReleasesEnabled": bool(cfg.get("musicReleasesEnabled", False)),
            },
            headers=_HEADERS,
        )

    # ---- Etapa 3 (Trilha B): Optional Local YouTube Session (Strict Loopback Only) ----
    _SESSION_NO_STORE_HEADERS = {**_HEADERS, "Cache-Control": "no-store"}

    @router.get("/youtube/session/status")
    async def youtube_session_status(request: Request):
        _assert_youtube_session_access(request)
        payload = get_youtube_session_status(
            is_loopback=True,
            desktop_host=desktop_host,
            safe_mode_blocked=bool(safe_mode_enabled()),
        )
        return JSONResponse(payload, headers=_SESSION_NO_STORE_HEADERS)

    @router.post("/youtube/session/connect")
    async def youtube_session_connect(request: Request):
        _assert_youtube_session_access(request)
        await _validate_empty_session_action_body(request)
        if safe_mode_enabled():
            raise HTTPException(403, "safe_mode_blocked", headers=_SESSION_NO_STORE_HEADERS)
        try:
            payload = await start_youtube_session_connect(safe_mode_check=lambda: bool(safe_mode_enabled()))
        except PermissionError:
            raise HTTPException(403, "safe_mode_blocked", headers=_SESSION_NO_STORE_HEADERS) from None
        except RuntimeError as exc:
            code = str(exc)
            if code == "connect_already_in_progress":
                raise HTTPException(409, code, headers=_SESSION_NO_STORE_HEADERS) from None
            if code == "youtube_session_browser_unavailable":
                raise HTTPException(503, code, headers=_SESSION_NO_STORE_HEADERS) from None
            raise HTTPException(500, code or "connect_failed", headers=_SESSION_NO_STORE_HEADERS) from None
        return JSONResponse(payload, status_code=202, headers=_SESSION_NO_STORE_HEADERS)

    @router.post("/youtube/session/cancel")
    async def youtube_session_cancel(request: Request):
        _assert_youtube_session_access(request)
        await _validate_empty_session_action_body(request)
        payload = await cancel_youtube_session_connect()
        return JSONResponse(payload, headers=_SESSION_NO_STORE_HEADERS)

    @router.post("/youtube/session/disconnect")
    async def youtube_session_disconnect(request: Request):
        _assert_youtube_session_access(request)
        await _validate_empty_session_action_body(request)
        payload = await disconnect_youtube_session()
        stream_cache.clear()
        video_stream_cache.clear()
        neg_stream_cache.clear()
        return JSONResponse(payload, headers=_SESSION_NO_STORE_HEADERS)

    return router
