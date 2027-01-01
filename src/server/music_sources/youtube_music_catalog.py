"""Anonymous YouTube Music + Local SQLite catalog adapter (Phase 2 / C2).

Uses the existing yt-dlp installation, public playlist preview, httpx, Pillow,
and MusicLibrary SQLite DB — zero API keys, zero external credentials, zero
new dependencies.
"""
from __future__ import annotations

import asyncio
from collections import OrderedDict
import hashlib
import inspect
import io
import unicodedata
import ipaddress
import os
from pathlib import Path
import re
import socket
from typing import Any, Callable
from urllib.parse import urljoin, urlsplit

import httpx
from PIL import Image
from starlette.concurrency import run_in_threadpool

from ..music_catalog_engine import (
    CatalogNotFoundError,
    CatalogProviderUnavailableError,
    CatalogUpstreamInvalidError,
    CollectionCandidateItem,
    Ctx,
    PageSpec,
    TrackEvidence,
    classify_collection,
    classify_track_evidence,
    derive_playlist_entry_id,
)
from ..music_catalog_models import (
    Album,
    AlbumDetail,
    AlbumRef,
    AlbumRow,
    Art,
    Artist,
    ArtistDetail,
    ArtistRef,
    ArtistSection,
    Credit,
    Descriptor,
    Entry,
    Feed,
    Filter,
    Issue,
    Item,
    MediaAccess,
    Mood,
    MoodRef,
    Page,
    Playlist,
    PlaylistDetail,
    PlaylistRef,
    Radio,
    Result,
    Search,
    Shelf,
    Song,
    SongRef,
    utc_rfc3339_now,
)
from ..music_library import MusicLibrary
from .youtube import PlaylistLinkError, YouTubePreviewError, public_playlist_preview
from .ytmusic_innertube import (
    InnertubePlaylistSession,
    advance_innertube_playlist_session,
    fetch_innertube_album,
    fetch_innertube_artist,
    fetch_innertube_charts,
    fetch_innertube_explore,
    fetch_innertube_home,
    fetch_innertube_mood_playlists,
    fetch_innertube_new_releases,
    fetch_innertube_playlist,
    fetch_innertube_radio,
    fetch_innertube_search,
    fetch_innertube_song,
    open_innertube_playlist_session,
)

PROVIDER_ID = "youtube_music"
PROVIDER_LABEL = "YouTube Music"

CANONICAL_MOODS: tuple[tuple[str, str, str], ...] = (
    ("focus", "Foco", "Focus"),
    ("workout", "Treino", "Workout"),
    ("relax", "Relaxar", "Relax"),
    ("commute", "Trânsito", "Commute"),
    ("energy", "Energia", "Energy"),
    ("party", "Festa", "Party"),
    ("sleep", "Dormir", "Sleep"),
    ("romance", "Romance", "Romance"),
    ("pop", "Pop", "Pop"),
    ("rock", "Rock", "Rock"),
    ("hip_hop", "Hip-Hop", "Hip-Hop"),
    ("mpb_brazil", "MPB & Brasil", "MPB & Brazil"),
)
CANONICAL_MOOD_SLUGS = frozenset(slug for slug, _, _ in CANONICAL_MOODS)

EXTENDED_GENRE_MOODS: tuple[tuple[str, str, str], ...] = (
    ("sertanejo", "Sertanejo", "Sertanejo"),
    ("funk_brasil", "Funk Brasil", "Brazilian Funk"),
    ("electronic", "Eletrônica", "Electronic"),
    ("indie", "Indie", "Indie"),
    ("rnb_soul", "R&B & Soul", "R&B & Soul"),
    ("jazz", "Jazz", "Jazz"),
    ("classical", "Clássica", "Classical"),
    ("lofi", "Lo-Fi", "Lo-Fi"),
    ("metal", "Metal", "Metal"),
    ("kpop", "K-Pop", "K-Pop"),
    ("latin", "Latina", "Latin"),
    ("acoustic", "Acústico", "Acoustic"),
)
ALL_MOOD_SLUGS = CANONICAL_MOOD_SLUGS | frozenset(slug for slug, _, _ in EXTENDED_GENRE_MOODS)

MAX_EDITORIAL_ART_BYTES = 2 * 1024 * 1024  # 2 MiB (§5)
MAX_EDITORIAL_ART_PIXELS = 8_000_000  # 8 MP (§5)
_MAX_ART_REGISTRY = 2048
_MAX_ART_BYTES_CACHE_ITEMS = 256
_MAX_ART_BYTES_CACHE_TOTAL = 24 * 1024 * 1024  # 24 MiB RAM LRU for instant cover hits
_ART_DNS_CACHE_TTL_S = 300.0
_MAX_SHELF_REGISTRY = 128
_MAX_ARTIST_NAME_CACHE = 512
_MAX_REDIRECT_HOPS = 5

_ALLOWED_ART_HOSTS = frozenset({
    "lh3.googleusercontent.com",
    "yt3.ggpht.com",
    "yt3.googleusercontent.com",
    "music.youtube.com",
    "i.ytimg.com",
})
_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
_HEX32_RE = re.compile(r"^[a-f0-9]{32}$")
_SAFE_SLUG_RE = re.compile(r"[^A-Za-z0-9_-]+")


def _artist_slug(name: str) -> str:
    norm = _SAFE_SLUG_RE.sub("_", (name or "").strip().lower()).strip("_")
    digest = hashlib.sha256((name or "").strip().lower().encode("utf-8")).hexdigest()[:10]
    prefix = norm[:32] if norm else "artist"
    return f"art_{prefix}_{digest}"


def _is_forbidden_ip(ip_str: str) -> bool:
    try:
        ip = ipaddress.ip_address(ip_str.strip("[]"))
    except ValueError:
        return True
    return (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    )


def validate_editorial_art_url(
    url: str,
    *,
    dns_valid_until: dict[str, float] | None = None,
) -> str:
    """Validate HTTPS scheme, allowlisted host, and non-private DNS resolution."""
    parts = urlsplit((url or "").strip())
    if (
        parts.scheme != "https"
        or not parts.hostname
        or parts.username is not None
        or parts.password is not None
        or parts.port not in (None, 443)
    ):
        raise ValueError("invalid_art_url")
    host = parts.hostname.lower()
    if host not in _ALLOWED_ART_HOSTS:
        raise ValueError("art_host_not_allowed")
    # Check direct IP literal or resolve DNS
    try:
        ipaddress.ip_address(host.strip("[]"))
        raise ValueError("art_ip_literal_forbidden")
    except ValueError as exc:
        if str(exc) == "art_ip_literal_forbidden":
            raise
    import time as _time
    now = _time.monotonic()
    if dns_valid_until is not None and dns_valid_until.get(host, 0.0) > now:
        return parts.geturl()
    try:
        infos = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    except OSError as exc:
        raise ValueError("art_dns_failed") from exc
    if not infos:
        raise ValueError("art_dns_empty")
    for info in infos:
        sockaddr = info[4]
        if sockaddr and _is_forbidden_ip(str(sockaddr[0])):
            raise ValueError("art_ssrf_blocked")
    if dns_valid_until is not None:
        dns_valid_until[host] = now + _ART_DNS_CACHE_TTL_S
    return parts.geturl()


