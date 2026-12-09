"""Anonymous YouTube Music InnerTube (WEB_REMIX) catalog client.

Zero API keys, zero cookies, zero new dependencies (uses existing ``httpx``).
Provides live read-only discovery for Home, Explore, Moods, Search, Artist,
Album, Playlist, and Radio, while routing all track candidates through the
deterministic Plan 2 editorial evidence classifier.
"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
import hashlib
import re
import time
from typing import Any, Callable

import httpx

from ..music_catalog_engine import (
    CollectionCandidateItem,
    Ctx,
    TrackEvidence,
    classify_collection,
    classify_track_evidence,
    derive_playlist_entry_id,
)
from .album_audio_matcher import (
    AlbumTrackCandidate,
    ExpectedAlbumTrack,
    select_best_album_track_candidate,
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
)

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
    vtype = (
        we.get("watchEndpointMusicSupportedConfigs", {})
        .get("watchEndpointMusicConfig", {})
        .get("musicVideoType")
    )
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
    tabs = (
        data.get("contents", {})
        .get("singleColumnMusicWatchNextResultsRenderer", {})
        .get("tabbedRenderer", {})
        .get("watchNextTabbedResultsRenderer", {})
        .get("tabs")
        or []
    )
    if not tabs or not isinstance(tabs[0], dict):
        return []
    q_items = (
        tabs[0]
        .get("tabRenderer", {})
        .get("content", {})
        .get("musicQueueRenderer", {})
        .get("content", {})
        .get("playlistPanelRenderer", {})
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
    ptype = (
        be.get("browseEndpointContextSupportedConfigs", {})
        .get("browseEndpointContextMusicConfig", {})
        .get("pageType")
    )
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
        name = fallback_names[0]
        slug = _artist_slug(name)
        if remember_artist:
            remember_artist(slug, name)
        credits.append(Credit(name=name, artist=ArtistRef(provider=PROVIDER_ID, id=slug)))

    return credits, album_ref, duration_ms, year, release_type


def _build_client_payload(ctx: Ctx) -> dict[str, Any]:
    hl = "pt" if ctx.locale == "pt-BR" else "en"
    gl = ctx.market if ctx.market != "ZZ" else ("BR" if ctx.locale == "pt-BR" else "US")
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


async def _innertube_post(
    endpoint: str,
    body: dict[str, Any],
    ctx: Ctx,
    client: httpx.AsyncClient | None = None,
) -> dict[str, Any]:
    payload = {"context": _build_client_payload(ctx), **body}
    headers = _build_headers(ctx)
    url = f"{_INNERTUBE_BASE}/{endpoint}?prettyPrint=false"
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


async def fetch_innertube_charts(
    ctx: Ctx,
    limit: int,
    register_art: ArtRegisterFn,
    remember_artist: ArtistNameRememberFn | None = None,
) -> list[Item]:
    """Fetch real market Charts (trending songs from Explore + Top Artists from FEmusic_charts)."""
    timeout = httpx.Timeout(connect=3.0, read=8.0, write=3.0, pool=3.0)
    async with httpx.AsyncClient(timeout=timeout, trust_env=False) as client:
        exp_res, charts_res = await asyncio.gather(
            _innertube_post("browse", {"browseId": "FEmusic_explore"}, ctx, client=client),
            _innertube_post("browse", {"browseId": "FEmusic_charts"}, ctx, client=client),
            return_exceptions=True,
        )

    items: list[Item] = []
    seen: set[tuple[str, str, str]] = set()

    def _add(it: Item | None) -> None:
        if it is None or it.ref.key() in seen:
            return
        seen.add(it.ref.key())
        items.append(it)

    # 1. Trending songs from Explore ("Em alta" / "Trending")
    if isinstance(exp_res, dict):
        for sh in _parse_section_shelves(_extract_single_column_sections(exp_res), register_art, remember_artist):
            for it in sh.items:
                if isinstance(it, Song):
                    _add(it)

    # 2. Top artists & chart playlists from FEmusic_charts
    if isinstance(charts_res, dict):
        for sh in _parse_section_shelves(_extract_single_column_sections(charts_res), register_art, remember_artist):
            for it in sh.items:
                _add(it)

    return items[:limit]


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
                    _add(
                        Song(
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
                    )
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
) -> list[Item]:
    timeout = httpx.Timeout(connect=3.0, read=8.0, write=3.0, pool=3.0)
    async with httpx.AsyncClient(timeout=timeout, trust_env=False) as client:
        if filter_kind in _SEARCH_PARAMS:
            data = await _innertube_post(
                "search",
                {"query": query, "params": _SEARCH_PARAMS[filter_kind]},
                ctx,
                client=client,
            )
            return _parse_search_payload(data, register_art, remember_artist)[:limit]

        # filter == "all": fetch top-result card + songs + albums + artists + playlists in parallel
        reqs = [
            _innertube_post("search", {"query": query}, ctx, client=client),
            _innertube_post("search", {"query": query, "params": _SEARCH_PARAMS["songs"]}, ctx, client=client),
            _innertube_post("search", {"query": query, "params": _SEARCH_PARAMS["albums"]}, ctx, client=client),
            _innertube_post("search", {"query": query, "params": _SEARCH_PARAMS["artists"]}, ctx, client=client),
            _innertube_post("search", {"query": query, "params": _SEARCH_PARAMS["playlists"]}, ctx, client=client),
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


async def fetch_innertube_album(
    ctx: Ctx,
    browse_id: str,
    limit: int,
    register_art: ArtRegisterFn,
    remember_artist: ArtistNameRememberFn | None = None,
) -> AlbumDetail | None:
    data = await _innertube_post("browse", {"browseId": browse_id}, ctx)
    two_col = data.get("contents", {}).get("twoColumnBrowseResultsRenderer") or {}
    primary_secs = (
        two_col.get("tabs", [{}])[0]
        .get("tabRenderer", {})
        .get("content", {})
        .get("sectionListRenderer", {})
        .get("contents")
        or []
    )
    secondary_secs = two_col.get("secondaryContents", {}).get("sectionListRenderer", {}).get("contents") or []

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

    raw_tracks: list[_RawAlbumTrack] = []
    track_sections = secondary_secs or _extract_single_column_sections(data)
    for sec in track_sections:
        if not isinstance(sec, dict) or "musicShelfRenderer" not in sec:
            continue
        for idx, raw in enumerate(sec["musicShelfRenderer"].get("contents") or [], start=1):
            if not isinstance(raw, dict) or "musicResponsiveListItemRenderer" not in raw:
                continue
            rend = raw["musicResponsiveListItemRenderer"]
            flex_cols = rend.get("flexColumns") or []
            fixed_cols = rend.get("fixedColumns") or []
            if not flex_cols:
                continue
            col0_runs = (
                flex_cols[0]
                .get("musicResponsiveListItemFlexColumnRenderer", {})
                .get("text", {})
                .get("runs")
                or []
            )
            track_title = "".join(
                str(r.get("text") or "") for r in col0_runs if isinstance(r, dict)
            ).strip()
            if not track_title:
                continue
            sub_runs: list[dict[str, Any]] = []
            for col in flex_cols[1:]:
                sub_runs.extend(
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
                sub_runs.extend(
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
                sub_runs, remember_artist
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

            raw_tracks.append(
                _RawAlbumTrack(
                    idx=idx,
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
        hash12 = hashlib.sha256(f"{browse_id}|{spec.idx}|{spec.title}".encode("utf-8")).hexdigest()[:12]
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

    async def _resolve_album_track(spec: _RawAlbumTrack) -> AlbumRow:
        # Fast path: track already has verified ATV video_type
        if spec.vid and _VIDEO_ID_RE.fullmatch(spec.vid) and spec.vtype == "MUSIC_VIDEO_TYPE_ATV":
            verdict = classify_track_evidence(
                TrackEvidence(
                    item_id=spec.vid,
                    has_artist_credit=bool(spec.credits),
                    video_type=spec.vtype,
                    from_official_release=True,
                )
            )
            if verdict.publish and verdict.resolved_id:
                return AlbumRow(
                    song=Song(
                        ref=SongRef(provider=PROVIDER_ID, id=verdict.resolved_id),
                        title=spec.title,
                        art=spec.art,
                        artists=spec.credits,
                        album=alb_ref,
                        duration_ms=spec.duration_ms,
                        explicit=spec.explicit,
                        available=True,
                        can_stream=True,
                        can_save_offline=True,
                        can_export=False,
                    ),
                    disc_number=1,
                    track_number=spec.idx,
                )

        expected = ExpectedAlbumTrack(
            title=spec.title,
            artists=tuple(c.name for c in spec.credits),
            album_id=browse_id,
            album_title=title,
            expected_duration_ms=None if spec.vtype == "MUSIC_VIDEO_TYPE_OMV" else spec.duration_ms,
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
                            disc_number=1,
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
                        disc_number=1,
                        track_number=spec.idx,
                    )

        return AlbumRow(song=_make_unavailable_song(spec), disc_number=1, track_number=spec.idx)

    rows = list(await asyncio.gather(*(_resolve_album_track(spec) for spec in raw_tracks)))

    album_obj = Album(
        ref=alb_ref,
        title=title,
        art=cover,
        artists=credits,
        release_type=rel_type,
        year=year,
        track_count=len(rows) if rows else None,
        explicit=explicit,
    )
    return AlbumDetail(
        album=album_obj,
        release_date=str(year) if year else None,
        total_discs=1,
        alternate_editions=[],
        tracks=Page[AlbumRow](items=rows[:limit], next_cursor=None),
    )


async def fetch_innertube_playlist(
    ctx: Ctx,
    playlist_id: str,
    limit: int,
    register_art: ArtRegisterFn,
    remember_artist: ArtistNameRememberFn | None = None,
) -> tuple[PlaylistDetail, list[Issue], bool] | None:
    browse_id = playlist_id if playlist_id.startswith("VL") else f"VL{playlist_id}"
    data = await _innertube_post("browse", {"browseId": browse_id}, ctx)
    two_col = data.get("contents", {}).get("twoColumnBrowseResultsRenderer") or {}
    primary_secs = (
        two_col.get("tabs", [{}])[0]
        .get("tabRenderer", {})
        .get("content", {})
        .get("sectionListRenderer", {})
        .get("contents")
        or []
    )
    secondary_secs = two_col.get("secondaryContents", {}).get("sectionListRenderer", {}).get("contents") or []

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
    owner = _runs_text(hdr.get("straplineTextOne")) or None
    description = _runs_text(hdr.get("description", {}).get("musicDescriptionShelfRenderer", {}).get("description")) or None
    cover = _extract_best_thumb(hdr.get("thumbnail"), "cover", register_art)

    raw_rows: list[dict[str, Any]] = []
    for sec in secondary_secs or _extract_single_column_sections(data):
        if not isinstance(sec, dict):
            continue
        if "musicPlaylistShelfRenderer" in sec:
            raw_rows.extend(sec["musicPlaylistShelfRenderer"].get("contents") or [])
        elif "musicShelfRenderer" in sec:
            raw_rows.extend(sec["musicShelfRenderer"].get("contents") or [])

    pl_ref = PlaylistRef(provider=PROVIDER_ID, id=playlist_id)
    candidates: list[CollectionCandidateItem] = []
    songs_by_pos: dict[int, Song] = {}

    is_ytm_editorial = browse_id.startswith("VLRDCLAK")

    for idx, raw in enumerate(raw_rows, start=1):
        if not isinstance(raw, dict) or "musicResponsiveListItemRenderer" not in raw:
            continue
        rend = raw["musicResponsiveListItemRenderer"]
        overlay_ep = (
            rend.get("overlay", {})
            .get("musicItemThumbnailOverlayRenderer", {})
            .get("content", {})
            .get("musicPlayButtonRenderer", {})
            .get("playNavigationEndpoint")
        )
        vid, vtype = _extract_watch_info(overlay_ep)
        if not vid:
            continue

        flex_cols = rend.get("flexColumns") or []
        fixed_cols = rend.get("fixedColumns") or []
        col0_runs = (
            flex_cols[0].get("musicResponsiveListItemFlexColumnRenderer", {}).get("text", {}).get("runs") or []
            if flex_cols
            else []
        )
        song_title = "".join(str(r.get("text") or "") for r in col0_runs if isinstance(r, dict)).strip()
        if not song_title:
            continue
        sub_runs: list[dict[str, Any]] = []
        for col in flex_cols[1:]:
            sub_runs.extend(
                r
                for r in (
                    col.get("musicResponsiveListItemFlexColumnRenderer", {}).get("text", {}).get("runs") or []
                )
                if isinstance(r, dict)
            )
        for col in fixed_cols:
            sub_runs.extend(
                r
                for r in (
                    col.get("musicResponsiveListItemFixedColumnRenderer", {}).get("text", {}).get("runs") or []
                )
                if isinstance(r, dict)
            )
        credits, album_ref, duration_ms, _, _ = _extract_credits_and_album_from_runs(sub_runs, remember_artist)

        is_podcast = vtype == "MUSIC_VIDEO_TYPE_PODCAST_EPISODE"
        is_ugc = vtype == "MUSIC_VIDEO_TYPE_UGC"
        eid = str(rend.get("playlistItemData", {}).get("playlistSetVideoId") or "").strip() or None
        candidates.append(
            CollectionCandidateItem(
                position=idx,
                entry_id=eid,
                evidence=TrackEvidence(
                    item_id=vid,
                    has_artist_credit=bool(credits),
                    video_type=vtype,
                    is_user_video=is_ugc or is_podcast,
                ),
            )
        )
        song_art = _extract_best_thumb(rend.get("thumbnail"), "cover", register_art) or cover
        songs_by_pos[idx] = Song(
            ref=SongRef(provider=PROVIDER_ID, id=vid),
            title=song_title,
            art=song_art,
            artists=credits,
            album=album_ref,
            duration_ms=duration_ms,
            explicit=_extract_explicit(rend),
            available=True,
            can_stream=bool(_VIDEO_ID_RE.fullmatch(vid)),
            can_save_offline=bool(_VIDEO_ID_RE.fullmatch(vid)),
            can_export=False,
        )

    classification = classify_collection(
        collection_id=playlist_id,
        provider=PROVIDER_ID,
        claimed_as_album=False,
        has_editorial_identity=is_ytm_editorial,
        has_release_credit=False,
        verification_complete=True,
        items=candidates,
        section_name="playlist",
    )

    entries: list[Entry] = []
    for pos, resolved_id, eid in classification.accepted_items:
        song = songs_by_pos.get(pos)
        if song is None:
            continue
        stable_eid = eid or derive_playlist_entry_id(pl_ref, pos, resolved_id)
        entries.append(Entry(entry_id=stable_eid, position=pos, song=song))

    detail = PlaylistDetail(
        playlist=Playlist(
            ref=pl_ref,
            title=title,
            art=cover,
            owner_name=owner,
            track_count=classification.track_count_known,
        ),
        description=description,
        entries=Page[Entry](items=entries[:limit], next_cursor=None),
    )
    return detail, classification.issues, bool(classification.issues)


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
