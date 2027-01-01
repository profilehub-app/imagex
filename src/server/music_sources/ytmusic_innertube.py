"""Anonymous YouTube Music InnerTube (WEB_REMIX) catalog client.

Zero API keys, zero cookies, zero new dependencies (uses existing ``httpx``).
Provides live read-only discovery for Home, Explore, Moods, Search, Artist,
Album, Playlist, and Radio, while routing all track candidates through the
deterministic Plan 2 editorial evidence classifier.
"""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from contextvars import ContextVar
from dataclasses import asdict, dataclass, field
import hashlib
import json
import logging
import re
import time
from typing import Any, Callable, Sequence

import httpx

from ..music_catalog_engine import (
    CollectionCandidateItem,
    Ctx,
    TrackEvidence,
    ValidationBudget,
    classify_collection,
    classify_track_evidence,
    derive_playlist_entry_id,
)
from .album_audio_matcher import (
    AlbumTrackCandidate,
    ExpectedAlbumTrack,
    clean_expected_music_video_title,
    normalize_artist,
    normalize_text,
    normalize_title_base,
    score_playlist_audio_candidate,
    select_best_album_track_candidate,
    select_best_playlist_audio_candidate,
)
from ..music_catalog_models import (
    Album,
    AlbumDetail,
    AlbumRef,
    AlbumRow,
    Art,
    ArtRole,
    Artist,
    ArtistDetail,
    ArtistRef,
    ChartCadence,
    ChartMeta,
    Credit,
    Entry,
    Issue,
    Item,
    Page,
    Playlist,
    PlaylistDetail,
    PlaylistRef,
    ReleaseType,
    Shelf,
    Song,
    SongRef,
    utc_rfc3339_now,
)

_LOGGER = logging.getLogger(__name__)

PROVIDER_ID = "youtube_music"
_INNERTUBE_BASE = "https://music.youtube.com/youtubei/v1"
_CLIENT_VERSION = "1.20240715.01.00"
_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/126.0.0.0 Safari/537.36"
)

_SEARCH_PARAMS: dict[str, str] = {
    "songs": "EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D",
    "albums": "EgWKAQIYAWoKEAkQBRAKEAMQBA%3D%3D",
    "artists": "EgWKAQIgAWoKEAkQBRAKEAMQBA%3D%3D",
    "playlists": "EgeKAQQoAEABagoQAxAEEAoQCRAF",
}

_MOOD_QUERIES: dict[str, tuple[str, str]] = {
    "focus": ("músicas para foco instrumental", "focus instrumental music"),
    "workout": ("treino academia músicas motivação", "workout gym hits"),
    "relax": ("músicas relaxar chill lo-fi", "chill relax lo-fi beats"),
    "commute": ("músicas para dirigir estrada", "driving commute hits"),
    "energy": ("músicas agitadas energia eletrônica", "high energy dance hits"),
    "party": ("festa hits animados pop funk", "party dance pop hits"),
    "sleep": ("músicas para dormir piano ambiente", "sleep ambient piano"),
    "romance": ("músicas românticas acústico", "romantic love songs acoustic"),
    "pop": ("pop hits brasil internacional", "pop hits top songs"),
    "rock": ("rock clássicos e alternativo", "classic alternative rock hits"),
    "hip_hop": ("hip hop rap brasil internacional", "hip hop rap hits"),
    "mpb_brazil": ("MPB clássicos brasil", "Brazilian MPB classics"),
    "sertanejo": ("sertanejo universitário e modão brasil", "Brazilian sertanejo hits"),
    "funk_brasil": ("funk brasil hits 2026 bailão", "Brazilian funk hits"),
    "electronic": ("eletrônica house techno EDM hits", "electronic house techno EDM"),
    "indie": ("indie rock alternativo chill", "indie alternative hits"),
    "rnb_soul": ("R&B soul contemporâneo hits", "R&B soul essentials"),
    "jazz": ("jazz clássico suave instrumental", "smooth classic jazz"),
    "classical": ("música clássica piano orquestra", "classical piano orchestra"),
    "lofi": ("lo-fi hip hop beats estudar relaxar", "lo-fi beats study chill"),
    "metal": ("heavy metal rock pesado clássicos", "heavy metal essentials"),
    "kpop": ("K-Pop hits Coreia pop", "K-Pop top hits"),
    "latin": ("reggaeton música latina hits", "Latin reggaeton hits"),
    "acoustic": ("acústico voz e violão", "acoustic unplugged hits"),
}

_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
_SAFE_SLUG_RE = re.compile(r"[^A-Za-z0-9_-]+")
_DURATION_RE = re.compile(r"^(?:(\d+):)?(\d{1,2}):(\d{2})$")
_YEAR_RE = re.compile(r"\b(19\d{2}|20\d{2})\b")
_SIZE_PARAM_RE = re.compile(r"=w\d+-h\d+[^&\s]*$")
_ALBUM_AUDIO_UNAVAILABLE_REASON = "album_audio_unavailable_only_music_video"
_ALBUM_TRACK_RESOLVE_CONCURRENCY = 3
_ALBUM_TRACK_RESOLVE_BUDGET_S = 7.5
_ALBUM_TRACK_RESOLVE_REQ_TIMEOUT_S = 2.5
_ALBUM_MAX_BROWSE_PAGES = 6
_DISC_HEADER_RE = re.compile(r"\b(?:disc|disco|cd)\s*(\d+)\b", re.IGNORECASE)
_PLAYLIST_FETCH_BUDGET_S = 8.5
_PLAYLIST_MAX_BROWSE_PAGES = 5
_PLAYLIST_MAX_NEXT_PAGES = 3
_PLAYLIST_AUX_REQ_TIMEOUT_S = 2.5
_PLAYLIST_NEXT_FALLBACK_CONCURRENCY = 3
_PLAYLIST_ORIGIN_MORE_SENTINEL = "__origin_has_more__"
_PLAYLIST_EXCLUDED_VTYPES = frozenset({
    "MUSIC_VIDEO_TYPE_UGC",
    "MUSIC_VIDEO_TYPE_SHORT",
    "MUSIC_VIDEO_TYPE_LIVE",
    "MUSIC_VIDEO_TYPE_PODCAST_EPISODE",
})

ArtRegisterFn = Callable[[str, ArtRole, int, int], Art | None]
ArtistNameRememberFn = Callable[[str, str], None]


def _artist_slug(name: str) -> str:
    norm = _SAFE_SLUG_RE.sub("_", (name or "").strip().lower()).strip("_")
    digest = hashlib.sha256((name or "").strip().lower().encode("utf-8")).hexdigest()[:10]
    prefix = norm[:32] if norm else "artist"
    return f"art_{prefix}_{digest}"


def _shelf_slug(title: str, idx: int) -> str:
    norm = _SAFE_SLUG_RE.sub("_", (title or "").strip().lower()).strip("_")
    digest = hashlib.sha256(f"{title}|{idx}".encode("utf-8")).hexdigest()[:8]
    return f"ytm_{norm[:28] or 'shelf'}_{digest}"


def _runs_text(obj: Any) -> str:
    if not isinstance(obj, dict):
        return ""
    runs = obj.get("runs")
    if not isinstance(runs, list):
        return str(obj.get("simpleText") or "").strip()
    return "".join(str(r.get("text") or "") for r in runs if isinstance(r, dict)).strip()


def _parse_duration_ms(text: str) -> int | None:
    m = _DURATION_RE.match((text or "").strip())
    if not m:
        return None
    hours = int(m.group(1) or 0)
    minutes = int(m.group(2) or 0)
    seconds = int(m.group(3) or 0)
    total = (hours * 3600 + minutes * 60 + seconds) * 1000
    return total if total > 0 else None


def _parse_year(text: str) -> int | None:
    m = _YEAR_RE.search(text or "")
    return int(m.group(1)) if m else None


def _parse_release_type(text: str) -> ReleaseType:
    low = (text or "").strip().lower()
    if "single" in low:
        return "single"
    if re.search(r"\bep\b", low):
        return "ep"
    return "album"


def _extract_best_thumb(thumb_container: Any, role: ArtRole, register_art: ArtRegisterFn) -> Art | None:
    thumbs: list[dict[str, Any]] = []
    if isinstance(thumb_container, dict):
        if "thumbnails" in thumb_container and isinstance(thumb_container["thumbnails"], list):
            thumbs = [t for t in thumb_container["thumbnails"] if isinstance(t, dict) and t.get("url")]
        elif "musicThumbnailRenderer" in thumb_container:
            inner = thumb_container["musicThumbnailRenderer"].get("thumbnail", {})
            if isinstance(inner, dict) and isinstance(inner.get("thumbnails"), list):
                thumbs = [t for t in inner["thumbnails"] if isinstance(t, dict) and t.get("url")]
        elif "thumbnail" in thumb_container and isinstance(thumb_container["thumbnail"], dict):
            return _extract_best_thumb(thumb_container["thumbnail"], role, register_art)
    if not thumbs:
        return None

    best = max(thumbs, key=lambda t: int(t.get("width") or 0) * int(t.get("height") or 0))
    url = str(best.get("url") or "").strip()
    if url.startswith("//"):
        url = f"https:{url}"
    if not url.startswith("https://"):
        return None

    w = max(1, int(best.get("width") or (1080 if role == "banner" else 544)))
    h = max(1, int(best.get("height") or (450 if role == "banner" else 544)))

    # Upgrade tiny square Google thumbnails to crisp 544x544 covers/portraits
    if role in ("cover", "portrait") and w < 300 and _SIZE_PARAM_RE.search(url):
        url = _SIZE_PARAM_RE.sub("=w544-h544-l90-rj", url)
        w, h = 544, 544

    return register_art(url, role, w, h)


def _extract_watch_info(endpoint: Any) -> tuple[str | None, str | None]:
    if not isinstance(endpoint, dict):
        return None, None
    we = endpoint.get("watchEndpoint")
    if not isinstance(we, dict):
        return None, None
    vid = str(we.get("videoId") or "").strip() or None
    configs = we.get("watchEndpointMusicSupportedConfigs")
    music_cfg = configs.get("watchEndpointMusicConfig") if isinstance(configs, dict) else None
    vtype = music_cfg.get("musicVideoType") if isinstance(music_cfg, dict) else None
    return vid, (str(vtype) if vtype else None)


def _extract_watch_playlist_id(endpoint: Any) -> str | None:
    if not isinstance(endpoint, dict):
        return None
    we = endpoint.get("watchEndpoint")
    if not isinstance(we, dict):
        return None
    plid = str(we.get("playlistId") or "").strip()
    return plid or None


def _extract_album_title_from_runs(runs: list[dict[str, Any]]) -> str | None:
    for run in runs:
        if not isinstance(run, dict):
            continue
        bid, ptype = _extract_browse_info(run.get("navigationEndpoint"))
        if bid and ptype == "MUSIC_PAGE_TYPE_ALBUM":
            text = str(run.get("text") or "").strip()
            if text:
                return text
    return None


def _extract_panel_video_renderers(row: dict[str, Any]) -> list[tuple[dict[str, Any], bool]]:
    """Extract (playlistPanelVideoRenderer, from_counterpart) pairs from a queue row."""
    out: list[tuple[dict[str, Any], bool]] = []
    if not isinstance(row, dict):
        return out
    direct = row.get("playlistPanelVideoRenderer")
    if isinstance(direct, dict):
        out.append((direct, False))
        return out
    wrapper = row.get("playlistPanelVideoWrapperRenderer")
    if isinstance(wrapper, dict):
        primary = wrapper.get("primaryRenderer")
        if isinstance(primary, dict):
            p_rend = primary.get("playlistPanelVideoRenderer")
            if isinstance(p_rend, dict):
                out.append((p_rend, False))
        for cp in wrapper.get("counterpart") or []:
            if not isinstance(cp, dict):
                continue
            cp_wrap = cp.get("counterpartRenderer")
            if isinstance(cp_wrap, dict):
                cp_rend = cp_wrap.get("playlistPanelVideoRenderer")
                if isinstance(cp_rend, dict):
                    out.append((cp_rend, True))
    return out


def _extract_next_queue_items(data: dict[str, Any]) -> list[dict[str, Any]]:
    if not isinstance(data, dict):
        return []
    tabs = (
        ((((data.get("contents") or {}).get("singleColumnMusicWatchNextResultsRenderer") or {})
          .get("tabbedRenderer") or {})
         .get("watchNextTabbedResultsRenderer") or {})
        .get("tabs")
        or []
    )
    if not tabs or not isinstance(tabs[0], dict):
        return []
    q_items = (
        (((((tabs[0].get("tabRenderer") or {}).get("content") or {})
           .get("musicQueueRenderer") or {})
          .get("content") or {})
         .get("playlistPanelRenderer") or {})
        .get("contents")
        or []
    )
    return [row for row in q_items if isinstance(row, dict)]


def _extract_browse_info(endpoint: Any) -> tuple[str | None, str | None]:
    if not isinstance(endpoint, dict):
        return None, None
    be = endpoint.get("browseEndpoint")
    if not isinstance(be, dict):
        return None, None
    bid = str(be.get("browseId") or "").strip() or None
    configs = be.get("browseEndpointContextSupportedConfigs")
    music_cfg = configs.get("browseEndpointContextMusicConfig") if isinstance(configs, dict) else None
    ptype = music_cfg.get("pageType") if isinstance(music_cfg, dict) else None
    return bid, (str(ptype) if ptype else None)


def _extract_explicit(renderer: dict[str, Any]) -> bool | None:
    badges = renderer.get("badges") or renderer.get("subtitleBadges") or []
    for b in badges:
        if not isinstance(b, dict):
            continue
        icon = b.get("musicInlineBadgeRenderer", {}).get("icon", {}).get("iconType")
        if icon == "MUSIC_EXPLICIT_BADGE":
            return True
    return None


def _is_separator_or_meta_run(text: str) -> bool:
    t = text.strip()
    if not t or t in ("•", "·", ",", "&", "e", "and", "-", "|"):
        return True
    low = t.lower()
    if _DURATION_RE.match(t):
        return True
    if _YEAR_RE.fullmatch(t):
        return True
    for kw in (
        "música",
        "song",
        "álbum",
        "album",
        "single",
        "ep",
        "artista",
        "artist",
        "playlist",
        "vídeo",
        "video",
        "tocou",
        "plays",
        "views",
        "visualizações",
        "ouvintes",
        "listeners",
        "subscribers",
        "inscritos",
    ):
        if low == kw or low.startswith(f"{kw} ") or f" {kw}" in low:
            return True
    return False


def _extract_credits_and_album_from_runs(
    runs: list[dict[str, Any]],
    remember_artist: ArtistNameRememberFn | None = None,
) -> tuple[list[Credit], AlbumRef | None, int | None, int | None, ReleaseType]:
    credits: list[Credit] = []
    album_ref: AlbumRef | None = None
    duration_ms: int | None = None
    year: int | None = None
    release_type: ReleaseType = "album"
    fallback_names: list[str] = []

    for run in runs:
        if not isinstance(run, dict):
            continue
        text = str(run.get("text") or "").strip()
        if not text:
            continue
        if duration_ms is None:
            d = _parse_duration_ms(text)
            if d is not None:
                duration_ms = d
                continue
        if year is None and _YEAR_RE.fullmatch(text):
            year = int(text)
            continue
        low = text.lower()
        if low in ("single", "ep", "álbum", "album"):
            release_type = _parse_release_type(low)
            continue

        bid, ptype = _extract_browse_info(run.get("navigationEndpoint"))
        if bid and ptype == "MUSIC_PAGE_TYPE_ARTIST":
            if remember_artist:
                remember_artist(bid, text)
            credits.append(Credit(name=text, artist=ArtistRef(provider=PROVIDER_ID, id=bid)))
            continue
        if bid and ptype == "MUSIC_PAGE_TYPE_ALBUM":
            if album_ref is None:
                album_ref = AlbumRef(provider=PROVIDER_ID, id=bid)
            continue
        if not _is_separator_or_meta_run(text):
            fallback_names.append(text)

    if not credits and fallback_names:
        raw_fallback = ", ".join(fallback_names).strip()
        parts = [p.strip() for p in re.split(r",\s*", raw_fallback) if p.strip()]
        if len(parts) == 1:
            name = parts[0]
            slug = _artist_slug(name)
            if remember_artist:
                remember_artist(slug, name)
            credits.append(Credit(name=name, artist=ArtistRef(provider=PROVIDER_ID, id=slug)))
        else:
            for name in parts:
                credits.append(Credit(name=name, artist=None))

    return credits, album_ref, duration_ms, year, release_type


def _build_client_payload(ctx: Ctx) -> dict[str, Any]:
    hl = "pt" if ctx.locale == "pt-BR" else "en"
    # InnerTube general endpoints require an ISO country code for `gl`; keep Global ('ZZ') neutral
    # instead of biasing pt-BR users in other countries to Brazil.
    gl = ctx.market if ctx.market != "ZZ" else "US"
    return {
        "client": {
            "clientName": "WEB_REMIX",
            "clientVersion": _CLIENT_VERSION,
            "hl": hl,
            "gl": gl,
        }
    }


def _build_headers(ctx: Ctx) -> dict[str, str]:
    lang = "pt-BR,pt;q=0.9,en-US;q=0.8" if ctx.locale == "pt-BR" else "en-US,en;q=0.9"
    return {
        "User-Agent": _USER_AGENT,
        "Accept-Language": lang,
        "Origin": "https://music.youtube.com",
        "Referer": "https://music.youtube.com/",
        "Content-Type": "application/json",
    }


_batch_client: ContextVar[httpx.AsyncClient | None] = ContextVar("music_batch_client", default=None)