def reencode_editorial_art(raw: bytes) -> tuple[bytes, str]:
    """Decode and re-encode portrait/banner bytes safely within 2 MiB / 8 MP limits."""
    if not raw or len(raw) > MAX_EDITORIAL_ART_BYTES:
        raise ValueError("art_too_large")
    Image.MAX_IMAGE_PIXELS = MAX_EDITORIAL_ART_PIXELS
    try:
        with Image.open(io.BytesIO(raw)) as img:
            fmt = (img.format or "").upper()
            if fmt not in ("JPEG", "PNG", "WEBP"):
                raise ValueError("art_unsupported_format")
            w, h = img.size
            if w <= 0 or h <= 0 or (w * h) > MAX_EDITORIAL_ART_PIXELS:
                raise ValueError("art_dimensions_exceeded")
            out = io.BytesIO()
            if fmt == "PNG":
                img.convert("RGBA").save(out, format="PNG", optimize=True)
                mime = "image/png"
            elif fmt == "WEBP":
                img.convert("RGBA").save(out, format="WEBP", quality=88)
                mime = "image/webp"
            else:
                img.convert("RGB").save(out, format="JPEG", quality=88, optimize=True)
                mime = "image/jpeg"
            result = out.getvalue()
            if len(result) > MAX_EDITORIAL_ART_BYTES:
                raise ValueError("art_reencoded_too_large")
            return result, mime
    except ValueError:
        raise
    except Exception as exc:
        raise ValueError("art_decode_failed") from exc


def _default_ytdlp_search(query: str, limit: int) -> list[dict[str, Any]]:
    """Bounded anonymous yt-dlp search returning raw candidate dicts."""
    import yt_dlp

    cap = max(1, min(limit, 25))
    opts = {
        "quiet": True,
        "no_warnings": True,
        "extract_flat": "in_playlist",
        "socket_timeout": 6,
        "extractor_retries": 0,
        "cachedir": False,
        "ignoreerrors": True,
    }
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(f"ytsearch{cap}:{query} official audio", download=False)
    entries = info.get("entries") if isinstance(info, dict) else None
    return [e for e in entries if isinstance(e, dict)] if isinstance(entries, list) else []


def _is_trending_shelf(shelf: Shelf) -> bool:
    sid = (shelf.id or "").strip().lower()
    if sid == "charts" or sid.startswith("ytm_em_alta_") or sid.startswith("ytm_trending_"):
        return True
    norm_title = unicodedata.normalize("NFKD", shelf.title or "")
    norm_title = "".join(ch for ch in norm_title if not unicodedata.combining(ch))
    norm_title = " ".join(norm_title.lower().split())
    return norm_title in ("em alta", "trending", "trending songs", "musicas em alta")


def _parse_offset_cursor(cursor: str | None) -> int:
    if not cursor:
        return 0
    raw = cursor.strip()
    if raw.startswith("offset:"):
        try:
            val = int(raw.split(":", 1)[1])
            return max(0, val)
        except ValueError:
            return 0
    return 0


class YoutubeMusicCatalogProvider:
    """First real catalog provider combining local SQLite library + anonymous YouTube Music."""

    def __init__(
        self,
        library_factory: Callable[[], MusicLibrary],
        *,
        playlist_preview_fn: Callable[[str], dict[str, Any]] | None = None,
        search_extractor: Callable[[str, int], list[dict[str, Any]]] | None = None,
        remote_editorial_fetcher: Callable[[str, Ctx], list[Shelf] | None] | None = None,
        art_http_client_factory: Callable[[], httpx.AsyncClient] | None = None,
        enable_live_remote: bool | None = None,
    ) -> None:
        self._library_factory = library_factory
        self._custom_playlist_preview = (
            playlist_preview_fn is not None and playlist_preview_fn is not public_playlist_preview
        )
        self._playlist_preview_fn = playlist_preview_fn or public_playlist_preview
        self._custom_search_extractor = search_extractor is not None
        self._search_extractor = search_extractor or _default_ytdlp_search
        self._remote_editorial_fetcher = remote_editorial_fetcher
        self._art_http_client_factory = art_http_client_factory
        self._enable_live_remote = enable_live_remote
        self._art_registry: OrderedDict[str, tuple[str, str]] = OrderedDict()  # art_id -> (url, role)
        self._art_bytes_cache: OrderedDict[tuple[int, str], tuple[bytes, str]] = OrderedDict()
        self._art_bytes_total: int = 0
        self._last_art_safety_gen: int = 0
        self._art_inflight: dict[tuple[int, str], asyncio.Task[tuple[bytes, str]]] = {}
        self._art_dns_valid_until: dict[str, float] = {}
        self._shared_art_client: httpx.AsyncClient | None = None
        self._shared_art_client_loop: asyncio.AbstractEventLoop | None = None
        self._remote_shelves: OrderedDict[str, Shelf] = OrderedDict()
        self._artist_name_by_id: OrderedDict[str, str] = OrderedDict()
        from .collection_sessions import CollectionSessions
        self.collection_sessions = CollectionSessions(self._register_art_obj, self._remember_artist)

        self.descriptor = Descriptor(
            provider=PROVIDER_ID,
            label=PROVIDER_LABEL,
            operations=[
                "home",
                "explore",
                "mood",
                "collection",
                "search",
                "artist",
                "album",
                "song",
                "playlist",
                "radio",
            ],
            filters=["all", "songs", "albums", "artists", "playlists"],
        )

    def _live_remote_enabled(self) -> bool:
        if self._enable_live_remote is not None:
            return self._enable_live_remote
        return os.getenv("IMAGEX_MUSIC_DISABLE_LIVE_CATALOG") != "1"

    def _remember_shelves(self, shelves: list[Shelf]) -> None:
        for shelf in shelves:
            self._remote_shelves[shelf.id] = shelf
            self._remote_shelves.move_to_end(shelf.id)
        while len(self._remote_shelves) > _MAX_SHELF_REGISTRY:
            self._remote_shelves.popitem(last=False)

    def _remember_artist(self, artist_id: str, name: str) -> None:
        if not artist_id or not name:
            return
        self._artist_name_by_id[artist_id] = name.strip()
        self._artist_name_by_id.move_to_end(artist_id)
        while len(self._artist_name_by_id) > _MAX_ARTIST_NAME_CACHE:
            self._artist_name_by_id.popitem(last=False)

    # ── Editorial Art Registry & Safe Proxy ──────────────────────────────────

    def register_editorial_art(self, url: str, role: str = "portrait") -> str | None:
        if role not in ("cover", "portrait", "banner"):
            return None
        try:
            parts = urlsplit((url or "").strip())
            if parts.scheme != "https" or (parts.hostname or "").lower() not in _ALLOWED_ART_HOSTS:
                return None
        except Exception:
            return None
        art_id = f"ea_{hashlib.sha256(f'{role}|{url}'.encode('utf-8')).hexdigest()[:20]}"
        is_new = art_id not in self._art_registry
        self._art_registry[art_id] = (url, role)
        self._art_registry.move_to_end(art_id)
        while len(self._art_registry) > _MAX_ART_REGISTRY:
            self._art_registry.popitem(last=False)
        if is_new:
            try:
                self._library_factory().set_catalog_alias("youtube_music_art", "art", art_id, f"{role}|{url}")
            except Exception:
                pass
        return art_id

    def _register_art_obj(self, url: str, role: str, width: int, height: int) -> Art | None:
        art_id = self.register_editorial_art(url, role=role)
        if not art_id:
            return None
        return Art(
            path=f"/api/music/catalog/v1/{PROVIDER_ID}/art/{art_id}",
            role=role,  # type: ignore[arg-type]
            width=max(1, width),
            height=max(1, height),
        )

    def clear_art_bytes_cache(self) -> None:
        self._art_bytes_cache.clear()
        self._art_bytes_total = 0

    def _store_art_bytes_cache(self, key: tuple[int, str], data: bytes, mime: str) -> None:
        if len(data) > _MAX_ART_BYTES_CACHE_TOTAL:
            return
        old = self._art_bytes_cache.pop(key, None)
        if old is not None:
            self._art_bytes_total -= len(old[0])
        self._art_bytes_cache[key] = (data, mime)
        self._art_bytes_total += len(data)
        while (
            len(self._art_bytes_cache) > _MAX_ART_BYTES_CACHE_ITEMS
            or self._art_bytes_total > _MAX_ART_BYTES_CACHE_TOTAL
        ):
            _, (evicted_bytes, _) = self._art_bytes_cache.popitem(last=False)
            self._art_bytes_total = max(0, self._art_bytes_total - len(evicted_bytes))

    def _get_shared_art_client(self) -> httpx.AsyncClient:
        loop = asyncio.get_running_loop()
        if (
            self._shared_art_client is None
            or self._shared_art_client.is_closed
            or self._shared_art_client_loop is not loop
        ):
            self._shared_art_client = httpx.AsyncClient(
                timeout=httpx.Timeout(connect=3.0, read=6.0, write=3.0, pool=3.0),
                follow_redirects=False,
                trust_env=False,
                limits=httpx.Limits(max_connections=20, max_keepalive_connections=12, keepalive_expiry=60.0),
            )
            self._shared_art_client_loop = loop
        return self._shared_art_client

    async def _download_editorial_art_uncached(self, art_id: str) -> tuple[bytes, str]:
        entry = self._art_registry.get(art_id)
        if entry is None:
            try:
                persisted = await run_in_threadpool(
                    self._library_factory().get_catalog_alias, "youtube_music_art", "art", art_id
                )
                if persisted and "|" in persisted:
                    p_role, p_url = persisted.split("|", 1)
                    if p_role in ("cover", "portrait", "banner") and p_url.startswith("https://"):
                        entry = (p_url, p_role)
                        self._art_registry[art_id] = entry
                        self._art_registry.move_to_end(art_id)
            except Exception:
                entry = None
        if entry is None:
            raise CatalogNotFoundError("catalog_not_found")
        current_url, _ = entry

        async def _run_with_client(client: httpx.AsyncClient) -> tuple[bytes, str]:
            nonlocal current_url
            for _ in range(_MAX_REDIRECT_HOPS + 1):
                try:
                    safe_url = await run_in_threadpool(
                        lambda u=current_url: validate_editorial_art_url(u, dns_valid_until=self._art_dns_valid_until)
                    )
                except ValueError as exc:
                    if "art_dns_failed" in str(exc):
                        raise CatalogProviderUnavailableError("catalog_provider_unavailable") from exc
                    raise CatalogUpstreamInvalidError("catalog_upstream_invalid") from exc
                try:
                    async with client.stream("GET", safe_url, headers={"Accept": "image/*"}) as resp:
                        if resp.status_code in (301, 302, 303, 307, 308):
                            loc = resp.headers.get("location")
                            if not loc:
                                raise CatalogUpstreamInvalidError("catalog_upstream_invalid")
                            current_url = urljoin(safe_url, loc)
                            continue
                        if resp.status_code != 200:
                            raise CatalogUpstreamInvalidError("catalog_upstream_invalid")
                        buf = bytearray()
                        async for chunk in resp.aiter_bytes():
                            if len(buf) + len(chunk) > MAX_EDITORIAL_ART_BYTES:
                                raise CatalogUpstreamInvalidError("catalog_upstream_invalid")
                            buf.extend(chunk)
                        try:
                            return await run_in_threadpool(reencode_editorial_art, bytes(buf))
                        except ValueError as exc:
                            raise CatalogUpstreamInvalidError("catalog_upstream_invalid") from exc
                except CatalogUpstreamInvalidError:
                    raise
                except httpx.HTTPError as exc:
                    raise CatalogProviderUnavailableError("catalog_provider_unavailable") from exc
            raise CatalogUpstreamInvalidError("catalog_upstream_invalid")

        if self._art_http_client_factory is not None:
            async with self._art_http_client_factory() as client:
                return await _run_with_client(client)
        return await _run_with_client(self._get_shared_art_client())

    async def fetch_editorial_art(self, art_id: str, *, safety_generation: int = 0) -> tuple[bytes, str]:
        if safety_generation != self._last_art_safety_gen:
            self.clear_art_bytes_cache()
            self._last_art_safety_gen = safety_generation

        cache_key = (safety_generation, art_id)
        cached = self._art_bytes_cache.get(cache_key)
        if cached is not None:
            self._art_bytes_cache.move_to_end(cache_key)
            return cached

        inflight = self._art_inflight.get(cache_key)
        if inflight is None:
            async def _fetch_and_cache() -> tuple[bytes, str]:
                img_bytes, mime = await self._download_editorial_art_uncached(art_id)
                if safety_generation == self._last_art_safety_gen:
                    self._store_art_bytes_cache(cache_key, img_bytes, mime)
                return img_bytes, mime

            inflight = asyncio.create_task(_fetch_and_cache())
            self._art_inflight[cache_key] = inflight

        try:
            return await asyncio.shield(inflight)
        finally:
            if inflight.done() and self._art_inflight.get(cache_key) is inflight:
                self._art_inflight.pop(cache_key, None)

    # ── Local SQLite Helpers ─────────────────────────────────────────────────

    def _cover_to_art(self, cover_art: Any | None) -> Art | None:
        if cover_art is None:
            return None
        cover_id = getattr(cover_art, "cover_id", None)
        source_url = str(getattr(cover_art, "source_url", None) or "").strip()
        width = max(1, int(getattr(cover_art, "width", 500) or 500))
        height = max(1, int(getattr(cover_art, "height", 500) or 500))
        if cover_id:
            # Verify the local cover file actually exists on disk when library path is available
            cover_exists = True
            try:
                lib = self._library_factory() if callable(getattr(self, "_library_factory", None)) else None
                db_path = getattr(lib, "database", None) or getattr(lib, "db_path", None) or getattr(lib, "_db_path", None) or getattr(lib, "path", None)
                if db_path is not None:
                    cover_file = Path(db_path).parent / "covers" / str(cover_id)
                    cover_exists = cover_file.is_file() and not cover_file.is_symlink()
            except Exception:
                cover_exists = True
            if cover_exists:
                return Art(
                    path=f"/api/music/metadata/covers/{cover_id}",
                    role="cover",
                    width=width,
                    height=height,
                )
        if source_url.startswith(("http://", "https://")):
            return self._register_art_obj(source_url, width=width, height=height, role="cover")
        return None

    def _local_track_to_song(self, track: dict[str, Any], *, cover_art: Art | None = None) -> Song:
        artist_name = (track.get("artist") or track.get("album_artist") or "Unknown Artist").strip()
        return Song(
            ref=SongRef(provider=PROVIDER_ID, id=str(track["id"])),
            title=str(track["title"]),
            art=cover_art,
            artists=[Credit(name=artist_name, artist=ArtistRef(provider=PROVIDER_ID, id=_artist_slug(artist_name)))],
            featuring=[],
            version_tag=None,
            album=None,
            duration_ms=track.get("duration_ms"),
            explicit=None,
            available=True,
            can_stream=True,
            can_save_offline=True,
            can_export=(track.get("source") == "local"),
        )

    def _release_to_album(self, rel: Any) -> Album:
        artist_name = (rel.album_artist or "Unknown Artist").strip()
        return Album(
            ref=AlbumRef(provider=PROVIDER_ID, id=rel.release_id),
            title=rel.album_title,
            art=self._cover_to_art(rel.cover_art),
            artists=[Credit(name=artist_name, artist=ArtistRef(provider=PROVIDER_ID, id=_artist_slug(artist_name)))],
            release_type="album",
            edition_label=rel.edition_label,
            year=rel.release_year,
            track_count=rel.total_tracks or (len(rel.tracks) if rel.tracks else None),
            explicit=None,
        )

    def _build_local_cover_maps(self, releases: list[Any]) -> tuple[dict[str, Art], dict[str, Art]]:
        by_track_id: dict[str, Art] = {}
        by_album_title: dict[str, Art] = {}
        for rel in releases:
            art = self._cover_to_art(rel.cover_art)
            if art is None:
                continue
            alb_key = (rel.album_title or "").strip().casefold()
            if alb_key and alb_key not in by_album_title:
                by_album_title[alb_key] = art
            for rt in rel.tracks or []:
                rec = getattr(rt, "recording", None)
                if rec and getattr(rec, "track_id", None):
                    by_track_id[str(rec.track_id)] = art
        return by_track_id, by_album_title

    def _local_library_shelves(self, ctx: Ctx) -> list[Shelf]:
        lib = self._library_factory()
        cat = lib.catalogue()
        shelves: list[Shelf] = []

        # Verified releases
        releases = lib.list_release_editions()
        by_track_id, by_album_title = self._build_local_cover_maps(releases)
        if releases:
            album_items: list[Item] = [self._release_to_album(rel) for rel in releases[:20]]
            shelves.append(
                Shelf(
                    id="local_releases",
                    title="Álbuns na sua biblioteca" if ctx.locale == "pt-BR" else "Albums in your library",
                    eyebrow="BIBLIOTECA" if ctx.locale == "pt-BR" else "LIBRARY",
                    items=album_items,
                    has_more=len(releases) > 20,
                )
            )

        tracks = cat.get("tracks") or []
        if tracks:
            song_items: list[Item] = []
            for t in tracks[:20]:
                tid = str(t.get("id") or "")
                alb_key = str(t.get("album") or "").strip().casefold()
                cover = by_track_id.get(tid) or (by_album_title.get(alb_key) if alb_key else None)
                song_items.append(self._local_track_to_song(t, cover_art=cover))
            shelves.append(
                Shelf(
                    id="local_tracks",
                    title="Na sua biblioteca" if ctx.locale == "pt-BR" else "In your library",
                    eyebrow="LOCAL",
                    items=song_items,
                    has_more=len(tracks) > 20,
                )
            )

        playlists = cat.get("playlists") or []
        if playlists:
            pl_items: list[Item] = [
                Playlist(
                    ref=PlaylistRef(provider=PROVIDER_ID, id=str(p["id"])),
                    title=str(p["name"]),
                    art=None,
                    owner_name="IMAGEX",
                    track_count=None,
                )
                for p in playlists[:20]
            ]
            shelves.append(
                Shelf(
                    id="local_playlists",
                    title="Suas playlists" if ctx.locale == "pt-BR" else "Your playlists",
                    eyebrow=None,
                    items=pl_items,
                    has_more=len(playlists) > 20,
                )
            )
        return shelves

    def _canonical_moods_shelf(self, ctx: Ctx) -> Shelf:
        mood_items: list[Item] = [
            Mood(
                ref=MoodRef(provider=PROVIDER_ID, id=slug),
                title=pt_label if ctx.locale == "pt-BR" else en_label,
                art=None,
            )
            for slug, pt_label, en_label in CANONICAL_MOODS
        ]
        return Shelf(
            id="canonical_moods",
            title="Momentos e gêneros" if ctx.locale == "pt-BR" else "Moods & genres",
            eyebrow="EXPLORAR" if ctx.locale == "pt-BR" else "EXPLORE",
            items=mood_items,
            has_more=False,
        )

    # ── Provider Operations ──────────────────────────────────────────────────

    async def home(self, ctx: Ctx, page: PageSpec) -> Result[Feed]:
        local_shelves = await run_in_threadpool(self._local_library_shelves, ctx)
        issues: list[Issue] = []
        partial = False
        remote_shelves: list[Shelf] = []

        if self._remote_editorial_fetcher is not None:
            try:
                fetched = await run_in_threadpool(self._remote_editorial_fetcher, "home", ctx)
                if fetched:
                    remote_shelves = list(fetched)
                else:
                    partial = True
                    issues.append(Issue(section="editorial_remote", code="catalog_provider_unavailable", retryable=True))
            except Exception:
                partial = True
                issues.append(Issue(section="editorial_remote", code="catalog_provider_unavailable", retryable=True))
        elif self._live_remote_enabled():
            home_res, charts_res = await asyncio.gather(
                fetch_innertube_home(ctx, self._register_art_obj, self._remember_artist),
                fetch_innertube_charts(ctx, 20, self._register_art_obj, self._remember_artist),
                return_exceptions=True,
            )
            if isinstance(home_res, Exception) or not home_res:
                partial = True
                issues.append(Issue(section="editorial_remote", code="catalog_provider_unavailable", retryable=True))
            else:
                remote_shelves = list(home_res)

            chart_items: list[Item] = []
            chart_meta = None
            if not isinstance(charts_res, Exception) and isinstance(charts_res, tuple) and len(charts_res) == 2:
                chart_items, chart_meta = charts_res

            if chart_items and chart_meta is not None:
                trending_title = "Em alta" if ctx.locale == "pt-BR" else "Trending"
                charts_shelf = Shelf(
                    id="charts",
                    title=trending_title,
                    eyebrow=chart_meta.market_label,
                    items=list(chart_items[:20]),
                    has_more=True,
                )
                aligned: list[Shelf] = []
                replaced = False
                for sh in remote_shelves:
                    if _is_trending_shelf(sh):
                        if not replaced:
                            aligned.append(charts_shelf)
                            replaced = True
                    else:
                        aligned.append(sh)
                if not replaced:
                    aligned.append(charts_shelf)
                remote_shelves = aligned
            else:
                # Never synthesize fake chart items or expose unranked generic trending as regional charts
                remote_shelves = [sh for sh in remote_shelves if not _is_trending_shelf(sh)]
                partial = True
                issues.append(Issue(section="charts", code="catalog_provider_unavailable", retryable=True))

            if remote_shelves:
                self._remember_shelves(remote_shelves)
        else:
            # Anonymous editorial fallback (§9.4)
            partial = True
            issues.append(Issue(section="editorial_remote", code="catalog_provider_unavailable", retryable=True))

        return Result[Feed](
            schema_version=1,
            data=Feed(items=[*remote_shelves, *local_shelves] if remote_shelves else local_shelves, next_cursor=None),
            partial=partial,
            issues=issues,
            fetched_at=utc_rfc3339_now(),
            freshness="fresh",
        )

    async def explore(self, ctx: Ctx, page: PageSpec) -> Result[Feed]:
        local_shelves = await run_in_threadpool(self._local_library_shelves, ctx)
        moods_shelf = self._canonical_moods_shelf(ctx)
        issues: list[Issue] = []
        partial = False
        remote_shelves: list[Shelf] = []

        if self._remote_editorial_fetcher is not None:
            try:
                fetched = await run_in_threadpool(self._remote_editorial_fetcher, "explore", ctx)
                if fetched:
                    remote_shelves = list(fetched)
                else:
                    partial = True
                    issues.append(Issue(section="editorial_remote", code="catalog_provider_unavailable", retryable=True))
            except Exception:
                partial = True
                issues.append(Issue(section="editorial_remote", code="catalog_provider_unavailable", retryable=True))
        elif self._live_remote_enabled():
            try:
                fetched = await fetch_innertube_explore(ctx, self._register_art_obj, self._remember_artist)
                if fetched:
                    remote_shelves = list(fetched)
                    self._remember_shelves(remote_shelves)
                else:
                    partial = True
                    issues.append(Issue(section="editorial_remote", code="catalog_provider_unavailable", retryable=True))
            except Exception:
                partial = True
                issues.append(Issue(section="editorial_remote", code="catalog_provider_unavailable", retryable=True))
        else:
            partial = True
            issues.append(Issue(section="editorial_remote", code="catalog_provider_unavailable", retryable=True))

        return Result[Feed](
            schema_version=1,
            data=Feed(
                items=[moods_shelf, *remote_shelves] if remote_shelves else [*local_shelves, moods_shelf],
                next_cursor=None,
            ),
            partial=partial,
            issues=issues,
            fetched_at=utc_rfc3339_now(),
            freshness="fresh",
        )

    async def collection(self, ctx: Ctx, id: str, page: PageSpec) -> Result[Page[Item]]:
        if id == "new_releases" and self._live_remote_enabled():
            try:
                live_releases = await fetch_innertube_new_releases(
                    ctx, page.limit, self._register_art_obj, self._remember_artist
                )
                if live_releases:
                    return Result[Page[Item]](data=Page[Item](items=live_releases, next_cursor=None))
            except Exception:
                pass
        if id == "charts":
            if not self._live_remote_enabled():
                raise CatalogProviderUnavailableError("catalog_provider_unavailable")
            try:
                items, meta = await fetch_innertube_charts(
                    ctx,
                    min(50, max(page.limit, 20)),
                    self._register_art_obj,
                    self._remember_artist,
                )
            except Exception as exc:
                raise CatalogProviderUnavailableError("catalog_provider_unavailable") from exc
            if not items or meta is None:
                raise CatalogProviderUnavailableError("catalog_provider_unavailable")
            return Result[Page[Item]](
                data=Page[Item](items=items, next_cursor=None, chart_meta=meta),
                fetched_at=utc_rfc3339_now(),
                freshness="fresh",
            )
        shelves = await run_in_threadpool(self._local_library_shelves, ctx)
        for shelf in shelves:
            if shelf.id == id:
                return Result[Page[Item]](
                    data=Page[Item](items=shelf.items[: page.limit], next_cursor=None),
                )
        if id == "canonical_moods":
            shelf = self._canonical_moods_shelf(ctx)
            return Result[Page[Item]](data=Page[Item](items=shelf.items[: page.limit], next_cursor=None))
        cached_remote = self._remote_shelves.get(id)
        if cached_remote is not None:
            return Result[Page[Item]](
                data=Page[Item](items=cached_remote.items[: page.limit], next_cursor=None),
            )
        raise CatalogNotFoundError("catalog_not_found")

    async def mood(self, ctx: Ctx, id: str, page: PageSpec) -> Result[Page[Playlist]]:
        slug = id.strip().lower()
        if slug not in ALL_MOOD_SLUGS:
            raise CatalogNotFoundError("catalog_not_found")
        lib = self._library_factory()
        cat = await run_in_threadpool(lib.catalogue)
        matched_playlists: list[Playlist] = []
        seen_ids: set[str] = set()
        for pl in cat.get("playlists") or []:
            if slug in str(pl.get("name", "")).lower():
                pid = str(pl["id"])
                seen_ids.add(pid)
                matched_playlists.append(
                    Playlist(
                        ref=PlaylistRef(provider=PROVIDER_ID, id=pid),
                        title=str(pl["name"]),
                        owner_name="IMAGEX",
                    )
                )
        issues: list[Issue] = []
        partial = False
        if self._live_remote_enabled():
            try:
                remote_pls = await fetch_innertube_mood_playlists(
                    ctx, slug, page.limit, self._register_art_obj, self._remember_artist
                )
                for rpl in remote_pls:
                    if rpl.ref.id not in seen_ids:
                        seen_ids.add(rpl.ref.id)
                        matched_playlists.append(rpl)
            except Exception:
                partial = True
                issues.append(Issue(section="editorial_remote", code="catalog_provider_unavailable", retryable=True))
        if not matched_playlists:
            partial = True
            if not issues:
                issues.append(Issue(section="editorial_remote", code="catalog_provider_unavailable", retryable=True))
        return Result[Page[Playlist]](
            data=Page[Playlist](items=matched_playlists[: page.limit], next_cursor=None),
            partial=partial,
            issues=issues,
        )

    async def search(self, ctx: Ctx, q: str, filter: Filter, page: PageSpec) -> Result[Search]:
        q_low = q.casefold()
        items: list[Any] = []
        seen_keys: set[tuple[str, str, str]] = set()
        issues: list[Issue] = []
        partial = False

        # 1. Local SQLite matches
        lib = self._library_factory()
        cat = await run_in_threadpool(lib.catalogue)
        releases = await run_in_threadpool(lib.list_release_editions)

        artist_names_seen: set[str] = set()
        if filter in ("all", "albums"):
            for rel in releases:
                if q_low in rel.album_title.casefold() or q_low in rel.album_artist.casefold():
                    alb = self._release_to_album(rel)
                    if alb.ref.key() not in seen_keys:
                        seen_keys.add(alb.ref.key())
                        items.append(alb)
                if q_low in rel.album_artist.casefold():
                    artist_names_seen.add(rel.album_artist.strip())

        if filter in ("all", "songs"):
            for tr in cat.get("tracks") or []:
                hay = f"{tr.get('title', '')} {tr.get('artist', '')} {tr.get('album', '')}".casefold()
                if q_low in hay:
                    song = self._local_track_to_song(tr)
                    if song.ref.key() not in seen_keys:
                        seen_keys.add(song.ref.key())
                        items.append(song)
                if tr.get("artist") and q_low in str(tr["artist"]).casefold():
                    artist_names_seen.add(str(tr["artist"]).strip())

        if filter in ("all", "artists"):
            for name in sorted(artist_names_seen):
                if not name:
                    continue
                art_entity = Artist(ref=ArtistRef(provider=PROVIDER_ID, id=_artist_slug(name)), title=name, art=None)
                if art_entity.ref.key() not in seen_keys:
                    seen_keys.add(art_entity.ref.key())
                    items.append(art_entity)

        if filter in ("all", "playlists"):
            for pl in cat.get("playlists") or []:
                if q_low in str(pl.get("name", "")).casefold():
                    pe = Playlist(
                        ref=PlaylistRef(provider=PROVIDER_ID, id=str(pl["id"])),
                        title=str(pl["name"]),
                        owner_name="IMAGEX",
                    )
                    if pe.ref.key() not in seen_keys:
                        seen_keys.add(pe.ref.key())
                        items.append(pe)

        # 2. Anonymous remote YouTube Music search
        if self._custom_search_extractor:
            if filter in ("all", "songs"):
                try:
                    raw_candidates = await run_in_threadpool(self._search_extractor, q, min(page.limit, 20))
                    for raw in raw_candidates:
                        vid = str(raw.get("id") or "").strip()
                        title = str(raw.get("title") or "").strip()
                        artist_name = str(raw.get("artist") or raw.get("channel") or raw.get("uploader") or "").strip()
                        vtype = raw.get("video_type") or (
                            "MUSIC_VIDEO_TYPE_ATV" if raw.get("is_audio_track") else None
                        )
                        ev = TrackEvidence(
                            item_id=vid,
                            has_artist_credit=bool(artist_name),
                            video_type=vtype,
                            from_official_release=bool(raw.get("from_official_release")),
                            is_audio_live=bool(raw.get("is_audio_live")),
                            is_music_video=bool(raw.get("is_music_video")),
                            is_user_video=bool(raw.get("is_user_video")),
                            is_short=bool(raw.get("is_short")) or (raw.get("duration") is not None and int(raw.get("duration") or 0) <= 60 and "short" in title.lower()),
                            is_video_live=bool(raw.get("is_live")),
                            is_topic_channel_only=bool(raw.get("is_topic_channel_only")),
                            is_data_api_snippet_only=bool(raw.get("is_data_api_snippet_only")),
                            is_title_match_only=bool(raw.get("is_title_match_only")),
                            counterpart_audio_id=raw.get("counterpart_audio_id"),
                            counterpart_verified=bool(raw.get("counterpart_verified")),
                        )
                        verdict = classify_track_evidence(ev)
                        if not verdict.publish or not verdict.resolved_id or not title:
                            continue
                        dur_s = raw.get("duration")
                        dur_ms = int(dur_s * 1000) if isinstance(dur_s, (int, float)) and dur_s > 0 else None
                        song = Song(
                            ref=SongRef(provider=PROVIDER_ID, id=verdict.resolved_id),
                            title=title,
                            art=None,
                            artists=[Credit(name=artist_name, artist=ArtistRef(provider=PROVIDER_ID, id=_artist_slug(artist_name)))],
                            featuring=[],
                            version_tag=raw.get("version_tag"),
                            album=None,
                            duration_ms=dur_ms,
                            explicit=raw.get("explicit") if isinstance(raw.get("explicit"), bool) else None,
                            available=True,
                            can_stream=bool(_VIDEO_ID_RE.fullmatch(verdict.resolved_id)),
                            can_save_offline=bool(_VIDEO_ID_RE.fullmatch(verdict.resolved_id)),
                            can_export=False,
                        )
                        if song.ref.key() not in seen_keys:
                            seen_keys.add(song.ref.key())
                            items.append(song)
                except Exception:
                    partial = True
                    issues.append(Issue(section="search_remote", code="catalog_provider_unavailable", retryable=True))
        elif self._live_remote_enabled() and filter in ("all", "songs", "albums", "artists", "playlists"):
            try:
                remote_items = await fetch_innertube_search(
                    ctx, q, filter, min(page.limit, 25), self._register_art_obj, self._remember_artist
                )
                for item in remote_items:
                    if item.ref.key() not in seen_keys:
                        seen_keys.add(item.ref.key())
                        items.append(item)
            except Exception:
                partial = True
                issues.append(Issue(section="search_remote", code="catalog_provider_unavailable", retryable=True))

        return Result[Search](
            data=Search(items=items[: page.limit], next_cursor=None),
            partial=partial,
            issues=issues,
        )

    async def artist(self, ctx: Ctx, id: str, page: PageSpec) -> Result[ArtistDetail]:
        lib = self._library_factory()
        releases = await run_in_threadpool(lib.list_release_editions)
        cat = await run_in_threadpool(lib.catalogue)

        matched_name: str | None = None
        albums: list[Album] = []
        singles_eps: list[Album] = []
        top_songs: list[Song] = []

        for rel in releases:
            if _artist_slug(rel.album_artist) == id or rel.album_artist.casefold() == id.casefold():
                matched_name = rel.album_artist.strip()
                alb = self._release_to_album(rel)
                if alb.release_type == "album":
                    albums.append(alb)
                else:
                    singles_eps.append(alb)

        for tr in cat.get("tracks") or []:
            art_name = str(tr.get("artist") or tr.get("album_artist") or "").strip()
            if art_name and (_artist_slug(art_name) == id or art_name.casefold() == id.casefold()):
                matched_name = matched_name or art_name
                top_songs.append(self._local_track_to_song(tr))

        # Remote YouTube Music artist lookup (UC... browseId or remembered artist slug)
        if self._live_remote_enabled():
            remote_browse_id = id if id.startswith("UC") else None
            if remote_browse_id is None:
                lookup_name = matched_name or self._artist_name_by_id.get(id)
                if lookup_name:
                    try:
                        cand_artists = await fetch_innertube_search(
                            ctx, lookup_name, "artists", 5, self._register_art_obj, self._remember_artist
                        )
                        norm_target = " ".join(
                            "".join(
                                ch for ch in unicodedata.normalize("NFD", lookup_name)
                                if unicodedata.category(ch) != "Mn"
                            ).casefold().split()
                        )
                        exact_ids: list[str] = []
                        seen_ids: set[str] = set()
                        for ca in cand_artists:
                            if not (isinstance(ca, Artist) and ca.ref.id.startswith("UC")):
                                continue
                            norm_cand = " ".join(
                                "".join(
                                    ch for ch in unicodedata.normalize("NFD", ca.title or "")
                                    if unicodedata.category(ch) != "Mn"
                                ).casefold().split()
                            )
                            if norm_cand == norm_target and ca.ref.id not in seen_ids:
                                seen_ids.add(ca.ref.id)
                                exact_ids.append(ca.ref.id)
                        if len(exact_ids) == 1:
                            remote_browse_id = exact_ids[0]
                    except Exception:
                        pass
            if remote_browse_id:
                try:
                    remote_detail = await fetch_innertube_artist(
                        ctx, remote_browse_id, page.limit, self._register_art_obj, self._remember_artist
                    )
                    if remote_detail is not None:
                        return Result[ArtistDetail](data=remote_detail)
                except Exception:
                    pass

        if not matched_name:
            raise CatalogNotFoundError("catalog_not_found")

        return Result[ArtistDetail](
            data=ArtistDetail(
                artist=Artist(ref=ArtistRef(provider=PROVIDER_ID, id=id), title=matched_name, art=None),
                banner=None,
                top_songs=Page[Song](items=top_songs[: page.limit], next_cursor=None),
                albums=Page[Album](items=albums[: page.limit], next_cursor=None),
                singles_eps=Page[Album](items=singles_eps[: page.limit], next_cursor=None),
                related_artists=Page[Artist](items=[], next_cursor=None),
            ),
            partial=True,
            issues=[Issue(section="related_artists", code="catalog_provider_unavailable", retryable=True)],
        )

    async def artist_section(
        self,
        ctx: Ctx,
        id: str,
        section: ArtistSection,
        page: PageSpec,
    ) -> Result[Page[Item]]:
        detail = await self.artist(ctx, id, page)
        section_map: dict[str, Page[Any]] = {
            "top_songs": detail.data.top_songs,
            "albums": detail.data.albums,
            "singles_eps": detail.data.singles_eps,
            "related_artists": detail.data.related_artists,
        }
        sec_page = section_map[section]
        return Result[Page[Item]](
            data=Page[Item](items=list(sec_page.items), next_cursor=sec_page.next_cursor),
            partial=detail.partial,
            issues=detail.issues,
        )

    async def _fetch_remote_album(
        self,
        ctx: Ctx,
        remote_id: str,
        page: PageSpec,
    ) -> Result[AlbumDetail] | None:
        offset = _parse_offset_cursor(page.cursor)
        album_issues: list[Issue] = []
        params = inspect.signature(fetch_innertube_album).parameters
        if "offset" in params and "issues_out" in params:
            remote_alb = await fetch_innertube_album(
                ctx,
                remote_id,
                page.limit,
                self._register_art_obj,
                self._remember_artist,
                offset=offset,
                issues_out=album_issues,
            )
        else:
            remote_alb = await fetch_innertube_album(
                ctx, remote_id, page.limit, self._register_art_obj, self._remember_artist
            )
        if remote_alb is None:
            return None
        return Result[AlbumDetail](
            data=remote_alb,
            partial=bool(album_issues),
            issues=album_issues,
        )

    async def album(
        self,
        ctx: Ctx,
        id: str,
        page: PageSpec,
        *,
        refresh: bool = False,
    ) -> Result[AlbumDetail]:
        remote_id = id[len("catalog:youtube_music:"):] if id.startswith("catalog:youtube_music:") else id
        if refresh:
            if self._live_remote_enabled() and (remote_id.startswith("MPREb_") or remote_id.startswith("OLAK5uy_")):
                try:
                    remote_res = await self._fetch_remote_album(ctx, remote_id, page)
                    if remote_res is not None:
                        return remote_res
                except Exception as exc:
                    raise CatalogProviderUnavailableError("catalog_provider_unavailable") from exc
            raise CatalogNotFoundError("catalog_not_found")

        lib = self._library_factory()
        rel = await run_in_threadpool(lib.get_release_edition, id)
        if rel is None:
            # Also check catalog_aliases
            local_rel_id = await run_in_threadpool(lib.get_catalog_alias, PROVIDER_ID, "album", id)
            if local_rel_id:
                rel = await run_in_threadpool(lib.get_release_edition, local_rel_id)
        if rel is None:
            if self._live_remote_enabled() and (remote_id.startswith("MPREb_") or remote_id.startswith("OLAK5uy_")):
                try:
                    remote_res = await self._fetch_remote_album(ctx, remote_id, page)
                    if remote_res is not None:
                        return remote_res
                except Exception as exc:
                    raise CatalogProviderUnavailableError("catalog_provider_unavailable") from exc
            raise CatalogNotFoundError("catalog_not_found")

        cover = self._cover_to_art(rel.cover_art)
        album_obj = self._release_to_album(rel)
        rows: list[AlbumRow] = []
        for rt in rel.tracks:
            rec = rt.recording
            if rec is None:
                continue
            song_id = rec.track_id or rec.recording_id
            artists = [
                Credit(name=a, artist=ArtistRef(provider=PROVIDER_ID, id=_artist_slug(a)))
                for a in (rec.track_artists or [rel.album_artist])
                if a
            ]
            featuring = [
                Credit(name=a, artist=ArtistRef(provider=PROVIDER_ID, id=_artist_slug(a)))
                for a in rec.featuring_artists
                if a
            ]
            has_local = bool(rec.track_id)
            has_yt = bool(rec.source_ref and rec.source_ref.external_id and _VIDEO_ID_RE.fullmatch(rec.source_ref.external_id))
            if not has_local and has_yt and rec.source_ref and rec.source_ref.external_id:
                song_id = rec.source_ref.external_id
            song = Song(
                ref=SongRef(provider=PROVIDER_ID, id=song_id),
                title=rec.title,
                art=cover,
                artists=artists,
                featuring=featuring,
                version_tag=rec.version_tag,
                album=album_obj.ref,
                duration_ms=rec.duration_ms,
                explicit=None,
                available=has_local or has_yt,
                can_stream=has_local or has_yt,
                can_save_offline=has_local or has_yt,
                can_export=has_local,
            )
            rows.append(AlbumRow(song=song, disc_number=rt.disc_number, track_number=rt.track_number))

        offset = _parse_offset_cursor(page.cursor)
        page_rows = rows[offset : offset + page.limit]
        next_cursor = f"offset:{offset + page.limit}" if (offset + page.limit) < len(rows) else None
        return Result[AlbumDetail](
            data=AlbumDetail(
                album=album_obj,
                release_date=rel.release_date,
                total_discs=rel.total_discs or 1,
                alternate_editions=[],
                tracks=Page[AlbumRow](items=page_rows, next_cursor=next_cursor),
            )
        )

    async def collection_manifest(self, ctx, kind, entity_id, page):
        if not self._live_remote_enabled() or self._custom_playlist_preview:
            from ..music_catalog_engine import CatalogCapabilityError
            raise CatalogCapabilityError()
        return await self.collection_sessions.page(ctx, kind, entity_id, page)

    async def verify_collection(self, ctx, kind, entity_id, request):
        return await self.collection_sessions.verify(ctx, kind, entity_id, request)

    async def open_playlist_session(
        self,
        ctx: Ctx,
        id: str,
        *,
        window_cap: int = 500,
    ) -> InnertubePlaylistSession | None:
        if self._custom_playlist_preview or not self._live_remote_enabled():
            return None
        lib = self._library_factory()
        cat = await run_in_threadpool(lib.catalogue)
        for pl in cat.get("playlists") or []:
            if str(pl["id"]) == id:
                return None
        try:
            return await open_innertube_playlist_session(
                ctx,
                id,
                self._register_art_obj,
                self._remember_artist,
                max_items=window_cap,
            )
        except Exception:
            return None

    async def advance_playlist_session(
        self,
        session: InnertubePlaylistSession,
        ctx: Ctx,
        *,
        target_accepted_count: int,
        max_validation_details: int = 8,
    ) -> tuple[bool, bool]:
        return await advance_innertube_playlist_session(
            session,
            ctx,
            target_accepted_count=target_accepted_count,
            max_validation_details=max_validation_details,
        )

    async def playlist(
        self,
        ctx: Ctx,
        id: str,
        page: PageSpec,
        *,
        window_cap: int | None = None,
        skip_innertube: bool = False,
    ) -> Result[PlaylistDetail]:
        # 1. Check local SQLite playlists first
        lib = self._library_factory()
        cat = await run_in_threadpool(lib.catalogue)
        tracks_by_id = {t["id"]: t for t in (cat.get("tracks") or [])}
        for pl in cat.get("playlists") or []:
            if str(pl["id"]) == id:
                entries: list[Entry] = []
                pl_entries = [e for e in (cat.get("entries") or []) if e["playlist_id"] == id]
                pl_entries.sort(key=lambda e: int(e["position"]))
                for idx, ent in enumerate(pl_entries, start=1):
                    tr = tracks_by_id.get(ent["track_id"])
                    if tr is None:
                        continue
                    entries.append(
                        Entry(
                            entry_id=str(ent["id"]),
                            position=idx,
                            song=self._local_track_to_song(tr),
                        )
                    )
                if window_cap is not None:
                    local_items = entries[:window_cap]
                    local_next = "__origin_has_more__" if len(entries) > window_cap else None
                else:
                    local_items = entries[: page.limit]
                    local_next = None
                return Result[PlaylistDetail](
                    data=PlaylistDetail(
                        playlist=Playlist(
                            ref=PlaylistRef(provider=PROVIDER_ID, id=id),
                            title=str(pl["name"]),
                            owner_name="IMAGEX",
                            track_count=len(entries),
                        ),
                        description=None,
                        entries=Page[Entry](items=local_items, next_cursor=local_next),
                    )
                )

        # 2. Live YouTube Music InnerTube playlist browse (unless custom preview injected by tests)
        if not skip_innertube and not self._custom_playlist_preview and self._live_remote_enabled():
            try:
                if window_cap is not None:
                    remote_pl = await fetch_innertube_playlist(
                        ctx,
                        id,
                        page.limit,
                        self._register_art_obj,
                        self._remember_artist,
                        max_items=window_cap,
                        truncate_to_limit=False,
                    )
                else:
                    remote_pl = await fetch_innertube_playlist(
                        ctx, id, page.limit, self._register_art_obj, self._remember_artist
                    )
                if remote_pl is not None:
                    pl_detail, pl_issues, pl_partial = remote_pl
                    return Result[PlaylistDetail](
                        data=pl_detail,
                        partial=pl_partial,
                        issues=pl_issues,
                    )
            except Exception:
                pass

        # 3. Fallback to public YouTube playlist preview (anonymous, no API key)
        try:
            preview = await run_in_threadpool(self._playlist_preview_fn, id)
        except PlaylistLinkError as exc:
            raise CatalogNotFoundError("catalog_not_found") from exc
        except YouTubePreviewError as exc:
            raise CatalogProviderUnavailableError("catalog_provider_unavailable") from exc

        raw_items = preview.get("items") or []
        candidates: list[CollectionCandidateItem] = []
        raw_by_pos: dict[int, dict[str, Any]] = {}
        for idx, row in enumerate(raw_items, start=1):
            vid = str(row.get("video_id") or "").strip()
            ch = str(row.get("channel_name") or "").strip()
            raw_by_pos[idx] = row
            candidates.append(
                CollectionCandidateItem(
                    position=idx,
                    entry_id=str(row.get("playlist_item_id") or "").strip() or None,
                    evidence=TrackEvidence(
                        item_id=vid,
                        has_artist_credit=bool(ch),
                        video_type=row.get("video_type"),
                        is_short=bool(row.get("is_short")),
                        is_user_video=bool(row.get("is_user_video")),
                        is_video_live=bool(row.get("is_video_live")),
                    ),
                )
            )

        classification = classify_collection(
            collection_id=id,
            provider=PROVIDER_ID,
            claimed_as_album=False,
            has_editorial_identity=False,
            has_release_credit=False,
            verification_complete=bool(preview.get("complete", False)),
            items=candidates,
            section_name="playlist",
        )

        pl_ref = PlaylistRef(provider=PROVIDER_ID, id=id)
        out_entries: list[Entry] = []
        for pos, resolved_id, eid in classification.accepted_items:
            row = raw_by_pos[pos]
            ch = str(row.get("channel_name") or "Unknown Artist").strip()
            song = Song(
                ref=SongRef(provider=PROVIDER_ID, id=resolved_id),
                title=str(row.get("video_title") or resolved_id),
                art=None,
                artists=[Credit(name=ch, artist=ArtistRef(provider=PROVIDER_ID, id=_artist_slug(ch)))],
                featuring=[],
                version_tag=None,
                album=None,
                duration_ms=None,
                explicit=None,
                available=True,
                can_stream=bool(_VIDEO_ID_RE.fullmatch(resolved_id)),
                can_save_offline=bool(_VIDEO_ID_RE.fullmatch(resolved_id)),
                can_export=False,
            )
            stable_eid = eid or derive_playlist_entry_id(pl_ref, pos, resolved_id)
            raw_vid = str(row.get("video_id") or "").strip() or None
            out_entries.append(Entry(entry_id=stable_eid, position=pos, song=song, catalog_source_id=raw_vid))

        fb_issues = list(classification.issues)
        fb_window_limited = False
        if window_cap is not None:
            fb_items = out_entries[:window_cap]
            fb_window_limited = len(out_entries) > window_cap
            fb_next = "__origin_has_more__" if fb_window_limited else None
        else:
            fb_items = out_entries[: page.limit]
            fb_next = None

        if fb_window_limited and not any(i.code == "catalog_window_limit" for i in fb_issues):
            fb_issues.append(Issue(section="playlist", code="catalog_window_limit", retryable=False))

        fb_track_count = None if fb_window_limited else classification.track_count_known
        return Result[PlaylistDetail](
            data=PlaylistDetail(
                playlist=Playlist(
                    ref=pl_ref,
                    title=str(preview.get("title") or id),
                    art=None,
                    owner_name=None,
                    track_count=fb_track_count,
                ),
                description=None,
                entries=Page[Entry](items=fb_items, next_cursor=fb_next),
            ),
            partial=bool(fb_issues) or fb_window_limited or not bool(preview.get("complete", True)),
            issues=fb_issues,
        )

    async def song(self, ctx: Ctx, song_id: str) -> Result[Song]:
        lib = self._library_factory()
        track = await run_in_threadpool(lib.find_track, song_id)
        if track is None:
            local_id = await run_in_threadpool(lib.get_catalog_alias, PROVIDER_ID, "song", song_id)
            if local_id:
                track = await run_in_threadpool(lib.find_track, local_id)
        if track is not None:
            _, release_id = await run_in_threadpool(lib.find_track_release_context, track["id"])
            release = await run_in_threadpool(lib.get_release_edition, release_id) if release_id else None
            song = self._local_track_to_song(track, cover_art=self._cover_to_art(release.cover_art) if release else None)
            song.ref = SongRef(provider=PROVIDER_ID, id=song_id)
            if release:
                song.album = AlbumRef(provider=PROVIDER_ID, id=release.release_id)
            return Result[Song](data=song)

        if not self._live_remote_enabled() or not _VIDEO_ID_RE.fullmatch(song_id):
            raise CatalogNotFoundError("catalog_not_found")
        try:
            song = await fetch_innertube_song(ctx, song_id, self._register_art_obj, self._remember_artist)
        except (httpx.HTTPError, ValueError, TypeError, AttributeError) as exc:
            raise CatalogProviderUnavailableError("catalog_provider_unavailable") from exc
        if song is None:
            raise CatalogNotFoundError("catalog_not_found")
        return Result[Song](data=song)

    async def radio(self, ctx: Ctx, song_id: str, page: PageSpec) -> Result[Radio]:
        lib = self._library_factory()
        cat = await run_in_threadpool(lib.catalogue)
        tracks = cat.get("tracks") or []
        seed_track = next((t for t in tracks if t["id"] == song_id or t["source_id"] == song_id), None)
        seed_artist = (seed_track.get("artist") or "").casefold() if seed_track else ""

        ranked: list[Song] = []
        seen_ids: set[str] = {song_id}
        issues: list[Issue] = []
        partial = False

        if self._live_remote_enabled() and _VIDEO_ID_RE.fullmatch(song_id):
            try:
                remote_radio = await fetch_innertube_radio(
                    ctx, song_id, page.limit, self._register_art_obj, self._remember_artist
                )
                for s in remote_radio:
                    if s.ref.id not in seen_ids:
                        seen_ids.add(s.ref.id)
                        ranked.append(s)
            except Exception:
                partial = True
                issues.append(Issue(section="radio_remote", code="catalog_provider_unavailable", retryable=True))

        same_artist = [t for t in tracks if seed_artist and (t.get("artist") or "").casefold() == seed_artist and t["id"] != song_id]
        others = [t for t in tracks if t not in same_artist and t["id"] != song_id]
        for tr in [*same_artist, *others]:
            if len(ranked) >= page.limit:
                break
            s = self._local_track_to_song(tr)
            if s.ref.id not in seen_ids:
                seen_ids.add(s.ref.id)
                ranked.append(s)

        if not ranked:
            partial = True
            if not issues:
                issues.append(Issue(section="radio_remote", code="catalog_provider_unavailable", retryable=True))

        return Result[Radio](
            data=Radio(items=ranked[: page.limit], next_cursor=None),
            partial=partial,
            issues=issues,
        )

    # ── Song Action Resolution (§2, §5, §9.4) ────────────────────────────────

    def resolve_local_track_id(self, song_id: str) -> str | None:
        lib = self._library_factory()
        if _HEX32_RE.fullmatch(song_id):
            tr = lib.find_track(song_id)
            if tr and tr["source"] == "local":
                return str(tr["id"])
        aliased = lib.get_catalog_alias(PROVIDER_ID, "song", song_id)
        if aliased:
            tr = lib.find_track(aliased)
            if tr and tr["source"] == "local":
                return str(tr["id"])
        return None

    def resolve_song_actions(self, song_id: str) -> MediaAccess:
        local_track_id = self.resolve_local_track_id(song_id)
        if local_track_id:
            return MediaAccess(
                stream_path=f"/api/music/tracks/{local_track_id}/audio",
                offline_path=None,
                export_path=f"/api/music/catalog/v1/{PROVIDER_ID}/songs/{song_id}/export",
                telemetry_path=None,
                open_at_source=f"https://music.youtube.com/watch?v={song_id}" if _VIDEO_ID_RE.fullmatch(song_id) else None,
                playback_provider="local",
                reason=None,
            )
        if _VIDEO_ID_RE.fullmatch(song_id):
            return MediaAccess(
                stream_path=f"/api/music/stream/{song_id}",
                offline_path=f"/api/music/catalog/v1/{PROVIDER_ID}/songs/{song_id}/offline",
                export_path=None,  # §9.4: remote track without local track_id announces can_export=False
                telemetry_path=f"/api/music/stream/{song_id}/telemetry",
                open_at_source=f"https://music.youtube.com/watch?v={song_id}",
                playback_provider=PROVIDER_ID,
                reason=None,
            )
        return MediaAccess(
            stream_path=None,
            offline_path=None,
            export_path=None,
            telemetry_path=None,
            open_at_source=None,
            playback_provider=None,
            reason="song_not_playable",
        )


__all__ = [
    "CANONICAL_MOODS",
    "CANONICAL_MOOD_SLUGS",
    "MAX_EDITORIAL_ART_BYTES",
    "MAX_EDITORIAL_ART_PIXELS",
    "PROVIDER_ID",
    "PROVIDER_LABEL",
    "YoutubeMusicCatalogProvider",
    "reencode_editorial_art",
    "validate_editorial_art_url",
]