@asynccontextmanager
async def verification_transport():
    """Reuse TLS connections within one verification batch, never across devices."""
    async def anonymous(request):
        request.headers.pop("cookie", None)

    timeout = httpx.Timeout(connect=3.0, read=8.0, write=3.0, pool=3.0)
    async with httpx.AsyncClient(timeout=timeout, trust_env=False, event_hooks={"request": [anonymous]}) as client:
        token = _batch_client.set(client)
        try:
            yield
        finally:
            _batch_client.reset(token)


async def _innertube_post(
    endpoint: str,
    body: dict[str, Any],
    ctx: Ctx,
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    payload = {"context": _build_client_payload(ctx), **body}
    headers = _build_headers(ctx)
    url = f"{_INNERTUBE_BASE}/{endpoint}?prettyPrint=false"
    if client is None:
        client = _batch_client.get()
    if client is not None:
        resp = await client.post(url, headers=headers, json=payload)
        resp.raise_for_status()
        data = resp.json()
        return data if isinstance(data, dict) else {}

    timeout = httpx.Timeout(connect=3.0, read=8.0, write=3.0, pool=3.0)
    async with httpx.AsyncClient(timeout=timeout, trust_env=False) as own_client:
        resp = await own_client.post(url, headers=headers, json=payload)
        resp.raise_for_status()
        data = resp.json()
        return data if isinstance(data, dict) else {}


def _parse_two_row_item(
    renderer: dict[str, Any],
    register_art: ArtRegisterFn,
    remember_artist: ArtistNameRememberFn | None = None,
) -> Item | None:
    title = _runs_text(renderer.get("title"))
    if not title:
        return None
    nav = renderer.get("navigationEndpoint")
    if not isinstance(nav, dict):
        title_runs = renderer.get("title", {}).get("runs") or []
        if title_runs and isinstance(title_runs[0], dict):
            nav = title_runs[0].get("navigationEndpoint")

    bid, ptype = _extract_browse_info(nav)
    vid, vtype = _extract_watch_info(nav)
    sub_runs = renderer.get("subtitle", {}).get("runs") or []
    credits, album_ref, duration_ms, year, rel_type = _extract_credits_and_album_from_runs(
        sub_runs, remember_artist
    )
    explicit = _extract_explicit(renderer)

    if bid and ptype == "MUSIC_PAGE_TYPE_ALBUM":
        art = _extract_best_thumb(renderer.get("thumbnailRenderer"), "cover", register_art)
        return Album(
            ref=AlbumRef(provider=PROVIDER_ID, id=bid),
            title=title,
            art=art,
            artists=credits,
            release_type=rel_type,
            year=year,
            explicit=explicit,
        )

    if bid and ptype == "MUSIC_PAGE_TYPE_PLAYLIST":
        art = _extract_best_thumb(renderer.get("thumbnailRenderer"), "cover", register_art)
        owner = credits[0].name if credits else None
        return Playlist(
            ref=PlaylistRef(provider=PROVIDER_ID, id=bid),
            title=title,
            art=art,
            owner_name=owner,
        )

    if bid and ptype == "MUSIC_PAGE_TYPE_ARTIST":
        art = _extract_best_thumb(renderer.get("thumbnailRenderer"), "portrait", register_art)
        if remember_artist:
            remember_artist(bid, title)
        return Artist(
            ref=ArtistRef(provider=PROVIDER_ID, id=bid),
            title=title,
            art=art,
        )

    if vid and _VIDEO_ID_RE.fullmatch(vid):
        verdict = classify_track_evidence(
            TrackEvidence(
                item_id=vid,
                has_artist_credit=bool(credits),
                video_type=vtype,
            )
        )
        if not verdict.publish or not verdict.resolved_id:
            return None
        art = _extract_best_thumb(renderer.get("thumbnailRenderer"), "cover", register_art)
        return Song(
            ref=SongRef(provider=PROVIDER_ID, id=verdict.resolved_id),
            title=title,
            art=art,
            artists=credits,
            album=album_ref,
            duration_ms=duration_ms,
            explicit=explicit,
            available=True,
            can_stream=True,
            can_save_offline=True,
            can_export=False,
        )

    return None


def _parse_responsive_list_item(
    renderer: dict[str, Any],
    register_art: ArtRegisterFn,
    remember_artist: ArtistNameRememberFn | None = None,
    *,
    force_official_release: bool = False,
    fallback_artists: list[Credit] | None = None,
    fallback_album: AlbumRef | None = None,
    fallback_art: Art | None = None,
) -> Item | None:
    flex_cols = renderer.get("flexColumns") or []
    fixed_cols = renderer.get("fixedColumns") or []
    if not flex_cols:
        return None

    col0_runs = (
        flex_cols[0]
        .get("musicResponsiveListItemFlexColumnRenderer", {})
        .get("text", {})
        .get("runs")
        or []
    )
    title = "".join(str(r.get("text") or "") for r in col0_runs if isinstance(r, dict)).strip()
    if not title:
        return None

    sub_runs: list[dict[str, Any]] = []
    for col in flex_cols[1:]:
        runs = (
            col.get("musicResponsiveListItemFlexColumnRenderer", {})
            .get("text", {})
            .get("runs")
            or []
        )
        sub_runs.extend(r for r in runs if isinstance(r, dict))
    for col in fixed_cols:
        runs = (
            col.get("musicResponsiveListItemFixedColumnRenderer", {})
            .get("text", {})
            .get("runs")
            or []
        )
        sub_runs.extend(r for r in runs if isinstance(r, dict))

    credits, album_ref, duration_ms, year, rel_type = _extract_credits_and_album_from_runs(
        sub_runs, remember_artist
    )
    if not credits and fallback_artists:
        credits = list(fallback_artists)
    if album_ref is None and fallback_album is not None:
        album_ref = fallback_album

    explicit = _extract_explicit(renderer)

    # Check browse target first (Artist / Album / Playlist row)
    nav = renderer.get("navigationEndpoint")
    bid, ptype = _extract_browse_info(nav)
    if bid and ptype == "MUSIC_PAGE_TYPE_ARTIST":
        art = _extract_best_thumb(renderer.get("thumbnail"), "portrait", register_art)
        if remember_artist:
            remember_artist(bid, title)
        return Artist(ref=ArtistRef(provider=PROVIDER_ID, id=bid), title=title, art=art)

    if bid and ptype == "MUSIC_PAGE_TYPE_ALBUM":
        art = _extract_best_thumb(renderer.get("thumbnail"), "cover", register_art)
        return Album(
            ref=AlbumRef(provider=PROVIDER_ID, id=bid),
            title=title,
            art=art,
            artists=credits,
            release_type=rel_type,
            year=year,
            explicit=explicit,
        )

    if bid and ptype == "MUSIC_PAGE_TYPE_PLAYLIST":
        art = _extract_best_thumb(renderer.get("thumbnail"), "cover", register_art)
        owner = credits[0].name if credits else None
        return Playlist(
            ref=PlaylistRef(provider=PROVIDER_ID, id=bid),
            title=title,
            art=art,
            owner_name=owner,
        )

    # Otherwise check Song play endpoint (overlay -> col0 -> playlistItemData)
    overlay_ep = (
        renderer.get("overlay", {})
        .get("musicItemThumbnailOverlayRenderer", {})
        .get("content", {})
        .get("musicPlayButtonRenderer", {})
        .get("playNavigationEndpoint")
    )
    vid, vtype = _extract_watch_info(overlay_ep)
    if not vid and col0_runs and isinstance(col0_runs[0], dict):
        vid, vtype = _extract_watch_info(col0_runs[0].get("navigationEndpoint"))
    if not vid:
        p_data = renderer.get("playlistItemData")
        if isinstance(p_data, dict):
            cand = str(p_data.get("videoId") or "").strip()
            if _VIDEO_ID_RE.fullmatch(cand):
                vid = cand

    if not vid or not _VIDEO_ID_RE.fullmatch(vid):
        return None

    verdict = classify_track_evidence(
        TrackEvidence(
            item_id=vid,
            has_artist_credit=bool(credits),
            video_type=vtype,
            from_official_release=force_official_release,
        )
    )
    if not verdict.publish or not verdict.resolved_id:
        return None

    art = _extract_best_thumb(renderer.get("thumbnail"), "cover", register_art) or fallback_art
    song = Song(
        ref=SongRef(provider=PROVIDER_ID, id=verdict.resolved_id),
        title=title,
        art=art,
        artists=credits,
        album=album_ref,
        duration_ms=duration_ms,
        explicit=explicit,
        available=True,
        can_stream=True,
        can_save_offline=True,
        can_export=False,
    )
    if vtype == "MUSIC_VIDEO_TYPE_ATV" and verdict.resolved_id == vid:
        song._source_audio_type = vtype
    return song


def _parse_section_shelves(
    sections: list[dict[str, Any]],
    register_art: ArtRegisterFn,
    remember_artist: ArtistNameRememberFn | None = None,
    *,
    skip_mood_buttons: bool = True,
) -> list[Shelf]:
    shelves: list[Shelf] = []
    for idx, sec in enumerate(sections):
        if not isinstance(sec, dict):
            continue
        if "musicCarouselShelfRenderer" in sec:
            rend = sec["musicCarouselShelfRenderer"]
            hdr = rend.get("header", {}).get("musicCarouselShelfBasicHeaderRenderer", {})
            title = _runs_text(hdr.get("title"))
            eyebrow = _runs_text(hdr.get("strapline")) or None
            raw_items = rend.get("contents") or []
        elif "musicShelfRenderer" in sec:
            rend = sec["musicShelfRenderer"]
            title = _runs_text(rend.get("title"))
            eyebrow = None
            raw_items = rend.get("contents") or []
        else:
            continue

        if not title or not raw_items:
            continue

        items: list[Item] = []
        seen: set[tuple[str, str, str]] = set()
        for raw in raw_items:
            if not isinstance(raw, dict):
                continue
            parsed: Item | None = None
            if "musicTwoRowItemRenderer" in raw:
                parsed = _parse_two_row_item(raw["musicTwoRowItemRenderer"], register_art, remember_artist)
            elif "musicResponsiveListItemRenderer" in raw:
                parsed = _parse_responsive_list_item(
                    raw["musicResponsiveListItemRenderer"], register_art, remember_artist
                )
            elif skip_mood_buttons and "musicNavigationButtonRenderer" in raw:
                continue
            if parsed is not None:
                key = parsed.ref.key()
                if key not in seen:
                    seen.add(key)
                    items.append(parsed)

        if items:
            shelves.append(
                Shelf(
                    id=_shelf_slug(title, idx),
                    title=title,
                    eyebrow=eyebrow,
                    items=items[:20],
                    has_more=len(items) > 20,
                )
            )
    return shelves


def _extract_single_column_sections(payload: dict[str, Any]) -> list[dict[str, Any]]:
    tabs = (
        payload.get("contents", {})
        .get("singleColumnBrowseResultsRenderer", {})
        .get("tabs")
        or []
    )
    if not tabs or not isinstance(tabs[0], dict):
        return []
    return (
        tabs[0]
        .get("tabRenderer", {})
        .get("content", {})
        .get("sectionListRenderer", {})
        .get("contents")
        or []
    )


async def fetch_innertube_home(
    ctx: Ctx,
    register_art: ArtRegisterFn,
    remember_artist: ArtistNameRememberFn | None = None,
) -> list[Shelf]:
    timeout = httpx.Timeout(connect=3.0, read=8.0, write=3.0, pool=3.0)
    loop = asyncio.get_running_loop()
    retry_deadline = loop.time() + 9.0
    body = {"browseId": "FEmusic_home"}
    async with httpx.AsyncClient(timeout=timeout, trust_env=False) as client:
        try:
            data = await _innertube_post("browse", body, ctx, client=client)
        except (httpx.NetworkError, httpx.TimeoutException, httpx.RemoteProtocolError, httpx.HTTPStatusError) as exc:
            if isinstance(exc, httpx.HTTPStatusError) and (
                exc.response.status_code not in (502, 503, 504) or "retry-after" in exc.response.headers
            ):
                raise
            if loop.time() + 0.25 >= retry_deadline:
                raise
            async with asyncio.timeout_at(retry_deadline):
                await asyncio.sleep(0.25)
                data = await _innertube_post("browse", body, ctx, client=client)
        shelves = _parse_section_shelves(
            _extract_single_column_sections(data), register_art, remember_artist
        )
        # Anonymous Home often returns 1-2 shelves; enrich with New Releases & Trending from Explore
        if len(shelves) < 3:
            try:
                exp_data = await _innertube_post(
                    "browse", {"browseId": "FEmusic_explore"}, ctx, client=client
                )
                exp_shelves = _parse_section_shelves(
                    _extract_single_column_sections(exp_data), register_art, remember_artist
                )
                existing_titles = {s.title.casefold() for s in shelves}
                for sh in exp_shelves:
                    if sh.title.casefold() not in existing_titles:
                        shelves.append(sh)
                        existing_titles.add(sh.title.casefold())
            except Exception:
                pass
        return shelves


async def fetch_innertube_explore(
    ctx: Ctx,
    register_art: ArtRegisterFn,
    remember_artist: ArtistNameRememberFn | None = None,
) -> list[Shelf]:
    data = await _innertube_post("browse", {"browseId": "FEmusic_explore"}, ctx)
    return _parse_section_shelves(
        _extract_single_column_sections(data), register_art, remember_artist
    )


async def fetch_innertube_new_releases(
    ctx: Ctx,
    limit: int,
    register_art: ArtRegisterFn,
    remember_artist: ArtistNameRememberFn | None = None,
) -> list[Item]:
    """Fetch real global/market New Releases albums & singles (FEmusic_new_releases_albums)."""
    data = await _innertube_post("browse", {"browseId": "FEmusic_new_releases_albums"}, ctx)
    sections = _extract_single_column_sections(data)
    items: list[Item] = []
    seen: set[tuple[str, str, str]] = set()
    for sec in sections:
        if not isinstance(sec, dict):
            continue
        raw_list = []
        if "gridRenderer" in sec:
            raw_list = sec["gridRenderer"].get("items") or []
        elif "musicCarouselShelfRenderer" in sec:
            raw_list = sec["musicCarouselShelfRenderer"].get("contents") or []
        for raw in raw_list:
            if not isinstance(raw, dict):
                continue
            parsed: Item | None = None
            if "musicTwoRowItemRenderer" in raw:
                parsed = _parse_two_row_item(raw["musicTwoRowItemRenderer"], register_art, remember_artist)
            elif "musicResponsiveListItemRenderer" in raw:
                parsed = _parse_responsive_list_item(
                    raw["musicResponsiveListItemRenderer"], register_art, remember_artist
                )
            if parsed is not None and parsed.ref.key() not in seen:
                seen.add(parsed.ref.key())
                items.append(parsed)
                if len(items) >= limit:
                    return items
    return items


_CHART_AUDIO_UNCONFIRMED_REASON = "chart_audio_version_unconfirmed"
_CHARTS_SKIP_VIDEO_TYPES = frozenset({
    "MUSIC_VIDEO_TYPE_SHORT",
    "MUSIC_VIDEO_TYPE_PODCAST_EPISODE",
})
_CHARTS_FETCH_BUDGET_S = 9.0
_CHARTS_AUX_REQ_TIMEOUT_S = 2.5
_CHARTS_RESOLVE_CONCURRENCY = 3


def _nested_get(obj: Any, *keys: str) -> Any:
    cur: Any = obj
    for key in keys:
        if not isinstance(cur, dict):
            return None
        cur = cur.get(key)
    return cur


def _find_first_dict_by_key(node: Any, target_key: str) -> dict[str, Any] | None:
    if isinstance(node, dict):
        val = node.get(target_key)
        if isinstance(val, dict):
            return val
        for child in node.values():
            found = _find_first_dict_by_key(child, target_key)
            if found is not None:
                return found
    elif isinstance(node, list):
        for item in node:
            found = _find_first_dict_by_key(item, target_key)
            if found is not None:
                return found
    return None


def _extract_chart_market_label(
    charts_data: dict[str, Any],
    sections: list[dict[str, Any]],
    market: str,
) -> str:
    if sections:
        btn = _find_first_dict_by_key(sections[0], "musicSortFilterButtonRenderer")
        if btn is not None:
            label = _runs_text(btn.get("title"))
            if label:
                return label
    tabs = _nested_get(charts_data, "contents", "singleColumnBrowseResultsRenderer", "tabs")
    if isinstance(tabs, list) and tabs and isinstance(tabs[0], dict):
        sec_hdr = _nested_get(tabs[0], "tabRenderer", "content", "sectionListRenderer", "header")
        btn = _find_first_dict_by_key(sec_hdr, "musicSortFilterButtonRenderer")
        if btn is not None:
            label = _runs_text(btn.get("title"))
            if label:
                return label
    return "Global" if market == "ZZ" else market


def _is_song_charts_shelf(title: str) -> bool:
    low = (title or "").strip().casefold()
    if "video" in low or "vídeo" in low:
        return False
    return (
        ("song" in low or "música" in low or "musica" in low)
        and ("chart" in low or "parada" in low or "top" in low or "principais" in low)
    )


def _is_video_charts_shelf(title: str) -> bool:
    low = (title or "").strip().casefold()
    return ("video" in low or "vídeo" in low) and ("chart" in low or "parada" in low)


def _extract_chart_playlist_candidate(raw: dict[str, Any]) -> tuple[str, str] | None:
    if not isinstance(raw, dict):
        return None
    if isinstance(raw.get("musicTwoRowItemRenderer"), dict):
        rend = raw["musicTwoRowItemRenderer"]
        title = _runs_text(rend.get("title"))
        nav = rend.get("navigationEndpoint")
        if not isinstance(nav, dict):
            title_runs = _nested_get(rend, "title", "runs")
            if isinstance(title_runs, list) and title_runs and isinstance(title_runs[0], dict):
                nav = title_runs[0].get("navigationEndpoint")
        bid, ptype = _extract_browse_info(nav)
        if title and bid and (ptype == "MUSIC_PAGE_TYPE_PLAYLIST" or bid.startswith(("VL", "OLAK5uy_", "PL"))):
            return bid, title
    elif isinstance(raw.get("musicResponsiveListItemRenderer"), dict):
        rend = raw["musicResponsiveListItemRenderer"]
        flex_cols = rend.get("flexColumns")
        title = ""
        if isinstance(flex_cols, list) and flex_cols and isinstance(flex_cols[0], dict):
            title = _runs_text(_nested_get(flex_cols[0], "musicResponsiveListItemFlexColumnRenderer", "text"))
        bid, ptype = _extract_browse_info(rend.get("navigationEndpoint"))
        if title and bid and (ptype == "MUSIC_PAGE_TYPE_PLAYLIST" or bid.startswith(("VL", "OLAK5uy_", "PL"))):
            return bid, title
    return None


def _select_official_chart_playlist(sections: list[dict[str, Any]]) -> tuple[str, str, ChartCadence] | None:
    song_candidates: list[tuple[str, str]] = []
    video_candidates: list[tuple[str, str]] = []
    for sec in sections:
        if not isinstance(sec, dict):
            continue
        if isinstance(sec.get("musicCarouselShelfRenderer"), dict):
            rend = sec["musicCarouselShelfRenderer"]
            hdr_title = _nested_get(rend, "header", "musicCarouselShelfBasicHeaderRenderer", "title")
            title = _runs_text(hdr_title)
            raw_items = rend.get("contents")
        elif isinstance(sec.get("musicShelfRenderer"), dict):
            rend = sec["musicShelfRenderer"]
            title = _runs_text(rend.get("title"))
            raw_items = rend.get("contents")
        else:
            continue

        if not isinstance(raw_items, list):
            continue

        target: list[tuple[str, str]] | None = None
        if _is_song_charts_shelf(title):
            target = song_candidates
        elif _is_video_charts_shelf(title):
            target = video_candidates
        if target is None:
            continue

        for raw in raw_items:
            cand = _extract_chart_playlist_candidate(raw)
            if cand is not None:
                target.append(cand)

    # Audio-first: prefer official Top Songs charts (far higher ATV playable ratio)
    # and only fall back to Video Charts when no song chart shelf is present.
    candidates = song_candidates or video_candidates
    if not candidates:
        return None

    # Priority 1: Trending 20 / Top Songs (intraday/daily)
    for bid, title in candidates:
        low = title.casefold()
        if "OLAK5uy_" in bid or "trending" in low or "em alta" in low:
            return bid, title, "intraday"

    # Priority 2: Daily Top Songs / Music Videos (daily)
    for bid, title in candidates:
        low = title.casefold()
        if "daily" in low or "último dia" in low or "ultimo dia" in low or "diári" in low or "diari" in low:
            return bid, title, "daily"

    # Fallback within selected chart shelf: first official chart playlist
    bid, title = candidates[0]
    return bid, title, "daily"


def _extract_chart_playlist_rows(
    payload: dict[str, Any],
    limit: int,
    register_art: ArtRegisterFn,
    remember_artist: ArtistNameRememberFn | None = None,
) -> list[_RawPlaylistRow]:
    """Extract raw ranked rows from an official YouTube Charts playlist, preserving 1-based rank."""
    effective_limit = max(1, int(limit))
    secondary_secs = _nested_get(
        payload,
        "contents",
        "twoColumnBrowseResultsRenderer",
        "secondaryContents",
        "sectionListRenderer",
        "contents",
    )
    candidate_secs = (
        secondary_secs
        if isinstance(secondary_secs, list) and secondary_secs
        else _extract_single_column_sections(payload)
    )

    raw_rows: list[dict[str, Any]] = []
    for sec in candidate_secs:
        if isinstance(sec, dict) and isinstance(sec.get("musicPlaylistShelfRenderer"), dict):
            contents = sec["musicPlaylistShelfRenderer"].get("contents")
            if isinstance(contents, list):
                raw_rows.extend(r for r in contents if isinstance(r, dict))

    parsed_rows: list[_RawPlaylistRow] = []
    rank = 0

    for raw in raw_rows:
        rend = raw.get("musicResponsiveListItemRenderer")
        if not isinstance(rend, dict):
            continue
        rank += 1

        flex_cols = rend.get("flexColumns")
        fixed_cols = rend.get("fixedColumns")
        if not isinstance(flex_cols, list) or not flex_cols or not isinstance(flex_cols[0], dict):
            continue

        col0_runs = _nested_get(
            flex_cols[0],
            "musicResponsiveListItemFlexColumnRenderer",
            "text",
            "runs",
        )
        if not isinstance(col0_runs, list):
            continue
        title = "".join(str(r.get("text") or "") for r in col0_runs if isinstance(r, dict)).strip()
        if not title:
            continue

        vid, vtype, watch_pl = _extract_playlist_item_watch_fields(rend, col0_runs)
        vid = (vid or "").strip()
        if vtype in _CHARTS_SKIP_VIDEO_TYPES:
            continue

        sub_runs: list[dict[str, Any]] = []
        for col in flex_cols[1:]:
            if not isinstance(col, dict):
                continue
            runs = _nested_get(col, "musicResponsiveListItemFlexColumnRenderer", "text", "runs")
            if isinstance(runs, list):
                sub_runs.extend(r for r in runs if isinstance(r, dict))
        if isinstance(fixed_cols, list):
            for col in fixed_cols:
                if not isinstance(col, dict):
                    continue
                runs = _nested_get(col, "musicResponsiveListItemFixedColumnRenderer", "text", "runs")
                if isinstance(runs, list):
                    sub_runs.extend(r for r in runs if isinstance(r, dict))

        credits, album_ref, duration_ms, _, _ = _extract_credits_and_album_from_runs(
            sub_runs, remember_artist
        )
        album_title = _extract_album_title_from_runs(sub_runs)
        explicit = _extract_explicit(rend)
        art = _extract_best_thumb(rend.get("thumbnail"), "cover", register_art)

        parsed_rows.append(
            _RawPlaylistRow(
                position=rank,
                title=title,
                credits=credits,
                album_ref=album_ref,
                art=art,
                duration_ms=duration_ms,
                explicit=explicit,
                vid=vid,
                vtype=vtype,
                watch_playlist_id=watch_pl,
                eid=None,
                album_title=album_title,
            )
        )
        if len(parsed_rows) >= effective_limit:
            break

    return parsed_rows


def _classify_chart_rows(
    parsed_rows: Sequence[_RawPlaylistRow],
    *,
    chart_id: str,
    vtype_map: dict[str, str],
    counterpart_map: dict[str, _PlaylistCounterpartInfo],
    atv_meta_map: dict[str, _PlaylistCounterpartInfo],
    atv_to_omv_map: dict[str, tuple[str, int | None]] | None = None,
) -> list[Song]:
    """Classify each chart row via classify_track_evidence while preserving original chart_rank."""
    songs: list[Song] = []
    seen_resolved_ids: set[str] = set()
    seen_fallback_keys: set[str] = set()

    for row in parsed_rows:
        eff_vtype = row.vtype
        cp_info = counterpart_map.get(row.vid) if row.vid else None
        confirmed_vtype = vtype_map.get(row.vid) if row.vid else None
        eff_credits = list(row.credits)
        eff_duration_ms = row.duration_ms
        eff_album_ref = row.album_ref
        eff_art = row.art
        cp_audio_id: str | None = None
        cp_verified = False

        if eff_vtype == "MUSIC_VIDEO_TYPE_OMV":
            if cp_info is not None and cp_info.atv_vid != row.vid and cp_info.credits:
                cp_audio_id = cp_info.atv_vid
                cp_verified = True
                if not eff_credits:
                    eff_credits = list(cp_info.credits)
        elif eff_vtype is None:
            if confirmed_vtype == "MUSIC_VIDEO_TYPE_ATV":
                eff_vtype = "MUSIC_VIDEO_TYPE_ATV"
                atv_meta = atv_meta_map.get(row.vid)
                if atv_meta is not None:
                    if not eff_credits and atv_meta.credits:
                        eff_credits = list(atv_meta.credits)
                    if eff_duration_ms is None and atv_meta.duration_ms is not None:
                        eff_duration_ms = atv_meta.duration_ms
                    if eff_album_ref is None and atv_meta.album_ref is not None:
                        eff_album_ref = atv_meta.album_ref
                    if eff_art is None and atv_meta.art is not None:
                        eff_art = atv_meta.art
            elif confirmed_vtype in _CHARTS_SKIP_VIDEO_TYPES:
                continue
            elif confirmed_vtype in _PLAYLIST_EXCLUDED_VTYPES:
                eff_vtype = confirmed_vtype
            elif cp_info is not None and cp_info.atv_vid != row.vid and cp_info.credits:
                eff_vtype = "MUSIC_VIDEO_TYPE_OMV"
                cp_audio_id = cp_info.atv_vid
                cp_verified = True
                if not eff_credits:
                    eff_credits = list(cp_info.credits)
            elif confirmed_vtype is not None:
                eff_vtype = confirmed_vtype

        is_user_video = eff_vtype in ("MUSIC_VIDEO_TYPE_UGC", "MUSIC_VIDEO_TYPE_PODCAST_EPISODE")
        is_short = eff_vtype == "MUSIC_VIDEO_TYPE_SHORT"
        is_video_live = eff_vtype == "MUSIC_VIDEO_TYPE_LIVE"

        verdict = classify_track_evidence(
            TrackEvidence(
                item_id=row.vid,
                has_artist_credit=bool(eff_credits),
                video_type=eff_vtype,
                is_user_video=is_user_video,
                is_short=is_short,
                is_video_live=is_video_live,
                counterpart_audio_id=cp_audio_id,
                counterpart_verified=cp_verified,
            )
        )

        if verdict.publish and verdict.resolved_id and _VIDEO_ID_RE.fullmatch(verdict.resolved_id):
            resolved_id = verdict.resolved_id
            if resolved_id in seen_resolved_ids:
                continue
            seen_resolved_ids.add(resolved_id)
            if row.vid:
                seen_fallback_keys.add(row.vid)

            resolved_cp = cp_info if cp_verified else None
            if resolved_cp is not None and resolved_id == resolved_cp.atv_vid:
                song_duration_ms = (
                    resolved_cp.duration_ms if resolved_cp.duration_ms is not None else eff_duration_ms
                )
                song_album = eff_album_ref or resolved_cp.album_ref
                song_art = eff_art or resolved_cp.art
                paired_video_id = row.vid if row.vid != resolved_id and _VIDEO_ID_RE.fullmatch(row.vid) else None
                paired_video_dur = row.duration_ms if paired_video_id else None
            else:
                song_duration_ms = eff_duration_ms
                song_album = eff_album_ref
                song_art = eff_art
                rev_omv = atv_to_omv_map.get(resolved_id) if atv_to_omv_map else None
                paired_video_id = rev_omv[0] if rev_omv and _VIDEO_ID_RE.fullmatch(rev_omv[0]) else None
                paired_video_dur = rev_omv[1] if rev_omv and paired_video_id else None

            songs.append(
                Song(
                    ref=SongRef(provider=PROVIDER_ID, id=resolved_id),
                    title=row.title,
                    art=song_art,
                    artists=eff_credits,
                    album=song_album,
                    duration_ms=song_duration_ms,
                    explicit=row.explicit,
                    chart_rank=row.position,
                    media_kind="audio",
                    video_id=paired_video_id,
                    video_duration_ms=paired_video_dur,
                    available=True,
                    can_stream=True,
                    can_save_offline=True,
                    can_export=False,
                )
            )
            continue

        # Charts-only P5: Official OMV-only tracks (with verified artist credit & 11-char ID)
        # stay playable as `media_kind="music_video"` so users can watch or listen (and optionally
        # save audio offline manually). Home recommendations filter these out to remain audio-first.
        if (
            eff_vtype == "MUSIC_VIDEO_TYPE_OMV"
            and row.vid
            and _VIDEO_ID_RE.fullmatch(row.vid)
            and bool(eff_credits)
        ):
            if row.vid in seen_resolved_ids:
                continue
            seen_resolved_ids.add(row.vid)
            seen_fallback_keys.add(row.vid)
            songs.append(
                Song(
                    ref=SongRef(provider=PROVIDER_ID, id=row.vid),
                    title=row.title,
                    art=eff_art,
                    artists=eff_credits,
                    album=eff_album_ref,
                    duration_ms=eff_duration_ms,
                    explicit=row.explicit,
                    chart_rank=row.position,
                    media_kind="music_video",
                    video_id=row.vid,
                    video_duration_ms=eff_duration_ms,
                    available=True,
                    can_stream=True,
                    can_save_offline=True,
                    can_export=False,
                )
            )
            continue

        dedup_key = row.vid if row.vid else (normalize_text(row.title) or row.title.casefold())
        if dedup_key in seen_fallback_keys or (row.vid and row.vid in seen_resolved_ids):
            continue
        seen_fallback_keys.add(dedup_key)

        hash_input = f"{chart_id}|{row.position}|{row.vid}|{row.title}"
        hash12 = hashlib.sha256(hash_input.encode("utf-8")).hexdigest()[:12]
        unavail_id = f"unavail_chart_{hash12}"
        reason = (
            _ALBUM_AUDIO_UNAVAILABLE_REASON
            if eff_vtype == "MUSIC_VIDEO_TYPE_OMV"
            else _CHART_AUDIO_UNCONFIRMED_REASON
        )

        songs.append(
            Song(
                ref=SongRef(provider=PROVIDER_ID, id=unavail_id),
                title=row.title,
                art=eff_art,
                artists=eff_credits,
                album=eff_album_ref,
                duration_ms=None,
                explicit=row.explicit,
                chart_rank=row.position,
                available=False,
                unavailable_reason=reason,
                can_stream=False,
                can_save_offline=False,
                can_export=False,
            )
        )

    return songs


async def fetch_innertube_charts(
    ctx: Ctx,
    limit: int,
    register_art: ArtRegisterFn,
    remember_artist: ArtistNameRememberFn | None = None,
) -> tuple[list[Item], ChartMeta | None]:
    """Fetch official ranked YouTube Charts playlist and strictly verify audio per track."""
    effective_limit = max(1, int(limit))
    deadline = time.monotonic() + _CHARTS_FETCH_BUDGET_S
    timeout = httpx.Timeout(connect=3.0, read=4.5, write=3.0, pool=3.0)

    async with httpx.AsyncClient(timeout=timeout, trust_env=False) as client:
        charts_data = await _innertube_post(
            "browse",
            {
                "browseId": "FEmusic_charts",
                "formData": {"selectedValues": [ctx.market]},
            },
            ctx,
            client=client,
        )
        sections = _extract_single_column_sections(charts_data)
        market_label = _extract_chart_market_label(charts_data, sections, ctx.market)
        selected = _select_official_chart_playlist(sections)
        if selected is None:
            return [], None

        playlist_bid, playlist_title, cadence = selected
        playlist_data = await _innertube_post(
            "browse",
            {"browseId": playlist_bid},
            ctx,
            client=client,
        )

        # Step A: extract raw chart rows preserving original 1..N rank
        parsed_rows = _extract_chart_playlist_rows(
            playlist_data,
            effective_limit,
            register_art,
            remember_artist,
        )
        if not parsed_rows:
            return [], None

        # Step B: confirm official ATV recordings reusing strict be471de helpers
        vtype_map: dict[str, str] = {}
        counterpart_map: dict[str, _PlaylistCounterpartInfo] = {}
        atv_meta_map: dict[str, _PlaylistCounterpartInfo] = {}
        atv_to_omv_map: dict[str, tuple[str, int | None]] = {}

        candidate_vids: list[str] = []
        candidate_vid_set: set[str] = set()
        first_watch_pl: str | None = None
        for row in parsed_rows:
            if first_watch_pl is None and row.watch_playlist_id:
                first_watch_pl = row.watch_playlist_id
            if (
                _VIDEO_ID_RE.fullmatch(row.vid)
                and row.vtype in (None, "MUSIC_VIDEO_TYPE_OMV")
                and row.vid not in candidate_vid_set
            ):
                candidate_vid_set.add(row.vid)
                candidate_vids.append(row.vid)

        # B.2: single `next` call for the chart playlist to collect official InnerTube ATV counterparts
        remaining = deadline - time.monotonic()
        if candidate_vids and remaining > 0.25:
            primary_pl_id = (first_watch_pl or playlist_bid).removeprefix("VL")
            if primary_pl_id:
                try:
                    next_data = await asyncio.wait_for(
                        _innertube_post(
                            "next",
                            {
                                "playlistId": primary_pl_id,
                                "videoId": candidate_vids[0],
                                "enablePersistentPlaylistPanel": True,
                                "isAudioOnly": True,
                            },
                            ctx,
                            client=client,
                        ),
                        timeout=min(_CHARTS_AUX_REQ_TIMEOUT_S, remaining),
                    )
                    q_rows, _ = _extract_next_panel_items_and_token(next_data)
                    if q_rows:
                        _index_playlist_next_rows(
                            q_rows,
                            register_art,
                            remember_artist,
                            vtype_map=vtype_map,
                            counterpart_map=counterpart_map,
                            atv_meta_map=atv_meta_map,
                            atv_to_omv_map=atv_to_omv_map,
                        )
                except Exception:
                    pass

        # B.3: bounded strict `songs` search fallback for unresolved OMV rows
        max_searches = min(effective_limit, 10)
        pending_queries: list[tuple[str, str]] = []
        seen_query_keys: set[str] = set()
        unresolved_omv_rows: list[tuple[_RawPlaylistRow, str]] = []
        for row in parsed_rows:
            if not _VIDEO_ID_RE.fullmatch(row.vid) or row.vid in counterpart_map:
                continue
            is_omv = (
                row.vtype == "MUSIC_VIDEO_TYPE_OMV"
                or vtype_map.get(row.vid) == "MUSIC_VIDEO_TYPE_OMV"
            )
            if not is_omv or not row.credits or not (row.title or "").strip():
                continue
            q_key = _playlist_search_query_key(row.title, row.credits, row.album_title)
            if q_key is None:
                continue
            unresolved_omv_rows.append((row, q_key))
            if q_key not in seen_query_keys and len(pending_queries) < max_searches:
                search_q = _playlist_search_query(row.title, row.credits, row.album_title)
                if search_q:
                    seen_query_keys.add(q_key)
                    pending_queries.append((q_key, search_q))

        search_results_cache: dict[str, list[Song]] = {}
        if pending_queries and (deadline - time.monotonic()) > 0.25:
            sem = asyncio.Semaphore(_CHARTS_RESOLVE_CONCURRENCY)

            async def _run_search(q_key: str, search_q: str) -> None:
                async with sem:
                    rem = deadline - time.monotonic()
                    if rem <= 0.25:
                        return
                    try:
                        if getattr(fetch_innertube_search, "_accepts_client", False):
                            coro = fetch_innertube_search(
                                ctx,
                                search_q,
                                "songs",
                                8,
                                register_art,
                                remember_artist,
                                client=client,
                            )
                        else:
                            coro = fetch_innertube_search(
                                ctx,
                                search_q,
                                "songs",
                                8,
                                register_art,
                                remember_artist,
                            )
                        search_items = await asyncio.wait_for(
                            coro,
                            timeout=min(_CHARTS_AUX_REQ_TIMEOUT_S, rem),
                        )
                    except Exception:
                        return
                    search_results_cache[q_key] = [
                        item
                        for item in search_items
                        if isinstance(item, Song) and _VIDEO_ID_RE.fullmatch(item.ref.id)
                    ]

            await asyncio.gather(*(_run_search(qk, sq) for qk, sq in pending_queries))

            for row, q_key in unresolved_omv_rows:
                if row.vid in counterpart_map or q_key not in search_results_cache:
                    continue
                matched_cp = _resolve_playlist_row_from_search_items(
                    row,
                    row.credits,
                    search_results_cache[q_key],
                )
                if matched_cp is not None and matched_cp.atv_vid != row.vid and matched_cp.credits:
                    counterpart_map[row.vid] = matched_cp

    # Step C: classify every row strictly via classify_track_evidence
    songs = _classify_chart_rows(
        parsed_rows,
        chart_id=playlist_bid,
        vtype_map=vtype_map,
        counterpart_map=counterpart_map,
        atv_meta_map=atv_meta_map,
        atv_to_omv_map=atv_to_omv_map,
    )
    if not songs:
        return [], None

    meta = ChartMeta(
        source_id="youtube_music_charts",
        source_label="YouTube Charts",
        chart_id=playlist_bid,
        chart_title=playlist_title,
        market=ctx.market,
        market_label=market_label,
        cadence=cadence,
    )
    items: list[Item] = list(songs[:effective_limit])
    return items, meta


def _parse_search_payload(
    payload: dict[str, Any],
    register_art: ArtRegisterFn,
    remember_artist: ArtistNameRememberFn | None = None,
) -> list[Item]:
    tabs = (
        payload.get("contents", {})
        .get("tabbedSearchResultsRenderer", {})
        .get("tabs")
        or []
    )
    if not tabs or not isinstance(tabs[0], dict):
        return []
    sections = (
        tabs[0]
        .get("tabRenderer", {})
        .get("content", {})
        .get("sectionListRenderer", {})
        .get("contents")
        or []
    )

    out: list[Item] = []
    seen: set[tuple[str, str, str]] = set()

    def _add(item: Item | None) -> None:
        if item is None:
            return
        k = item.ref.key()
        if k not in seen:
            seen.add(k)
            out.append(item)

    for sec in sections:
        if not isinstance(sec, dict):
            continue
        if "musicCardShelfRenderer" in sec:
            card = sec["musicCardShelfRenderer"]
            title_runs = card.get("title", {}).get("runs") or []
            title = _runs_text(card.get("title"))
            nav = title_runs[0].get("navigationEndpoint") if title_runs and isinstance(title_runs[0], dict) else None
            bid, ptype = _extract_browse_info(nav)
            vid, vtype = _extract_watch_info(nav)
            sub_runs = card.get("subtitle", {}).get("runs") or []
            credits, album_ref, duration_ms, year, rel_type = _extract_credits_and_album_from_runs(
                sub_runs, remember_artist
            )
            if title and bid and ptype == "MUSIC_PAGE_TYPE_ARTIST":
                art = _extract_best_thumb(card.get("thumbnail"), "portrait", register_art)
                if remember_artist:
                    remember_artist(bid, title)
                _add(Artist(ref=ArtistRef(provider=PROVIDER_ID, id=bid), title=title, art=art))
            elif title and bid and ptype == "MUSIC_PAGE_TYPE_ALBUM":
                art = _extract_best_thumb(card.get("thumbnail"), "cover", register_art)
                _add(
                    Album(
                        ref=AlbumRef(provider=PROVIDER_ID, id=bid),
                        title=title,
                        art=art,
                        artists=credits,
                        release_type=rel_type,
                        year=year,
                    )
                )
            elif title and bid and ptype == "MUSIC_PAGE_TYPE_PLAYLIST":
                art = _extract_best_thumb(card.get("thumbnail"), "cover", register_art)
                _add(Playlist(ref=PlaylistRef(provider=PROVIDER_ID, id=bid), title=title, art=art))
            elif title and vid and _VIDEO_ID_RE.fullmatch(vid):
                verdict = classify_track_evidence(
                    TrackEvidence(item_id=vid, has_artist_credit=bool(credits), video_type=vtype)
                )
                if verdict.publish and verdict.resolved_id:
                    art = _extract_best_thumb(card.get("thumbnail"), "cover", register_art)
                    song = Song(
                        ref=SongRef(provider=PROVIDER_ID, id=verdict.resolved_id),
                        title=title,
                        art=art,
                        artists=credits,
                        album=album_ref,
                        duration_ms=duration_ms,
                        available=True,
                        can_stream=True,
                        can_save_offline=True,
                        can_export=False,
                    )
                    if vtype == "MUSIC_VIDEO_TYPE_ATV" and verdict.resolved_id == vid:
                        song._source_audio_type = vtype
                    _add(song)
            for sub_it in card.get("contents") or []:
                if isinstance(sub_it, dict) and "musicResponsiveListItemRenderer" in sub_it:
                    _add(
                        _parse_responsive_list_item(
                            sub_it["musicResponsiveListItemRenderer"], register_art, remember_artist
                        )
                    )
        elif "musicShelfRenderer" in sec:
            for raw in sec["musicShelfRenderer"].get("contents") or []:
                if isinstance(raw, dict) and "musicResponsiveListItemRenderer" in raw:
                    _add(
                        _parse_responsive_list_item(
                            raw["musicResponsiveListItemRenderer"], register_art, remember_artist
                        )
                    )
    return out


async def fetch_innertube_search(
    ctx: Ctx,
    query: str,
    filter_kind: str,
    limit: int,
    register_art: ArtRegisterFn,
    remember_artist: ArtistNameRememberFn | None = None,
    *,
    client: httpx.AsyncClient | None = None,
) -> list[Item]:
    async def _run_search(active_client: httpx.AsyncClient) -> list[Item]:
        if filter_kind in _SEARCH_PARAMS:
            data = await _innertube_post(
                "search",
                {"query": query, "params": _SEARCH_PARAMS[filter_kind]},
                ctx,
                client=active_client,
            )
            return _parse_search_payload(data, register_art, remember_artist)[:limit]

        # filter == "all": fetch top-result card + songs + albums + artists + playlists in parallel
        reqs = [
            _innertube_post("search", {"query": query}, ctx, client=active_client),
            _innertube_post("search", {"query": query, "params": _SEARCH_PARAMS["songs"]}, ctx, client=active_client),
            _innertube_post("search", {"query": query, "params": _SEARCH_PARAMS["albums"]}, ctx, client=active_client),
            _innertube_post("search", {"query": query, "params": _SEARCH_PARAMS["artists"]}, ctx, client=active_client),
            _innertube_post("search", {"query": query, "params": _SEARCH_PARAMS["playlists"]}, ctx, client=active_client),
        ]
        results = await asyncio.gather(*reqs, return_exceptions=True)

        first_result = results[0]
        if isinstance(first_result, Exception) and all(isinstance(result, Exception) for result in results):
            raise first_result

        merged: list[Item] = []
        seen: set[tuple[str, str, str]] = set()
        caps = (4, 8, 5, 4, 4)
        for res, cap in zip(results, caps):
            if isinstance(res, Exception) or not isinstance(res, dict):
                continue
            parsed = _parse_search_payload(res, register_art, remember_artist)
            added = 0
            for item in parsed:
                k = item.ref.key()
                if k not in seen:
                    seen.add(k)
                    merged.append(item)
                    added += 1
                    if added >= cap:
                        break
        return merged[:limit]

    if client is not None:
        return await _run_search(client)
    timeout = httpx.Timeout(connect=3.0, read=8.0, write=3.0, pool=3.0)
    async with httpx.AsyncClient(timeout=timeout, trust_env=False) as own_client:
        return await _run_search(own_client)


setattr(fetch_innertube_search, "_accepts_client", True)


async def fetch_innertube_mood_playlists(
    ctx: Ctx,
    mood_slug: str,
    limit: int,
    register_art: ArtRegisterFn,
    remember_artist: ArtistNameRememberFn | None = None,
) -> list[Playlist]:
    pt_q, en_q = _MOOD_QUERIES.get(mood_slug, (mood_slug, mood_slug))
    q = pt_q if ctx.locale == "pt-BR" else en_q
    items = await fetch_innertube_search(ctx, q, "playlists", limit, register_art, remember_artist)
    return [it for it in items if isinstance(it, Playlist)]


async def fetch_innertube_artist(
    ctx: Ctx,
    browse_id: str,
    limit: int,
    register_art: ArtRegisterFn,
    remember_artist: ArtistNameRememberFn | None = None,
) -> ArtistDetail | None:
    data = await _innertube_post("browse", {"browseId": browse_id}, ctx)
    header = data.get("header") or {}
    hdr = (
        header.get("musicImmersiveHeaderRenderer")
        or header.get("musicVisualHeaderRenderer")
        or header.get("musicHeaderRenderer")
        or {}
    )
    name = _runs_text(hdr.get("title"))
    if not name:
        return None
    if remember_artist:
        remember_artist(browse_id, name)

    banner = _extract_best_thumb(hdr.get("thumbnail"), "banner", register_art)
    portrait = _extract_best_thumb(hdr.get("thumbnail"), "portrait", register_art)

    top_songs: list[Song] = []
    albums: list[Album] = []
    singles_eps: list[Album] = []
    related_artists: list[Artist] = []

    sections = _extract_single_column_sections(data)
    for sec in sections:
        if not isinstance(sec, dict):
            continue
        if "musicShelfRenderer" in sec:
            for raw in sec["musicShelfRenderer"].get("contents") or []:
                if isinstance(raw, dict) and "musicResponsiveListItemRenderer" in raw:
                    it = _parse_responsive_list_item(
                        raw["musicResponsiveListItemRenderer"], register_art, remember_artist
                    )
                    if isinstance(it, Song):
                        top_songs.append(it)
        elif "musicCarouselShelfRenderer" in sec:
            rend = sec["musicCarouselShelfRenderer"]
            sh_title = _runs_text(
                rend.get("header", {}).get("musicCarouselShelfBasicHeaderRenderer", {}).get("title")
            ).lower()
            is_singles = "single" in sh_title or "ep" in sh_title
            for raw in rend.get("contents") or []:
                if not isinstance(raw, dict) or "musicTwoRowItemRenderer" not in raw:
                    continue
                it = _parse_two_row_item(raw["musicTwoRowItemRenderer"], register_art, remember_artist)
                if isinstance(it, Album):
                    if is_singles or it.release_type in ("single", "ep"):
                        singles_eps.append(it)
                    else:
                        albums.append(it)
                elif isinstance(it, Artist):
                    related_artists.append(it)

    return ArtistDetail(
        artist=Artist(ref=ArtistRef(provider=PROVIDER_ID, id=browse_id), title=name, art=portrait),
        banner=banner,
        top_songs=Page[Song](items=top_songs[:limit], next_cursor=None),
        albums=Page[Album](items=albums[:limit], next_cursor=None),
        singles_eps=Page[Album](items=singles_eps[:limit], next_cursor=None),
        related_artists=Page[Artist](items=related_artists[:limit], next_cursor=None),
    )


def _parse_disc_number(title_text: str, fallback: int) -> int:
    m = _DISC_HEADER_RE.search(title_text or "")
    if m:
        val = int(m.group(1))
        if val >= 1:
            return val
    return fallback


def _extract_album_shelf_groups_and_token(
    data: dict[str, Any],
    *,
    is_continuation: bool = False,
    current_disc: int = 1,
) -> tuple[list[tuple[int, list[dict[str, Any]]]], str | None]:
    """Extract (disc_number, list[musicResponsiveListItemRenderer]) groups and next continuation token."""
    groups: list[tuple[int, list[dict[str, Any]]]] = []
    token: str | None = None
    next_disc = max(1, current_disc)

    def _consume_shelf(shelf: dict[str, Any], *, explicit_first_disc: bool = False) -> None:
        nonlocal token, next_disc
        items, tok = _collect_playlist_items_and_token(shelf.get("contents"))
        if token is None:
            token = tok or _extract_continuation_token_from_continuations(shelf.get("continuations"))
        if not items:
            return
        shelf_title = _runs_text(shelf.get("title"))
        disc_num = _parse_disc_number(shelf_title, 1 if explicit_first_disc and not groups else next_disc)
        groups.append((disc_num, items))
        next_disc = max(next_disc + 1, disc_num + 1)

    if not is_continuation:
        two_col = data.get("contents", {}).get("twoColumnBrowseResultsRenderer") or {}
        sec_list = two_col.get("secondaryContents", {}).get("sectionListRenderer") or {}
        sections = sec_list.get("contents") or _extract_single_column_sections(data)
        for sec in sections:
            if not isinstance(sec, dict):
                continue
            shelf = sec.get("musicShelfRenderer") or sec.get("musicPlaylistShelfRenderer")
            if isinstance(shelf, dict):
                _consume_shelf(shelf, explicit_first_disc=True)
            elif "continuationItemRenderer" in sec and token is None:
                token = _extract_continuation_token_from_item(sec["continuationItemRenderer"])
        if token is None:
            token = _extract_continuation_token_from_continuations(sec_list.get("continuations"))
        return groups, token

    # Continuation responses: onResponseReceivedActions or continuationContents
    for action in data.get("onResponseReceivedActions") or []:
        if not isinstance(action, dict):
            continue
        append_act = action.get("appendContinuationItemsAction")
        if not isinstance(append_act, dict):
            continue
        cont_items = append_act.get("continuationItems") or []
        direct_renderers: list[dict[str, Any]] = []
        for raw in cont_items:
            if not isinstance(raw, dict):
                continue
            if "musicResponsiveListItemRenderer" in raw and isinstance(raw["musicResponsiveListItemRenderer"], dict):
                direct_renderers.append(raw["musicResponsiveListItemRenderer"])
            elif "musicShelfRenderer" in raw and isinstance(raw["musicShelfRenderer"], dict):
                if direct_renderers:
                    groups.append((current_disc, direct_renderers))
                    direct_renderers = []
                _consume_shelf(raw["musicShelfRenderer"])
            elif "musicPlaylistShelfRenderer" in raw and isinstance(raw["musicPlaylistShelfRenderer"], dict):
                if direct_renderers:
                    groups.append((current_disc, direct_renderers))
                    direct_renderers = []
                _consume_shelf(raw["musicPlaylistShelfRenderer"])
            elif "continuationItemRenderer" in raw and token is None:
                token = _extract_continuation_token_from_item(raw["continuationItemRenderer"])
        if direct_renderers:
            groups.append((current_disc, direct_renderers))

    cont_contents = data.get("continuationContents")
    if isinstance(cont_contents, dict):
        shelf_cont = (
            cont_contents.get("musicShelfContinuation")
            or cont_contents.get("musicPlaylistShelfContinuation")
        )
        if isinstance(shelf_cont, dict):
            items, tok = _collect_playlist_items_and_token(shelf_cont.get("contents"))
            if items:
                groups.append((current_disc, items))
            if token is None:
                token = tok or _extract_continuation_token_from_continuations(shelf_cont.get("continuations"))
        sec_cont = cont_contents.get("sectionListContinuation")
        if isinstance(sec_cont, dict):
            for sec in sec_cont.get("contents") or []:
                if not isinstance(sec, dict):
                    continue
                shelf = sec.get("musicShelfRenderer") or sec.get("musicPlaylistShelfRenderer")
                if isinstance(shelf, dict):
                    _consume_shelf(shelf)
                elif "continuationItemRenderer" in sec and token is None:
                    token = _extract_continuation_token_from_item(sec["continuationItemRenderer"])
            if token is None:
                token = _extract_continuation_token_from_continuations(sec_cont.get("continuations"))

    return groups, token


async def fetch_innertube_album(
    ctx: Ctx,
    browse_id: str,
    limit: int,
    register_art: ArtRegisterFn,
    remember_artist: ArtistNameRememberFn | None = None,
    *,
    offset: int = 0,
    issues_out: list[Issue] | None = None,
) -> AlbumDetail | None:
    req_browse_id = f"VL{browse_id}" if browse_id.startswith("OLAK5uy_") else browse_id
    data = await _innertube_post("browse", {"browseId": req_browse_id}, ctx)
    two_col = data.get("contents", {}).get("twoColumnBrowseResultsRenderer") or {}
    primary_secs = (
        two_col.get("tabs", [{}])[0]
        .get("tabRenderer", {})
        .get("content", {})
        .get("sectionListRenderer", {})
        .get("contents")
        or []
    )

    hdr: dict[str, Any] = {}
    for sec in primary_secs:
        if isinstance(sec, dict) and "musicResponsiveHeaderRenderer" in sec:
            hdr = sec["musicResponsiveHeaderRenderer"]
            break
    if not hdr:
        hdr = data.get("header", {}).get("musicDetailHeaderRenderer") or {}

    title = _runs_text(hdr.get("title"))
    if not title:
        return None

    sub_runs = hdr.get("subtitle", {}).get("runs") or []
    strap_runs = hdr.get("straplineTextOne", {}).get("runs") or []
    credits, _, _, year, rel_type = _extract_credits_and_album_from_runs(
        [*strap_runs, *sub_runs], remember_artist
    )
    cover = _extract_best_thumb(hdr.get("thumbnail"), "cover", register_art)
    explicit = _extract_explicit(hdr)

    alb_ref = AlbumRef(provider=PROVIDER_ID, id=browse_id)

    @dataclass(frozen=True)
    class _RawAlbumTrack:
        disc_number: int
        idx: int
        title: str
        credits: list[Credit]
        album_ref: AlbumRef
        art: Art | None
        duration_ms: int | None
        explicit: bool | None
        vid: str | None
        vtype: str | None
        watch_playlist_id: str | None

    all_groups, cont_token = _extract_album_shelf_groups_and_token(data, is_continuation=False)
    browse_incomplete = False
    seen_tokens: set[str] = set()
    pages_fetched = 1
    while cont_token and cont_token not in seen_tokens and pages_fetched < _ALBUM_MAX_BROWSE_PAGES:
        seen_tokens.add(cont_token)
        last_disc = all_groups[-1][0] if all_groups else 1
        try:
            cont_data = await _innertube_post("browse", {"continuation": cont_token}, ctx)
        except Exception:
            browse_incomplete = True
            if issues_out is not None:
                issues_out.append(Issue(section="album", code="catalog_provider_unavailable", retryable=True))
            break
        pages_fetched += 1
        next_groups, cont_token = _extract_album_shelf_groups_and_token(
            cont_data, is_continuation=True, current_disc=last_disc
        )
        all_groups.extend(next_groups)

    if cont_token and not browse_incomplete:
        browse_incomplete = True
        if issues_out is not None:
            repeated = cont_token in seen_tokens
            issues_out.append(Issue(section="album", code="catalog_provider_unavailable" if repeated else "catalog_window_limit", retryable=repeated))

    raw_tracks: list[_RawAlbumTrack] = []
    disc_track_counters: dict[int, int] = {}
    for disc_num, renderers in all_groups:
        for rend in renderers:
            flex_cols = rend.get("flexColumns") or []
            fixed_cols = rend.get("fixedColumns") or []
            if not flex_cols:
                continue
            col0_text_obj = flex_cols[0].get("musicResponsiveListItemFlexColumnRenderer", {}).get("text")
            col0_runs = (col0_text_obj.get("runs") if isinstance(col0_text_obj, dict) else None) or []
            track_title = _runs_text(col0_text_obj)
            if not track_title:
                continue
            row_sub_runs: list[dict[str, Any]] = []
            for col in flex_cols[1:]:
                row_sub_runs.extend(
                    r
                    for r in (
                        col.get("musicResponsiveListItemFlexColumnRenderer", {})
                        .get("text", {})
                        .get("runs")
                        or []
                    )
                    if isinstance(r, dict)
                )
            for col in fixed_cols:
                row_sub_runs.extend(
                    r
                    for r in (
                        col.get("musicResponsiveListItemFixedColumnRenderer", {})
                        .get("text", {})
                        .get("runs")
                        or []
                    )
                    if isinstance(r, dict)
                )
            t_credits, t_album_ref, t_dur_ms, _, _ = _extract_credits_and_album_from_runs(
                row_sub_runs, remember_artist
            )
            if not t_credits and credits:
                t_credits = list(credits)
            if t_album_ref is None:
                t_album_ref = alb_ref
            t_art = _extract_best_thumb(rend.get("thumbnail"), "cover", register_art) or cover
            t_explicit = _extract_explicit(rend)

            overlay_ep = (
                rend.get("overlay", {})
                .get("musicItemThumbnailOverlayRenderer", {})
                .get("content", {})
                .get("musicPlayButtonRenderer", {})
                .get("playNavigationEndpoint")
            )
            vid, vtype = _extract_watch_info(overlay_ep)
            watch_pl = _extract_watch_playlist_id(overlay_ep)
            if not vid and col0_runs and isinstance(col0_runs[0], dict):
                vid, vtype = _extract_watch_info(col0_runs[0].get("navigationEndpoint"))
                watch_pl = watch_pl or _extract_watch_playlist_id(col0_runs[0].get("navigationEndpoint"))
            if not vid:
                p_data = rend.get("playlistItemData")
                if isinstance(p_data, dict):
                    cand = str(p_data.get("videoId") or "").strip()
                    if _VIDEO_ID_RE.fullmatch(cand):
                        vid = cand

            next_idx = disc_track_counters.get(disc_num, 0) + 1
            disc_track_counters[disc_num] = next_idx
            raw_tracks.append(
                _RawAlbumTrack(
                    disc_number=disc_num,
                    idx=next_idx,
                    title=track_title,
                    credits=t_credits,
                    album_ref=t_album_ref,
                    art=t_art,
                    duration_ms=t_dur_ms,
                    explicit=t_explicit,
                    vid=vid,
                    vtype=vtype,
                    watch_playlist_id=watch_pl,
                )
            )

    def _make_unavailable_song(spec: _RawAlbumTrack) -> Song:
        hash_key = (
            f"{browse_id}|{spec.idx}|{spec.title}"
            if spec.disc_number == 1
            else f"{browse_id}|d{spec.disc_number}|{spec.idx}|{spec.title}"
        )
        hash12 = hashlib.sha256(hash_key.encode("utf-8")).hexdigest()[:12]
        return Song(
            ref=SongRef(provider=PROVIDER_ID, id=f"unavail_{hash12}"),
            title=spec.title,
            art=spec.art,
            artists=spec.credits,
            album=alb_ref,
            duration_ms=None,
            explicit=spec.explicit,
            available=False,
            unavailable_reason=_ALBUM_AUDIO_UNAVAILABLE_REASON,
            can_stream=False,
            can_save_offline=False,
            can_export=False,
        )

    sem = asyncio.Semaphore(_ALBUM_TRACK_RESOLVE_CONCURRENCY)
    deadline = time.monotonic() + _ALBUM_TRACK_RESOLVE_BUDGET_S

    # Pre-index album queue in a single /next call when multiple tracks need resolution
    batch_vtype_map: dict[str, str] = {}
    batch_counterpart_map: dict[str, _PlaylistCounterpartInfo] = {}
    batch_atv_meta_map: dict[str, _PlaylistCounterpartInfo] = {}
    unresolved_with_pl = [
        spec
        for spec in raw_tracks
        if not (spec.vid and _VIDEO_ID_RE.fullmatch(spec.vid) and spec.vtype == "MUSIC_VIDEO_TYPE_ATV")
        and spec.vid
        and _VIDEO_ID_RE.fullmatch(spec.vid)
        and spec.watch_playlist_id
    ]
    if len(unresolved_with_pl) >= 2:
        remaining = deadline - time.monotonic()
        if remaining > 0.25:
            first_spec = unresolved_with_pl[0]
            try:
                batch_next = await asyncio.wait_for(
                    _innertube_post(
                        "next",
                        {
                            "playlistId": first_spec.watch_playlist_id,
                            "videoId": first_spec.vid,
                            "enablePersistentPlaylistPanel": True,
                            "isAudioOnly": True,
                        },
                        ctx,
                    ),
                    timeout=min(_ALBUM_TRACK_RESOLVE_REQ_TIMEOUT_S, remaining),
                )
                q_rows, _ = _extract_next_panel_items_and_token(batch_next)
                if q_rows:
                    _index_playlist_next_rows(
                        q_rows,
                        register_art,
                        remember_artist,
                        vtype_map=batch_vtype_map,
                        counterpart_map=batch_counterpart_map,
                        atv_meta_map=batch_atv_meta_map,
                    )
            except Exception:
                pass

    async def _resolve_album_track(spec: _RawAlbumTrack) -> AlbumRow:
        # Fast path: track already has verified ATV video_type (or batch /next confirmed ATV)
        eff_vtype = spec.vtype
        if eff_vtype is None and spec.vid and batch_vtype_map.get(spec.vid) == "MUSIC_VIDEO_TYPE_ATV":
            eff_vtype = "MUSIC_VIDEO_TYPE_ATV"

        if spec.vid and _VIDEO_ID_RE.fullmatch(spec.vid) and eff_vtype == "MUSIC_VIDEO_TYPE_ATV":
            verdict = classify_track_evidence(
                TrackEvidence(
                    item_id=spec.vid,
                    has_artist_credit=bool(spec.credits),
                    video_type=eff_vtype,
                    from_official_release=True,
                )
            )
            if verdict.publish and verdict.resolved_id:
                atv_meta = batch_atv_meta_map.get(spec.vid)
                dur = spec.duration_ms if spec.duration_ms is not None else (atv_meta.duration_ms if atv_meta else None)
                return AlbumRow(
                    song=Song(
                        ref=SongRef(provider=PROVIDER_ID, id=verdict.resolved_id),
                        title=spec.title,
                        art=spec.art,
                        artists=spec.credits,
                        album=alb_ref,
                        duration_ms=dur,
                        explicit=spec.explicit,
                        available=True,
                        can_stream=True,
                        can_save_offline=True,
                        can_export=False,
                    ),
                    disc_number=spec.disc_number,
                    track_number=spec.idx,
                )

        expected = ExpectedAlbumTrack(
            title=spec.title,
            artists=tuple(c.name for c in spec.credits),
            album_id=browse_id,
            album_title=title,
            expected_duration_ms=None if spec.vtype == "MUSIC_VIDEO_TYPE_OMV" else spec.duration_ms,
        )

        # Batch /next counterpart fast path (strictly validated by matcher)
        if spec.vid and spec.vid in batch_counterpart_map:
            cp_info = batch_counterpart_map[spec.vid]
            if cp_info.atv_vid != spec.vid and _VIDEO_ID_RE.fullmatch(cp_info.atv_vid):
                cp_cand = AlbumTrackCandidate(
                    video_id=cp_info.atv_vid,
                    title=cp_info.title,
                    artists=tuple(c.name for c in cp_info.credits),
                    video_type="MUSIC_VIDEO_TYPE_ATV",
                    album_id=cp_info.album_ref.id if cp_info.album_ref else None,
                    album_title=cp_info.album_title,
                    duration_ms=cp_info.duration_ms,
                    from_counterpart=True,
                )
                best_batch = select_best_album_track_candidate(expected, [cp_cand])
                if best_batch is not None:
                    cand, _ = best_batch
                    return AlbumRow(
                        song=Song(
                            ref=SongRef(provider=PROVIDER_ID, id=cand.video_id),
                            title=spec.title,
                            art=spec.art or cp_info.art,
                            artists=spec.credits,
                            album=alb_ref,
                            duration_ms=cand.duration_ms,
                            explicit=spec.explicit,
                            available=True,
                            can_stream=True,
                            can_save_offline=True,
                            can_export=False,
                        ),
                        disc_number=spec.disc_number,
                        track_number=spec.idx,
                    )

        async with sem:
            # (A) Try /youtubei/v1/next (isAudioOnly=True) inspecting playlistPanelVideoWrapperRenderer
            if spec.vid and _VIDEO_ID_RE.fullmatch(spec.vid):
                remaining = deadline - time.monotonic()
                if remaining > 0.05:
                    next_body: dict[str, Any] = {"videoId": spec.vid, "isAudioOnly": True}
                    if spec.watch_playlist_id:
                        next_body["playlistId"] = spec.watch_playlist_id
                    try:
                        next_data = await asyncio.wait_for(
                            _innertube_post("next", next_body, ctx),
                            timeout=min(_ALBUM_TRACK_RESOLVE_REQ_TIMEOUT_S, remaining),
                        )
                    except Exception:
                        next_data = {}

                    next_candidates: list[AlbumTrackCandidate] = []
                    for q_row in _extract_next_queue_items(next_data):
                        for r, is_cp in _extract_panel_video_renderers(q_row):
                            ep_vid, cand_vtype = _extract_watch_info(r.get("navigationEndpoint"))
                            cand_vid = str(r.get("videoId") or "").strip() or (ep_vid or "")
                            if not _VIDEO_ID_RE.fullmatch(cand_vid):
                                continue
                            cand_title = _runs_text(r.get("title"))
                            byline_runs = (
                                r.get("longBylineText", {}).get("runs")
                                or r.get("shortBylineText", {}).get("runs")
                                or []
                            )
                            cand_credits, cand_alb_ref, _, _, _ = _extract_credits_and_album_from_runs(
                                byline_runs, remember_artist
                            )
                            cand_alb_title = _extract_album_title_from_runs(byline_runs)
                            cand_dur_ms = _parse_duration_ms(_runs_text(r.get("lengthText")))
                            next_candidates.append(
                                AlbumTrackCandidate(
                                    video_id=cand_vid,
                                    title=cand_title,
                                    artists=tuple(c.name for c in cand_credits),
                                    video_type=cand_vtype,
                                    album_id=cand_alb_ref.id if cand_alb_ref else None,
                                    album_title=cand_alb_title,
                                    duration_ms=cand_dur_ms,
                                    from_counterpart=is_cp,
                                )
                            )
                    best_next = select_best_album_track_candidate(expected, next_candidates)
                    if best_next is not None:
                        cand, _ = best_next
                        return AlbumRow(
                            song=Song(
                                ref=SongRef(provider=PROVIDER_ID, id=cand.video_id),
                                title=spec.title,
                                art=spec.art,
                                artists=spec.credits,
                                album=alb_ref,
                                duration_ms=cand.duration_ms,
                                explicit=spec.explicit,
                                available=True,
                                can_stream=True,
                                can_save_offline=True,
                                can_export=False,
                            ),
                            disc_number=spec.disc_number,
                            track_number=spec.idx,
                        )

            # (B) Fallback: fetch_innertube_search(..., "songs", limit=8) validated by matcher
            remaining = deadline - time.monotonic()
            if remaining > 0.05:
                primary_artist = spec.credits[0].name if spec.credits else ""
                search_q = " ".join(part for part in (spec.title, primary_artist, title) if part).strip()
                try:
                    search_items = await asyncio.wait_for(
                        fetch_innertube_search(ctx, search_q, "songs", 8, register_art, remember_artist),
                        timeout=min(_ALBUM_TRACK_RESOLVE_REQ_TIMEOUT_S, remaining),
                    )
                except Exception:
                    search_items = []

                search_candidates: list[AlbumTrackCandidate] = []
                for item in search_items:
                    if not isinstance(item, Song) or not _VIDEO_ID_RE.fullmatch(item.ref.id):
                        continue
                    item_alb_id = item.album.id if item.album else None
                    search_candidates.append(
                        AlbumTrackCandidate(
                            video_id=item.ref.id,
                            title=item.title,
                            artists=tuple(c.name for c in item.artists),
                            video_type="MUSIC_VIDEO_TYPE_ATV",
                            album_id=item_alb_id,
                            album_title=title if (item_alb_id and item_alb_id == browse_id) else None,
                            duration_ms=item.duration_ms,
                            version_tag=item.version_tag,
                            from_counterpart=False,
                        )
                    )
                best_search = select_best_album_track_candidate(expected, search_candidates)
                if best_search is not None:
                    cand, _ = best_search
                    return AlbumRow(
                        song=Song(
                            ref=SongRef(provider=PROVIDER_ID, id=cand.video_id),
                            title=spec.title,
                            art=spec.art,
                            artists=spec.credits,
                            album=alb_ref,
                            duration_ms=cand.duration_ms,
                            explicit=spec.explicit,
                            available=True,
                            can_stream=True,
                            can_save_offline=True,
                            can_export=False,
                        ),
                        disc_number=spec.disc_number,
                        track_number=spec.idx,
                    )

        return AlbumRow(song=_make_unavailable_song(spec), disc_number=spec.disc_number, track_number=spec.idx)

    rows = list(await asyncio.gather(*(_resolve_album_track(spec) for spec in raw_tracks)))

    effective_offset = max(0, int(offset))
    effective_limit = max(1, int(limit))
    page_rows = rows[effective_offset : effective_offset + effective_limit]
    next_cursor = (
        f"offset:{effective_offset + effective_limit}"
        if (effective_offset + effective_limit) < len(rows)
        else None
    )
    total_discs = max((r.disc_number or 1 for r in rows), default=1)

    album_obj = Album(
        ref=alb_ref,
        title=title,
        art=cover,
        artists=credits,
        release_type=rel_type,
        year=year,
        track_count=None if browse_incomplete else (len(rows) if rows else None),
        explicit=explicit,
    )
    return AlbumDetail(
        album=album_obj,
        release_date=str(year) if year else None,
        total_discs=total_discs,
        alternate_editions=[],
        tracks=Page[AlbumRow](items=page_rows, next_cursor=next_cursor),
    )

@dataclass(frozen=True)
class _PlaylistCounterpartInfo:
    atv_vid: str
    duration_ms: int | None
    album_ref: AlbumRef | None
    art: Art | None
    credits: list[Credit]
    title: str = ""
    album_title: str | None = None


def _extract_continuation_token_from_item(ci: Any) -> str | None:
    if not isinstance(ci, dict):
        return None
    ep = ci.get("continuationEndpoint")
    if not isinstance(ep, dict):
        return None
    cmd = ep.get("continuationCommand")
    if not isinstance(cmd, dict):
        return None
    tok = str(cmd.get("token") or "").strip()
    return tok or None


def _extract_continuation_token_from_continuations(conts: Any) -> str | None:
    if not isinstance(conts, list):
        return None
    for c in conts:
        if not isinstance(c, dict):
            continue
        ncd = c.get("nextContinuationData")
        if isinstance(ncd, dict):
            tok = str(ncd.get("continuation") or "").strip()
            if tok:
                return tok
    return None


def _collect_playlist_items_and_token(
    raw_items: Any,
) -> tuple[list[dict[str, Any]], str | None]:
    renderers: list[dict[str, Any]] = []
    token: str | None = None
    if not isinstance(raw_items, list):
        return renderers, token
    for raw in raw_items:
        if not isinstance(raw, dict):
            continue
        if "musicResponsiveListItemRenderer" in raw and isinstance(raw["musicResponsiveListItemRenderer"], dict):
            renderers.append(raw["musicResponsiveListItemRenderer"])
        elif "continuationItemRenderer" in raw and token is None:
            token = _extract_continuation_token_from_item(raw["continuationItemRenderer"])
    return renderers, token


def _extract_playlist_browse_items_and_token(
    data: dict[str, Any],
    *,
    is_continuation: bool = False,
    tracks_only: bool = False,
) -> tuple[list[dict[str, Any]], str | None]:
    renderers: list[dict[str, Any]] = []
    token: str | None = None

    if not is_continuation:
        two_col = data.get("contents", {}).get("twoColumnBrowseResultsRenderer") or {}
        sec_list = two_col.get("secondaryContents", {}).get("sectionListRenderer") or {}
        sections = sec_list.get("contents") or _extract_single_column_sections(data)
        for sec in sections:
            if not isinstance(sec, dict):
                continue
            shelf = sec.get("musicPlaylistShelfRenderer") or sec.get("musicShelfRenderer")
            if isinstance(shelf, dict):
                items, tok = _collect_playlist_items_and_token(shelf.get("contents"))
                renderers.extend(items)
                if token is None:
                    token = tok or _extract_continuation_token_from_continuations(shelf.get("continuations"))
            elif "continuationItemRenderer" in sec and token is None:
                token = _extract_continuation_token_from_item(sec["continuationItemRenderer"])
        # Section continuation opens recommendations below a complete playlist.
        # Only the track shelf's token continues that shelf.
        if token is None and not (tracks_only and renderers):
            token = _extract_continuation_token_from_continuations(sec_list.get("continuations"))
        return renderers, token

    # Continuation pages: onResponseReceivedActions or continuationContents
    for action in data.get("onResponseReceivedActions") or []:
        if not isinstance(action, dict):
            continue
        append_act = action.get("appendContinuationItemsAction")
        if isinstance(append_act, dict):
            items, tok = _collect_playlist_items_and_token(append_act.get("continuationItems"))
            renderers.extend(items)
            if token is None and tok is not None:
                token = tok

    cont_contents = data.get("continuationContents")
    if isinstance(cont_contents, dict):
        shelf_cont = (
            cont_contents.get("musicPlaylistShelfContinuation")
            or cont_contents.get("musicShelfContinuation")
            or {}
        )
        if isinstance(shelf_cont, dict):
            items, tok = _collect_playlist_items_and_token(shelf_cont.get("contents"))
            renderers.extend(items)
            if token is None:
                token = tok or _extract_continuation_token_from_continuations(shelf_cont.get("continuations"))

    return renderers, token


def _extract_playlist_item_watch_fields(
    rend: dict[str, Any],
    col0_runs: list[dict[str, Any]],
) -> tuple[str | None, str | None, str | None]:
    # 1. overlay.musicItemThumbnailOverlayRenderer...playNavigationEndpoint
    overlay_ep = (
        ((((rend.get("overlay") or {}).get("musicItemThumbnailOverlayRenderer") or {})
          .get("content") or {})
         .get("musicPlayButtonRenderer") or {})
        .get("playNavigationEndpoint")
    )
    vid, vtype = _extract_watch_info(overlay_ep)
    if not vid:
        vtype = None
    watch_pl = _extract_watch_playlist_id(overlay_ep)

    def _merge_endpoint(ep: Any, *, require_matching_vid_when_known: bool = False) -> None:
        nonlocal vid, vtype, watch_pl
        if vid is not None and vtype is not None and watch_pl is not None:
            return
        ep_vid, ep_vtype = _extract_watch_info(ep)
        ep_pl = _extract_watch_playlist_id(ep)
        if not ep_vid and not ep_vtype and not ep_pl:
            return
        if vid is None:
            if ep_vid:
                vid = ep_vid
            if ep_vid and vtype is None and ep_vtype:
                vtype = ep_vtype
            if watch_pl is None and ep_pl:
                watch_pl = ep_pl
            return
        # vid is already known
        if require_matching_vid_when_known:
            if ep_vid != vid:
                return
        else:
            if ep_vid and ep_vid != vid:
                return
        if ep_vid == vid and vtype is None and ep_vtype:
            vtype = ep_vtype
        if watch_pl is None and ep_pl:
            watch_pl = ep_pl

    # 2. col0_runs[].navigationEndpoint
    for run in col0_runs:
        if isinstance(run, dict):
            _merge_endpoint(run.get("navigationEndpoint"))
            if vid is not None and vtype is not None and watch_pl is not None:
                break

    # 3. renderer.navigationEndpoint
    _merge_endpoint(rend.get("navigationEndpoint"))

    # 4. menu.menuRenderer.items[].menuNavigationItemRenderer.navigationEndpoint
    if vid is None or vtype is None or watch_pl is None:
        menu_items = ((rend.get("menu") or {}).get("menuRenderer") or {}).get("items") or []
        for m_item in menu_items:
            if vid is not None and vtype is not None and watch_pl is not None:
                break
            if not isinstance(m_item, dict):
                continue
            nav_item = m_item.get("menuNavigationItemRenderer")
            if isinstance(nav_item, dict):
                _merge_endpoint(nav_item.get("navigationEndpoint"), require_matching_vid_when_known=True)

    # 5. playlistItemData.videoId (final fallback for vid)
    if vid is None:
        p_data = rend.get("playlistItemData")
        if isinstance(p_data, dict):
            cand = str(p_data.get("videoId") or "").strip()
            if cand:
                vid = cand

    return vid, vtype, watch_pl


def _extract_next_panel_items_and_token(
    data: dict[str, Any],
) -> tuple[list[dict[str, Any]], str | None]:
    if not isinstance(data, dict):
        return [], None
    q_rows = _extract_next_queue_items(data)
    token: str | None = None

    # Check continuations on initial playlistPanelRenderer
    tabs = (
        ((((data.get("contents") or {}).get("singleColumnMusicWatchNextResultsRenderer") or {})
          .get("tabbedRenderer") or {})
         .get("watchNextTabbedResultsRenderer") or {})
        .get("tabs")
        or []
    )
    if tabs and isinstance(tabs[0], dict):
        panel = (
            (((((tabs[0].get("tabRenderer") or {}).get("content") or {})
               .get("musicQueueRenderer") or {})
              .get("content") or {})
             .get("playlistPanelRenderer"))
            or {}
        )
        if isinstance(panel, dict):
            token = _extract_continuation_token_from_continuations(panel.get("continuations"))

    # Check continuationContents.playlistPanelContinuation
    cont_contents = data.get("continuationContents")
    if isinstance(cont_contents, dict):
        panel_cont = cont_contents.get("playlistPanelContinuation")
        if isinstance(panel_cont, dict):
            more = panel_cont.get("contents") or []
            if isinstance(more, list):
                q_rows.extend(r for r in more if isinstance(r, dict))
            if token is None:
                token = _extract_continuation_token_from_continuations(panel_cont.get("continuations"))

    # Check continuationItemRenderer inside queue rows
    if token is None:
        for row in q_rows:
            if "continuationItemRenderer" in row:
                token = _extract_continuation_token_from_item(row["continuationItemRenderer"])
                if token is not None:
                    break

    return q_rows, token


def _extract_panel_renderer_vid_and_vtype(r: dict[str, Any]) -> tuple[str, str | None]:
    ep_vid, cand_vtype = _extract_watch_info(r.get("navigationEndpoint"))
    cand_vid = str(r.get("videoId") or "").strip() or (ep_vid or "")
    # A type attached to a different watch endpoint is not evidence about
    # the renderer's videoId. Keep the identity and its evidence together.
    if cand_vtype is not None and ep_vid != cand_vid:
        cand_vtype = None
    if not cand_vid or cand_vtype is None:
        menu_items = ((r.get("menu") or {}).get("menuRenderer") or {}).get("items") or []
        for m_item in menu_items:
            if not isinstance(m_item, dict):
                continue
            nav_item = m_item.get("menuNavigationItemRenderer")
            if not isinstance(nav_item, dict):
                continue
            m_vid, m_vtype = _extract_watch_info(nav_item.get("navigationEndpoint"))
            if not cand_vid and m_vid and _VIDEO_ID_RE.fullmatch(m_vid):
                cand_vid = m_vid
            if cand_vtype is None and m_vtype:
                if m_vid and m_vid == cand_vid:
                    cand_vtype = m_vtype
            if cand_vid and cand_vtype is not None:
                break
    return cand_vid, cand_vtype


def _index_playlist_next_rows(
    q_rows: list[dict[str, Any]],
    register_art: ArtRegisterFn,
    remember_artist: ArtistNameRememberFn | None,
    *,
    vtype_map: dict[str, str],
    counterpart_map: dict[str, _PlaylistCounterpartInfo],
    atv_meta_map: dict[str, _PlaylistCounterpartInfo],
    atv_to_omv_map: dict[str, tuple[str, int | None]] | None = None,
) -> tuple[int, int]:
    vtype_hits = 0
    counterpart_hits = 0
    for row in q_rows:
        pairs = _extract_panel_video_renderers(row)
        if not pairs:
            continue
        parsed_entries: list[tuple[str, str | None, _PlaylistCounterpartInfo]] = []
        atv_infos: dict[str, _PlaylistCounterpartInfo] = {}
        for r, _is_cp in pairs:
            cand_vid, cand_vtype = _extract_panel_renderer_vid_and_vtype(r)
            if not _VIDEO_ID_RE.fullmatch(cand_vid):
                continue
            byline_runs = (
                (r.get("longBylineText") or {}).get("runs")
                or (r.get("shortBylineText") or {}).get("runs")
                or []
            )
            cand_title = _runs_text(r.get("title"))
            cand_credits, cand_alb_ref, _, _, _ = _extract_credits_and_album_from_runs(
                byline_runs, remember_artist
            )
            cand_alb_title = _extract_album_title_from_runs(byline_runs)
            cand_dur_ms = _parse_duration_ms(_runs_text(r.get("lengthText")))
            cand_art = _extract_best_thumb(r.get("thumbnail"), "cover", register_art)
            if cand_vtype and cand_vid not in vtype_map:
                vtype_map[cand_vid] = cand_vtype
                vtype_hits += 1
            info = _PlaylistCounterpartInfo(
                atv_vid=cand_vid,
                duration_ms=cand_dur_ms,
                album_ref=cand_alb_ref,
                art=cand_art,
                credits=cand_credits,
                title=cand_title,
                album_title=cand_alb_title,
            )
            if cand_vtype == "MUSIC_VIDEO_TYPE_ATV" and cand_credits:
                if cand_vid not in atv_meta_map:
                    atv_meta_map[cand_vid] = info
                atv_infos[cand_vid] = info
            parsed_entries.append((cand_vid, cand_vtype, info))

        # Bidirectional pairing within the same wrapper
        if len(atv_infos) == 1 and len(parsed_entries) > 1:
            atv_info = next(iter(atv_infos.values()))
            for other_vid, other_vtype, other_info in parsed_entries:
                if other_vid != atv_info.atv_vid and other_vid not in counterpart_map:
                    counterpart_map[other_vid] = atv_info
                    counterpart_hits += 1
                if (
                    atv_to_omv_map is not None
                    and other_vid != atv_info.atv_vid
                    and other_vtype == "MUSIC_VIDEO_TYPE_OMV"
                    and atv_info.atv_vid not in atv_to_omv_map
                ):
                    atv_to_omv_map[atv_info.atv_vid] = (other_vid, other_info.duration_ms)
    return vtype_hits, counterpart_hits


@dataclass
class PlaylistVerificationDiagnostics:
    browse_pages: int = 0
    raw_rows_total: int = 0
    browse_atv: int = 0
    browse_omv: int = 0
    browse_unknown_vtype: int = 0
    browse_excluded_vtype: int = 0
    browse_missing_credits: int = 0
    browse_missing_vid: int = 0
    next_batch_pages: int = 0
    next_batch_rows: int = 0
    next_batch_vtype_hits: int = 0
    next_batch_counterpart_hits: int = 0
    budget_max: int = 8
    budget_used_last_step: int = 0
    budget_used_total: int = 0
    fallback_resolved_atv: int = 0
    fallback_resolved_counterpart: int = 0
    fallback_resolved_search_atv: int = 0
    fallback_resolved_excluded: int = 0
    fallback_unresolved: int = 0
    fallback_errors: int = 0
    unavailable_music_tracks: int = 0
    verified_up_to_index: int = 0
    pending_raw_rows: int = 0
    accepted_total: int = 0
    legitimately_filtered_total: int = 0
    origin_has_more: bool = False
    origin_window_limited: bool = False


@dataclass(frozen=True)
class _RawPlaylistRow:
    position: int
    title: str
    credits: list[Credit]
    album_ref: AlbumRef | None
    art: Art | None
    duration_ms: int | None
    explicit: bool | None
    vid: str
    vtype: str | None
    watch_playlist_id: str | None
    eid: str | None
    album_title: str | None = None


@dataclass
class InnertubePlaylistSession:
    playlist: Playlist
    description: str | None
    browse_id: str
    is_ytm_editorial: bool
    raw_rows: list[_RawPlaylistRow]
    vtype_map: dict[str, str]
    counterpart_map: dict[str, _PlaylistCounterpartInfo]
    atv_meta_map: dict[str, _PlaylistCounterpartInfo]
    verified_up_to_index: int
    accepted_entries: list[Entry]
    legitimately_filtered_positions: list[int]
    origin_has_more: bool
    origin_window_limited: bool
    browse_incomplete: bool
    diagnostics: PlaylistVerificationDiagnostics
    ctx_locale: str
    ctx_market: str
    register_art: ArtRegisterFn
    remember_artist: ArtistNameRememberFn | None
    fetched_fallback_vids: set[str] = field(default_factory=set)
    search_results_cache: dict[str, list[Song]] = field(default_factory=dict)
    step_had_retryable_error: bool = False
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    fetched_at: str = field(default_factory=utc_rfc3339_now)

    def estimate_cache_bytes(self) -> int:
        return (
            2048
            + len(self.raw_rows) * 256
            + len(self.accepted_entries) * 384
            + len(self.search_results_cache) * 512
        )


def _playlist_search_query(
    title: str,
    credits: list[Credit],
    album_title: str | None = None,
) -> str:
    clean_title = clean_expected_music_video_title(title)
    primary_artist = credits[0].name if credits else ""
    return " ".join(part for part in (clean_title, primary_artist, album_title) if part).strip()


def _playlist_search_query_key(
    title: str,
    credits: list[Credit],
    album_title: str | None = None,
) -> str | None:
    if not credits or not (title or "").strip():
        return None
    query = _playlist_search_query(title, credits, album_title)
    norm = normalize_text(query)
    return norm or None


def _resolve_playlist_row_from_search_items(
    row: _RawPlaylistRow,
    eff_credits: list[Credit],
    search_items: Sequence[Song],
) -> _PlaylistCounterpartInfo | None:
    if not eff_credits or not (row.title or "").strip():
        return None
    search_candidates: list[AlbumTrackCandidate] = []
    song_by_vid: dict[str, Song] = {}
    for item in search_items:
        if (
            not isinstance(item, Song)
            or item.ref.provider != PROVIDER_ID
            or item._source_audio_type != "MUSIC_VIDEO_TYPE_ATV"
            or not _VIDEO_ID_RE.fullmatch(item.ref.id)
        ):
            continue
        if item.ref.id == row.vid:
            continue
        # An explicit source edition cannot be replaced by a different edition
        # merely because title and artist happen to match.
        if row.album_ref and (not item.album or (row.album_ref.provider, row.album_ref.id) != (item.album.provider, item.album.id)):
            continue
        song_by_vid[item.ref.id] = item
        item_alb_id = item.album.id if item.album else None
        search_candidates.append(
            AlbumTrackCandidate(
                video_id=item.ref.id,
                title=item.title,
                artists=tuple(c.name for c in item.artists),
                video_type=item._source_audio_type,
                album_id=item_alb_id,
                album_title=(
                    row.album_title
                    if (item_alb_id and row.album_ref and item_alb_id == row.album_ref.id)
                    else None
                ),
                duration_ms=item.duration_ms,
                version_tag=item.version_tag,
                from_counterpart=False,
            )
        )

    expected = ExpectedAlbumTrack(
        title=row.title,
        artists=tuple(c.name for c in eff_credits),
        album_id=row.album_ref.id if row.album_ref else None,
        album_title=row.album_title,
        expected_duration_ms=row.duration_ms,
    )
    best_search = select_best_playlist_audio_candidate(
        expected,
        search_candidates,
        source_is_omv=True,
    )
    if best_search is None:
        return None
    cand, _ = best_search
    matched_song = song_by_vid[cand.video_id]
    return _PlaylistCounterpartInfo(
        atv_vid=cand.video_id,
        duration_ms=matched_song.duration_ms,
        album_ref=matched_song.album,
        art=matched_song.art,
        credits=list(matched_song.artists),
        title=matched_song.title,
    )


def _playlist_counterpart_matches_row(row: _RawPlaylistRow, candidate: _PlaylistCounterpartInfo) -> bool:
    if not row.credits or not candidate.credits or not candidate.title:
        return False
    if row.album_ref and (not candidate.album_ref or (row.album_ref.provider, row.album_ref.id) != (candidate.album_ref.provider, candidate.album_ref.id)):
        return False
    expected = ExpectedAlbumTrack(title=row.title, artists=tuple(c.name for c in row.credits))
    audio = AlbumTrackCandidate(
        video_id=candidate.atv_vid, title=candidate.title,
        artists=tuple(c.name for c in candidate.credits), video_type="MUSIC_VIDEO_TYPE_ATV",
        album_id=candidate.album_ref.id if candidate.album_ref else None,
        album_title=candidate.album_title, duration_ms=candidate.duration_ms, from_counterpart=True,
    )
    # The original duration can describe a narrative video, not the song.
    return score_playlist_audio_candidate(expected, audio, source_is_omv=True).accepted


def _is_playlist_candidate_resolved(
    vid: str,
    vtype_map: dict[str, str],
    counterpart_map: dict[str, _PlaylistCounterpartInfo],
) -> bool:
    if vid in counterpart_map:
        return True
    confirmed = vtype_map.get(vid)
    return confirmed == "MUSIC_VIDEO_TYPE_ATV" or confirmed in _PLAYLIST_EXCLUDED_VTYPES


def _row_needs_fallback_verification(session: InnertubePlaylistSession, row: _RawPlaylistRow) -> bool:
    if not _VIDEO_ID_RE.fullmatch(row.vid):
        return False
    if row.vtype not in (None, "MUSIC_VIDEO_TYPE_OMV"):
        return False
    if _is_playlist_candidate_resolved(row.vid, session.vtype_map, session.counterpart_map):
        return False
    if row.vid in session.fetched_fallback_vids:
        return False
    if row.vtype == "MUSIC_VIDEO_TYPE_OMV" or session.vtype_map.get(row.vid) == "MUSIC_VIDEO_TYPE_OMV":
        query_key = _playlist_search_query_key(row.title, row.credits, row.album_title)
        if query_key is not None and query_key in session.search_results_cache:
            return False
    return True


def _classify_and_append_playlist_row(session: InnertubePlaylistSession, row: _RawPlaylistRow) -> None:
    eff_vtype = row.vtype
    cp_info = session.counterpart_map.get(row.vid)
    if cp_info is not None and not _playlist_counterpart_matches_row(row, cp_info):
        cp_info = None
    confirmed_vtype = session.vtype_map.get(row.vid)
    eff_credits = list(row.credits)
    eff_duration_ms = row.duration_ms
    eff_album_ref = row.album_ref
    eff_art = row.art
    cp_audio_id: str | None = None
    cp_verified = False

    if (
        cp_info is None
        and row.vid not in session.fetched_fallback_vids
        and (eff_vtype == "MUSIC_VIDEO_TYPE_OMV" or confirmed_vtype == "MUSIC_VIDEO_TYPE_OMV")
    ):
        query_key = _playlist_search_query_key(row.title, eff_credits, row.album_title)
        if query_key is not None and query_key in session.search_results_cache:
            matched_cp = _resolve_playlist_row_from_search_items(
                row,
                eff_credits,
                session.search_results_cache[query_key],
            )
            session.fetched_fallback_vids.add(row.vid)
            if matched_cp is not None and matched_cp.atv_vid != row.vid and matched_cp.credits:
                cp_info = matched_cp
                session.counterpart_map.setdefault(row.vid, matched_cp)
                session.diagnostics.fallback_resolved_search_atv += 1
            else:
                session.diagnostics.fallback_unresolved += 1

    if cp_info is not None and not _playlist_counterpart_matches_row(row, cp_info):
        cp_info = None

    if eff_vtype == "MUSIC_VIDEO_TYPE_OMV":
        if cp_info is not None and cp_info.atv_vid != row.vid and cp_info.credits:
            cp_audio_id = cp_info.atv_vid
            cp_verified = True
            if not eff_credits:
                eff_credits = list(cp_info.credits)
    elif eff_vtype is None:
        if confirmed_vtype == "MUSIC_VIDEO_TYPE_ATV":
            eff_vtype = "MUSIC_VIDEO_TYPE_ATV"
            atv_meta = session.atv_meta_map.get(row.vid)
            if atv_meta is not None:
                if not eff_credits and atv_meta.credits:
                    eff_credits = list(atv_meta.credits)
                if eff_duration_ms is None and atv_meta.duration_ms is not None:
                    eff_duration_ms = atv_meta.duration_ms
                if eff_album_ref is None and atv_meta.album_ref is not None:
                    eff_album_ref = atv_meta.album_ref
        elif confirmed_vtype in _PLAYLIST_EXCLUDED_VTYPES:
            eff_vtype = confirmed_vtype
        elif cp_info is not None and cp_info.atv_vid != row.vid and cp_info.credits:
            eff_vtype = "MUSIC_VIDEO_TYPE_OMV"
            cp_audio_id = cp_info.atv_vid
            cp_verified = True
            if not eff_credits:
                eff_credits = list(cp_info.credits)
        elif confirmed_vtype is not None:
            eff_vtype = confirmed_vtype

    is_user_video = eff_vtype in ("MUSIC_VIDEO_TYPE_UGC", "MUSIC_VIDEO_TYPE_PODCAST_EPISODE")
    is_short = eff_vtype == "MUSIC_VIDEO_TYPE_SHORT"
    is_video_live = eff_vtype == "MUSIC_VIDEO_TYPE_LIVE"

    verdict = classify_track_evidence(
        TrackEvidence(
            item_id=row.vid,
            has_artist_credit=bool(eff_credits),
            video_type=eff_vtype,
            is_user_video=is_user_video,
            is_short=is_short,
            is_video_live=is_video_live,
            counterpart_audio_id=cp_audio_id,
            counterpart_verified=cp_verified,
        )
    )

    if verdict.publish and verdict.resolved_id:
        resolved_id = verdict.resolved_id
        resolved_cp = cp_info if cp_verified else None
        if resolved_cp is not None and resolved_id == resolved_cp.atv_vid:
            song_duration_ms = (
                resolved_cp.duration_ms if resolved_cp.duration_ms is not None else eff_duration_ms
            )
            song_album = eff_album_ref or resolved_cp.album_ref
            # A video row's thumbnail is not the recording's artwork. Only use
            # the counterpart artwork when it identifies the same edition.
            same_edition = bool(eff_album_ref and resolved_cp.album_ref and
                                resolved_cp.album_ref.id == eff_album_ref.id)
            song_art = resolved_cp.art if same_edition else None
        else:
            song_duration_ms = eff_duration_ms
            song_album = eff_album_ref
            song_art = eff_art if eff_vtype == "MUSIC_VIDEO_TYPE_ATV" else None

        playable = bool(_VIDEO_ID_RE.fullmatch(resolved_id))
        song = Song(
            ref=SongRef(provider=PROVIDER_ID, id=resolved_id),
            title=row.title,
            art=song_art,
            artists=eff_credits,
            album=song_album,
            duration_ms=song_duration_ms,
            explicit=row.explicit,
            available=True,
            can_stream=playable,
            can_save_offline=playable,
            can_export=False,
        )
        stable_eid = (row.eid or "").strip() or derive_playlist_entry_id(
            session.playlist.ref, row.position, row.vid
        )
        session.accepted_entries.append(Entry(entry_id=stable_eid, position=row.position, song=song, catalog_source_id=row.vid))
    elif eff_vtype not in _PLAYLIST_EXCLUDED_VTYPES and bool((row.title or "").strip()):
        hash_input = f"{session.playlist.ref.id}|{row.position}|{row.vid}|{row.title}"
        hash12 = hashlib.sha256(hash_input.encode("utf-8")).hexdigest()[:12]
        unavail_id = f"unavail_{hash12}"
        unavailable_song = Song(
            ref=SongRef(provider=PROVIDER_ID, id=unavail_id),
            title=row.title,
            art=None,
            artists=eff_credits,
            album=eff_album_ref,
            duration_ms=None,
            explicit=row.explicit,
            available=False,
            unavailable_reason=(
                _ALBUM_AUDIO_UNAVAILABLE_REASON
                if eff_vtype == "MUSIC_VIDEO_TYPE_OMV"
                else "playlist_audio_unconfirmed"
            ),
            can_stream=False,
            can_save_offline=False,
            can_export=False,
        )
        stable_eid = (row.eid or "").strip() or derive_playlist_entry_id(
            session.playlist.ref, row.position, row.vid
        )
        session.accepted_entries.append(Entry(entry_id=stable_eid, position=row.position, song=unavailable_song, catalog_source_id=row.vid))
        session.diagnostics.unavailable_music_tracks += 1
    else:
        session.legitimately_filtered_positions.append(row.position)


async def open_innertube_playlist_session(
    ctx: Ctx,
    playlist_id: str,
    register_art: ArtRegisterFn,
    remember_artist: ArtistNameRememberFn | None = None,
    *,
    max_items: int = 500,
) -> InnertubePlaylistSession | None:
    browse_id = playlist_id if playlist_id.startswith("VL") else f"VL{playlist_id}"
    deadline = time.monotonic() + _PLAYLIST_FETCH_BUDGET_S
    effective_max = max(1, int(max_items))
    diag = PlaylistVerificationDiagnostics()

    timeout = httpx.Timeout(connect=3.0, read=6.0, write=3.0, pool=3.0)
    async with httpx.AsyncClient(timeout=timeout, trust_env=False) as client:
        remaining = deadline - time.monotonic()
        if remaining <= 0.1:
            return None
        data = await asyncio.wait_for(
            _innertube_post("browse", {"browseId": browse_id}, ctx, client=client),
            timeout=remaining,
        )

        two_col = (data.get("contents") or {}).get("twoColumnBrowseResultsRenderer") or {}
        tabs = two_col.get("tabs") or [{}]
        first_tab = tabs[0] if tabs and isinstance(tabs[0], dict) else {}
        primary_secs = (
            (((first_tab.get("tabRenderer") or {}).get("content") or {})
             .get("sectionListRenderer") or {})
            .get("contents")
            or []
        )

        hdr: dict[str, Any] = {}
        for sec in primary_secs:
            if isinstance(sec, dict) and "musicResponsiveHeaderRenderer" in sec:
                hdr = sec["musicResponsiveHeaderRenderer"] or {}
                break
        if not hdr:
            hdr = (data.get("header") or {}).get("musicDetailHeaderRenderer") or {}

        title = _runs_text(hdr.get("title"))
        if not title:
            return None
        owner = _runs_text(hdr.get("straplineTextOne")) or None
        description = (
            _runs_text(((hdr.get("description") or {}).get("musicDescriptionShelfRenderer") or {}).get("description"))
            or None
        )
        cover = _extract_best_thumb(hdr.get("thumbnail"), "cover", register_art)

        raw_renderers, next_token = _extract_playlist_browse_items_and_token(data, is_continuation=False)
        seen_tokens: set[str] = set()
        pages_fetched = 1
        origin_has_more = False
        origin_window_limited = False
        browse_incomplete = False

        while next_token and len(raw_renderers) < effective_max and pages_fetched < _PLAYLIST_MAX_BROWSE_PAGES:
            if next_token in seen_tokens:
                origin_has_more = True
                browse_incomplete = True
                break
            remaining = deadline - time.monotonic()
            if remaining <= 0.2:
                origin_has_more = True
                browse_incomplete = True
                break
            seen_tokens.add(next_token)
            try:
                cont_data = await asyncio.wait_for(
                    _innertube_post("browse", {"continuation": next_token}, ctx, client=client),
                    timeout=min(_PLAYLIST_AUX_REQ_TIMEOUT_S, remaining),
                )
            except Exception:
                origin_has_more = True
                browse_incomplete = True
                break
            more_renderers, next_token = _extract_playlist_browse_items_and_token(cont_data, is_continuation=True)
            pages_fetched += 1
            if not more_renderers:
                if next_token:
                    origin_has_more = True
                    browse_incomplete = True
                break
            raw_renderers.extend(more_renderers)

        if len(raw_renderers) > effective_max:
            raw_renderers = raw_renderers[:effective_max]
            origin_has_more = True
            origin_window_limited = True
        elif next_token and next_token not in seen_tokens:
            origin_has_more = True
            if not browse_incomplete and (
                len(raw_renderers) >= effective_max or pages_fetched >= _PLAYLIST_MAX_BROWSE_PAGES
            ):
                origin_window_limited = True
            elif len(raw_renderers) < effective_max:
                browse_incomplete = True

        parsed_rows: list[_RawPlaylistRow] = []
        first_watch_pl: str | None = None

        for pos, rend in enumerate(raw_renderers, start=1):
            flex_cols = rend.get("flexColumns") or []
            fixed_cols = rend.get("fixedColumns") or []
            col0_runs = (
                (((flex_cols[0].get("musicResponsiveListItemFlexColumnRenderer") or {})
                  .get("text") or {})
                 .get("runs") or [])
                if flex_cols and isinstance(flex_cols[0], dict)
                else []
            )
            vid, vtype, watch_pl = _extract_playlist_item_watch_fields(rend, col0_runs)
            if not vid:
                diag.browse_missing_vid += 1
                # Keep the manifest incomplete when an upstream row cannot be
                # represented. Skipping it must not certify the list as full.
                browse_incomplete = True
                continue
            if first_watch_pl is None and watch_pl:
                first_watch_pl = watch_pl

            song_title = "".join(str(r.get("text") or "") for r in col0_runs if isinstance(r, dict)).strip()
            if not song_title:
                browse_incomplete = True
                continue

            sub_runs: list[dict[str, Any]] = []
            for col in flex_cols[1:]:
                if not isinstance(col, dict):
                    continue
                sub_runs.extend(
                    r
                    for r in (
                        ((col.get("musicResponsiveListItemFlexColumnRenderer") or {})
                         .get("text") or {})
                        .get("runs")
                        or []
                    )
                    if isinstance(r, dict)
                )
            for col in fixed_cols:
                if not isinstance(col, dict):
                    continue
                sub_runs.extend(
                    r
                    for r in (
                        ((col.get("musicResponsiveListItemFixedColumnRenderer") or {})
                         .get("text") or {})
                        .get("runs")
                        or []
                    )
                    if isinstance(r, dict)
                )
            credits, album_ref, duration_ms, _, _ = _extract_credits_and_album_from_runs(sub_runs, remember_artist)
            album_title = _extract_album_title_from_runs(sub_runs)
            eid = str((rend.get("playlistItemData") or {}).get("playlistSetVideoId") or "").strip() or None
            song_art = _extract_best_thumb(rend.get("thumbnail"), "cover", register_art)

            if vtype == "MUSIC_VIDEO_TYPE_ATV":
                diag.browse_atv += 1
            elif vtype == "MUSIC_VIDEO_TYPE_OMV":
                diag.browse_omv += 1
            elif vtype in _PLAYLIST_EXCLUDED_VTYPES:
                diag.browse_excluded_vtype += 1
            elif vtype is None:
                diag.browse_unknown_vtype += 1
            if not credits:
                diag.browse_missing_credits += 1

            parsed_rows.append(
                _RawPlaylistRow(
                    position=pos,
                    title=song_title,
                    credits=credits,
                    album_ref=album_ref,
                    art=song_art,
                    duration_ms=duration_ms,
                    explicit=_extract_explicit(rend),
                    vid=vid,
                    vtype=vtype,
                    watch_playlist_id=watch_pl,
                    eid=eid,
                    album_title=album_title,
                )
            )

        diag.browse_pages = pages_fetched
        diag.raw_rows_total = len(parsed_rows)
        diag.pending_raw_rows = len(parsed_rows)
        diag.origin_has_more = origin_has_more
        diag.origin_window_limited = origin_window_limited

        # Step A: batch playlist /next with enablePersistentPlaylistPanel + videoId
        candidate_vids: list[str] = []
        candidate_vid_set: set[str] = set()
        for row in parsed_rows:
            if (
                _VIDEO_ID_RE.fullmatch(row.vid)
                and row.vtype in (None, "MUSIC_VIDEO_TYPE_OMV")
                and row.vid not in candidate_vid_set
            ):
                candidate_vid_set.add(row.vid)
                candidate_vids.append(row.vid)

        vtype_map: dict[str, str] = {}
        counterpart_map: dict[str, _PlaylistCounterpartInfo] = {}
        atv_meta_map: dict[str, _PlaylistCounterpartInfo] = {}

        if candidate_vids and (deadline - time.monotonic()) > 0.2:
            first_candidate_vid = candidate_vids[0]
            stripped_pl_id = playlist_id.removeprefix("VL")
            primary_pl_id = (first_watch_pl or playlist_id).removeprefix("VL")
            alt_pl_id = stripped_pl_id if (first_watch_pl and primary_pl_id != stripped_pl_id) else None
            next_q_token: str | None = None
            q_rows: list[dict[str, Any]] = []

            remaining = deadline - time.monotonic()
            if primary_pl_id and remaining > 0.2:
                try:
                    next_body: dict[str, Any] = {
                        "playlistId": primary_pl_id,
                        "videoId": first_candidate_vid,
                        "enablePersistentPlaylistPanel": True,
                        "isAudioOnly": True,
                    }
                    next_data = await asyncio.wait_for(
                        _innertube_post("next", next_body, ctx, client=client),
                        timeout=min(_PLAYLIST_AUX_REQ_TIMEOUT_S, remaining),
                    )
                    diag.next_batch_pages += 1
                    q_rows, next_q_token = _extract_next_panel_items_and_token(next_data)
                except Exception:
                    q_rows, next_q_token = [], None

            if not q_rows and alt_pl_id and (deadline - time.monotonic()) > 0.2:
                try:
                    alt_body: dict[str, Any] = {
                        "playlistId": alt_pl_id,
                        "videoId": first_candidate_vid,
                        "enablePersistentPlaylistPanel": True,
                        "isAudioOnly": True,
                    }
                    alt_data = await asyncio.wait_for(
                        _innertube_post("next", alt_body, ctx, client=client),
                        timeout=min(_PLAYLIST_AUX_REQ_TIMEOUT_S, deadline - time.monotonic()),
                    )
                    diag.next_batch_pages += 1
                    q_rows, next_q_token = _extract_next_panel_items_and_token(alt_data)
                except Exception:
                    q_rows, next_q_token = [], None

            if q_rows:
                diag.next_batch_rows += len(q_rows)
                v_hits, cp_hits = _index_playlist_next_rows(
                    q_rows,
                    register_art,
                    remember_artist,
                    vtype_map=vtype_map,
                    counterpart_map=counterpart_map,
                    atv_meta_map=atv_meta_map,
                )
                diag.next_batch_vtype_hits += v_hits
                diag.next_batch_counterpart_hits += cp_hits

            seen_next_tokens: set[str] = set()
            next_pages = max(1, diag.next_batch_pages)
            while (
                next_q_token
                and next_pages < _PLAYLIST_MAX_NEXT_PAGES
                and any(
                    not _is_playlist_candidate_resolved(v, vtype_map, counterpart_map)
                    for v in candidate_vids
                )
            ):
                if next_q_token in seen_next_tokens:
                    break
                remaining = deadline - time.monotonic()
                if remaining <= 0.2:
                    break
                seen_next_tokens.add(next_q_token)
                try:
                    cont_next = await asyncio.wait_for(
                        _innertube_post(
                            "next",
                            {
                                "continuation": next_q_token,
                                "enablePersistentPlaylistPanel": True,
                                "isAudioOnly": True,
                            },
                            ctx,
                            client=client,
                        ),
                        timeout=min(_PLAYLIST_AUX_REQ_TIMEOUT_S, remaining),
                    )
                except Exception:
                    break
                q_rows, next_q_token = _extract_next_panel_items_and_token(cont_next)
                next_pages += 1
                diag.next_batch_pages += 1
                if not q_rows:
                    break
                diag.next_batch_rows += len(q_rows)
                v_hits, cp_hits = _index_playlist_next_rows(
                    q_rows,
                    register_art,
                    remember_artist,
                    vtype_map=vtype_map,
                    counterpart_map=counterpart_map,
                    atv_meta_map=atv_meta_map,
                )
                diag.next_batch_vtype_hits += v_hits
                diag.next_batch_counterpart_hits += cp_hits

    pl_ref = PlaylistRef(provider=PROVIDER_ID, id=playlist_id)
    playlist_obj = Playlist(
        ref=pl_ref,
        title=title,
        art=cover,
        owner_name=owner,
        track_count=None,
    )
    return InnertubePlaylistSession(
        playlist=playlist_obj,
        description=description,
        browse_id=browse_id,
        is_ytm_editorial=browse_id.startswith("VLRDCLAK"),
        raw_rows=parsed_rows,
        vtype_map=vtype_map,
        counterpart_map=counterpart_map,
        atv_meta_map=atv_meta_map,
        verified_up_to_index=0,
        accepted_entries=[],
        legitimately_filtered_positions=[],
        origin_has_more=origin_has_more,
        origin_window_limited=origin_window_limited,
        browse_incomplete=browse_incomplete,
        diagnostics=diag,
        ctx_locale=ctx.locale,
        ctx_market=ctx.market,
        register_art=register_art,
        remember_artist=remember_artist,
    )


async def advance_innertube_playlist_session(
    session: InnertubePlaylistSession,
    ctx: Ctx,
    *,
    target_accepted_count: int,
    max_validation_details: int = 8,
) -> tuple[bool, bool]:
    budget = ValidationBudget(max_details=max_validation_details)
    deadline = time.monotonic() + _PLAYLIST_FETCH_BUDGET_S
    session.diagnostics.budget_max = max_validation_details
    budget_used_this_step = 0
    step_error = False
    errored_vids: set[str] = set()
    sem = asyncio.Semaphore(_PLAYLIST_NEXT_FALLBACK_CONCURRENCY)
    timeout = httpx.Timeout(connect=3.0, read=6.0, write=3.0, pool=3.0)

    skip_omv_next = (
        session.diagnostics.next_batch_rows > 0
        and session.diagnostics.next_batch_counterpart_hits == 0
    )

    async with httpx.AsyncClient(timeout=timeout, trust_env=False) as client:
        async def _fetch_single_fallback(row: _RawPlaylistRow) -> None:
            nonlocal step_error
            vid = row.vid
            watch_pl = row.watch_playlist_id
            async with sem:
                need_next = row.vtype is None or (row.vtype == "MUSIC_VIDEO_TYPE_OMV" and not skip_omv_next)
                if need_next:
                    rem = deadline - time.monotonic()
                    if rem <= 0.2:
                        errored_vids.add(vid)
                        step_error = True
                        session.diagnostics.fallback_errors += 1
                        return
                    try:
                        v_data = await asyncio.wait_for(
                            _innertube_post(
                                "next",
                                {
                                    "videoId": vid,
                                    "playlistId": watch_pl or f"RDAMVM{vid}",
                                    "enablePersistentPlaylistPanel": True,
                                    "isAudioOnly": True,
                                },
                                ctx,
                                client=client,
                            ),
                            timeout=min(_PLAYLIST_AUX_REQ_TIMEOUT_S, rem),
                        )
                    except Exception:
                        errored_vids.add(vid)
                        step_error = True
                        session.diagnostics.fallback_errors += 1
                        return

                    q_rows = _extract_next_queue_items(v_data)
                    _index_playlist_next_rows(
                        q_rows,
                        session.register_art,
                        session.remember_artist,
                        vtype_map=session.vtype_map,
                        counterpart_map=session.counterpart_map,
                        atv_meta_map=session.atv_meta_map,
                    )
                    if vid in session.counterpart_map:
                        session.fetched_fallback_vids.add(vid)
                        session.diagnostics.fallback_resolved_counterpart += 1
                        return
                    if session.vtype_map.get(vid) == "MUSIC_VIDEO_TYPE_ATV":
                        session.fetched_fallback_vids.add(vid)
                        session.diagnostics.fallback_resolved_atv += 1
                        return
                    if session.vtype_map.get(vid) in _PLAYLIST_EXCLUDED_VTYPES:
                        session.fetched_fallback_vids.add(vid)
                        session.diagnostics.fallback_resolved_excluded += 1
                        return

                is_omv = (
                    row.vtype == "MUSIC_VIDEO_TYPE_OMV"
                    or session.vtype_map.get(vid) == "MUSIC_VIDEO_TYPE_OMV"
                )
                if not is_omv:
                    session.fetched_fallback_vids.add(vid)
                    session.diagnostics.fallback_unresolved += 1
                    return

                if not row.credits or not (row.title or "").strip():
                    session.fetched_fallback_vids.add(vid)
                    session.diagnostics.fallback_unresolved += 1
                    return

                query_key = _playlist_search_query_key(row.title, row.credits, row.album_title)
                if query_key is not None and query_key in session.search_results_cache:
                    matched_cp = _resolve_playlist_row_from_search_items(
                        row,
                        row.credits,
                        session.search_results_cache[query_key],
                    )
                    session.fetched_fallback_vids.add(vid)
                    if matched_cp is not None and matched_cp.atv_vid != vid:
                        session.counterpart_map[vid] = matched_cp
                        session.diagnostics.fallback_resolved_search_atv += 1
                    else:
                        session.diagnostics.fallback_unresolved += 1
                    return

                rem = deadline - time.monotonic()
                if rem <= 0.2:
                    errored_vids.add(vid)
                    step_error = True
                    session.diagnostics.fallback_errors += 1
                    return

                search_q = _playlist_search_query(row.title, row.credits, row.album_title)
                if not search_q:
                    session.fetched_fallback_vids.add(vid)
                    session.diagnostics.fallback_unresolved += 1
                    return

                try:
                    if getattr(fetch_innertube_search, "_accepts_client", False):
                        search_coro = fetch_innertube_search(
                            ctx,
                            search_q,
                            "songs",
                            8,
                            session.register_art,
                            session.remember_artist,
                            client=client,
                        )
                    else:
                        search_coro = fetch_innertube_search(
                            ctx,
                            search_q,
                            "songs",
                            8,
                            session.register_art,
                            session.remember_artist,
                        )
                    search_items = await asyncio.wait_for(
                        search_coro,
                        timeout=min(_PLAYLIST_AUX_REQ_TIMEOUT_S, rem),
                    )
                except Exception:
                    errored_vids.add(vid)
                    step_error = True
                    session.diagnostics.fallback_errors += 1
                    return

                raw_songs = [
                    item
                    for item in search_items
                    if isinstance(item, Song) and _VIDEO_ID_RE.fullmatch(item.ref.id)
                ]
                if query_key is not None:
                    session.search_results_cache[query_key] = raw_songs

                matched_cp = _resolve_playlist_row_from_search_items(row, row.credits, raw_songs)
                session.fetched_fallback_vids.add(vid)
                if matched_cp is not None:
                    session.counterpart_map[vid] = matched_cp
                    session.diagnostics.fallback_resolved_search_atv += 1
                else:
                    session.diagnostics.fallback_unresolved += 1

        while (
            session.verified_up_to_index < len(session.raw_rows)
            and len(session.accepted_entries) < target_accepted_count
        ):
            row = session.raw_rows[session.verified_up_to_index]
            if row.vid in errored_vids:
                break
            if not _row_needs_fallback_verification(session, row):
                _classify_and_append_playlist_row(session, row)
                session.verified_up_to_index += 1
                continue

            if budget.exhausted or (deadline - time.monotonic()) <= 0.2:
                break

            # Look ahead in order to form a small concurrent batch within remaining budget
            needed_entries = max(1, target_accepted_count - len(session.accepted_entries))
            batch_cap = min(budget.remaining, _PLAYLIST_NEXT_FALLBACK_CONCURRENCY, needed_entries)
            batch: list[_RawPlaylistRow] = []
            batch_vids: set[str] = set()
            batch_search_keys: set[str] = set()
            scan_idx = session.verified_up_to_index
            while scan_idx < len(session.raw_rows) and len(batch) < batch_cap:
                cand_row = session.raw_rows[scan_idx]
                scan_idx += 1
                if cand_row.vid in batch_vids or cand_row.vid in errored_vids:
                    continue
                if not _row_needs_fallback_verification(session, cand_row):
                    continue
                cand_search_key: str | None = None
                if cand_row.vtype == "MUSIC_VIDEO_TYPE_OMV":
                    cand_search_key = _playlist_search_query_key(
                        cand_row.title,
                        cand_row.credits,
                        cand_row.album_title,
                    )
                    if cand_search_key is not None and cand_search_key in batch_search_keys:
                        continue
                if not budget.try_consume():
                    break
                budget_used_this_step += 1
                batch_vids.add(cand_row.vid)
                if cand_search_key is not None:
                    batch_search_keys.add(cand_search_key)
                batch.append(cand_row)

            if not batch:
                break

            await asyncio.gather(*(_fetch_single_fallback(cand_row) for cand_row in batch))

    session.diagnostics.budget_used_last_step = budget_used_this_step
    session.diagnostics.budget_used_total += budget_used_this_step
    session.diagnostics.verified_up_to_index = session.verified_up_to_index
    session.diagnostics.pending_raw_rows = max(0, len(session.raw_rows) - session.verified_up_to_index)
    session.diagnostics.accepted_total = len(session.accepted_entries)
    session.diagnostics.legitimately_filtered_total = len(session.legitimately_filtered_positions)

    _LOGGER.info(
        "ytmusic_playlist_diagnostics %s",
        json.dumps(
            {"playlist_id": session.playlist.ref.id, **asdict(session.diagnostics)},
            sort_keys=True,
        ),
    )

    if step_error:
        session.step_had_retryable_error = True
    has_pending_verification = session.verified_up_to_index < len(session.raw_rows)
    step_had_retryable_error = step_error or session.browse_incomplete
    return has_pending_verification, step_had_retryable_error


async def fetch_innertube_playlist(
    ctx: Ctx,
    playlist_id: str,
    limit: int,
    register_art: ArtRegisterFn,
    remember_artist: ArtistNameRememberFn | None = None,
    *,
    max_items: int = 500,
    truncate_to_limit: bool = True,
) -> tuple[PlaylistDetail, list[Issue], bool] | None:
    effective_max = max(1, int(max_items))
    session = await open_innertube_playlist_session(
        ctx,
        playlist_id,
        register_art,
        remember_artist,
        max_items=effective_max,
    )
    if session is None:
        return None

    has_pending, step_had_retryable_error = await advance_innertube_playlist_session(
        session,
        ctx,
        target_accepted_count=effective_max,
        max_validation_details=8,
    )

    entries = list(session.accepted_entries)
    issues: list[Issue] = []
    if session.legitimately_filtered_positions:
        issues.append(Issue(section="playlist", code="catalog_mixed_collection_filtered", retryable=False))
    if has_pending or step_had_retryable_error or session.browse_incomplete:
        issues.append(Issue(section="playlist", code="catalog_validation_limit", retryable=True))
    if session.origin_window_limited:
        issues.append(Issue(section="playlist", code="catalog_window_limit", retryable=False))
    if not entries and not has_pending and not step_had_retryable_error and not session.browse_incomplete:
        issues.append(Issue(section="playlist", code="catalog_no_verified_music", retryable=False))

    if truncate_to_limit:
        out_items = entries[:limit]
        next_cursor = None
    else:
        out_items = entries[:effective_max]
        next_cursor = (
            _PLAYLIST_ORIGIN_MORE_SENTINEL
            if (session.origin_has_more or len(entries) > effective_max)
            else None
        )

    partial = bool(issues) or session.origin_window_limited or session.origin_has_more or has_pending
    track_count = (
        len(entries)
        if (
            not has_pending
            and not step_had_retryable_error
            and not session.browse_incomplete
            and not session.origin_has_more
            and not session.origin_window_limited
            and not session.legitimately_filtered_positions
        )
        else None
    )

    detail = PlaylistDetail(
        playlist=session.playlist.model_copy(update={"track_count": track_count}),
        description=session.description,
        entries=Page[Entry](items=out_items, next_cursor=next_cursor),
    )
    return detail, issues, partial


async def _fetch_innertube_radio_rows(
    ctx: Ctx,
    video_id: str,
) -> list[dict[str, Any]]:
    if not _VIDEO_ID_RE.fullmatch(video_id):
        return []
    data = await _innertube_post(
        "next",
        {"videoId": video_id, "playlistId": f"RDAMVM{video_id}", "isAudioOnly": True},
        ctx,
    )
    q_items = _extract_next_queue_items(data)
    selected: list[dict[str, Any]] = []
    for row in q_items:
        pairs = _extract_panel_video_renderers(row)
        if not pairs:
            continue
        atv_renderer = next(
            (
                rend
                for rend, _ in pairs
                if _extract_watch_info(rend.get("navigationEndpoint"))[1] == "MUSIC_VIDEO_TYPE_ATV"
            ),
            None,
        )
        selected.append(atv_renderer if atv_renderer is not None else pairs[0][0])
    return selected


def _parse_radio_song(
    renderer: dict[str, Any],
    video_id: str,
    register_art: ArtRegisterFn,
    remember_artist: ArtistNameRememberFn | None,
) -> Song | None:
    _, video_type = _extract_watch_info(renderer.get("navigationEndpoint"))
    title = _runs_text(renderer.get("title"))
    byline_runs = (
        renderer.get("longBylineText", {}).get("runs")
        or renderer.get("shortBylineText", {}).get("runs")
        or []
    )
    credits, album_ref, _, _, _ = _extract_credits_and_album_from_runs(byline_runs, remember_artist)
    verdict = classify_track_evidence(
        TrackEvidence(item_id=video_id, has_artist_credit=bool(credits), video_type=video_type)
    )
    if not verdict.publish or not verdict.resolved_id or not title:
        return None
    return Song(
        ref=SongRef(provider=PROVIDER_ID, id=verdict.resolved_id),
        title=title,
        art=_extract_best_thumb(renderer.get("thumbnail"), "cover", register_art),
        artists=credits,
        album=album_ref,
        duration_ms=_parse_duration_ms(_runs_text(renderer.get("lengthText"))),
        available=True,
        can_stream=True,
        can_save_offline=True,
        can_export=False,
    )


async def fetch_innertube_song(
    ctx: Ctx,
    video_id: str,
    register_art: ArtRegisterFn,
    remember_artist: ArtistNameRememberFn | None = None,
) -> Song | None:
    for renderer in await _fetch_innertube_radio_rows(ctx, video_id):
        if str(renderer.get("videoId") or "").strip() == video_id:
            song = _parse_radio_song(renderer, video_id, register_art, remember_artist)
            if song and song.ref.id == video_id:
                return song
    return None


async def fetch_innertube_radio(
    ctx: Ctx,
    video_id: str,
    limit: int,
    register_art: ArtRegisterFn,
    remember_artist: ArtistNameRememberFn | None = None,
) -> list[Song]:
    songs: list[Song] = []
    seen: set[str] = {video_id}
    for renderer in await _fetch_innertube_radio_rows(ctx, video_id):
        candidate_id = str(renderer.get("videoId") or "").strip()
        if candidate_id in seen or not _VIDEO_ID_RE.fullmatch(candidate_id):
            continue
        song = _parse_radio_song(renderer, candidate_id, register_art, remember_artist)
        if song is None:
            continue
        seen.add(candidate_id)
        songs.append(song)
        if len(songs) >= limit:
            break
    return songs
