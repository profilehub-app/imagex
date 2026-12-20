"""Unified Timeline Omni-Search, X Profile/Tweet Metadata Enrichment, and YouTube Discovery Service."""
from __future__ import annotations

import asyncio
from collections import OrderedDict
import json
import logging
import re
import time
from typing import Any, Literal
from urllib.parse import quote, quote_plus, unquote, urlsplit

import httpx
from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel, Field

from ..core.network_profiles import resolve_anti_hotlink_headers

from .connector_autodiscover import (
    autodiscover_connector_for_url,
    delete_local_connector,
    export_connector_bundle,
    import_connector_bundle,
    list_local_connectors_summary,
)
from .connector_registry import (
    CatalogDescriptor,
    ForumDescriptor,
    VideoPortalDescriptor,
    find_connector_for_url,
    get_content_rating_for_source,
    get_connector_descriptor,
    get_native_adapter,
)
from .content_safety_service import SafeModeBlockedError, SafeModeLockedError, get_content_safety_service
from .content_safety_router import raise_safe_mode_blocked, raise_safe_mode_locked
from .forum_board_engine import fetch_board_hierarchy, parse_forum_thread_page
from .gallery_catalog_engine import enrich_catalog_items, list_catalog_directory, read_catalog_gallery_detail
from .video_portal_engine import list_video_portal_directory, read_portal_category_cover
from .profile_directory_transport import DEFAULT_TRANSPORT_HEADERS
from .profile_hub_execution_runtime import PublicHTTPSHttpxTransport
from .integrated_sources_service import (
    clear_integrated_sources,
    get_integrated_source_ids,
    integrate_url,
    list_supported_integration_catalog,
    load_integrated_sources,
    remove_integrated_source,
)
from .timeline_browse_providers import BrowsePageResult, get_browse_provider, list_browse_providers
from .timeline_search_providers import (
    ALL_SEARCH_CATEGORIES,
    SearchCategory,
    SearchPageResult,
    _FXTWITTER_HEADERS,
    _PROFILE_HYDRATION_CACHE as _X_PROFILE_CACHE,
    _POST_HYDRATION_CACHE as _POST_CACHE,
    _clean_x_handle,
    _fetch_x_tweet_info,
    _fetch_x_user_info,
    _parse_fxtwitter_tweet,
    _parse_fxtwitter_user,
    _parse_syndication_tweet,
    _parse_vxtwitter_tweet,
    _upgrade_x_avatar,
    clear_search_caches,
    list_search_providers,
    search_provider_available,
    CatalogSearchProvider,
    ForumSearchProvider,
    VideoPortalSearchProvider,
)
from .timeline_search_ranking import filter_and_rank_search_items
from .profile_hub_workers import (
    _best_yt_thumbnail,
    _extract_yt_initial_data,
    _normalize_yt_relative_date,
    _yt_text,
    extract_portal_grid_albums_lexbor,
    extract_portal_grid_videos_lexbor,
    extract_portal_tube_videos_lexbor,
    extract_portal_state_videos_lexbor,
    extract_youtube_videos_lexbor,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/profile-hub/timeline", tags=["timeline-omni"])

# In-memory bounded TTL caches so repeated timeline renders and profile opens are instantaneous.
_OMNI_SEARCH_CACHE: OrderedDict[str, tuple[float, dict[str, Any]]] = OrderedDict()
_DIRECTORY_COVER_CACHE: OrderedDict[str, tuple[float, dict[str, Any]]] = OrderedDict()
_RECOMMENDATION_CACHE: OrderedDict[str, tuple[float, dict[str, Any]]] = OrderedDict()

_CACHE_TTL_SECONDS = 600.0  # 10 minutes
_MAX_CACHE_ENTRIES = 128


def _available_timeline_search_providers():
    available = []
    for provider in list_search_providers():
        if search_provider_available(provider):
            available.append(provider)
            continue
        conn = get_connector_descriptor(provider.capabilities.source_id)
        if isinstance(conn, CatalogDescriptor):
            available.append(CatalogSearchProvider(conn))
        elif isinstance(conn, ForumDescriptor):
            available.append(ForumSearchProvider(conn))
        elif isinstance(conn, VideoPortalDescriptor):
            available.append(VideoPortalSearchProvider(conn))
    return available


def _cache_get(cache: OrderedDict[str, tuple[float, dict[str, Any]]], key: str, ttl: float) -> dict[str, Any] | None:
    entry = cache.get(key)
    if not entry:
        return None
    if (time.time() - entry[0]) >= ttl:
        cache.pop(key, None)
        return None
    cache.move_to_end(key)
    return entry[1]


def _cache_put(cache: OrderedDict[str, tuple[float, dict[str, Any]]], key: str, payload: dict[str, Any], ttl: float) -> None:
    now = time.time()
    cache[key] = (now, payload)
    cache.move_to_end(key)
    expired = [k for k, (ts, _) in cache.items() if (now - ts) >= ttl]
    for k in expired:
        cache.pop(k, None)
    while len(cache) > _MAX_CACHE_ENTRIES:
        cache.popitem(last=False)


def _connector_origins(conn: CatalogDescriptor | ForumDescriptor | VideoPortalDescriptor | None) -> list[str]:
    if conn is None:
        return []
    origins: list[str] = []
    seen: set[str] = set()
    for raw in [conn.effective_base_url(), *(f"https://{d.removeprefix('*.')}" for d in conn.domains)]:
        val = (raw or "").strip().rstrip("/")
        if val and val not in seen:
            seen.add(val)
            origins.append(val)
    return origins


class XBatchEnrichItem(BaseModel):
    id: str = ""
    handle: str = ""


class XBatchEnrichRequest(BaseModel):
    items: list[XBatchEnrichItem] = Field(default_factory=list)
    handles: list[str] = Field(default_factory=list)


def _live_source() -> tuple[str, str]:
    from .integrated_sources_service import get_builtin_source

    for provider in list_search_providers():
        if provider.capabilities.supports_live_connector:
            source_id = provider.capabilities.source_id
            source = get_builtin_source(source_id)
            if source:
                return source_id, str(source["originUrl"]).rstrip("/")
    return "", ""


def clear_timeline_omni_caches() -> None:
    _OMNI_SEARCH_CACHE.clear()
    _BROWSE_CACHE.clear()
    _DIRECTORY_COVER_CACHE.clear()
    _RECOMMENDATION_CACHE.clear()
    _POST_THREAD_CACHE.clear()
    clear_search_caches()


_X_JSON_CLIENT: httpx.AsyncClient | None = None
_X_JSON_CLIENT_CLS: Any = None


def _get_x_json_client() -> httpx.AsyncClient:
    global _X_JSON_CLIENT, _X_JSON_CLIENT_CLS
    if (
        _X_JSON_CLIENT is None
        or _X_JSON_CLIENT.is_closed
        or _X_JSON_CLIENT_CLS is not httpx.AsyncClient
    ):
        _X_JSON_CLIENT = httpx.AsyncClient(
            limits=httpx.Limits(max_connections=32, max_keepalive_connections=16, keepalive_expiry=30.0),
            timeout=httpx.Timeout(10.0, connect=6.0, read=10.0, write=10.0, pool=8.0),
            follow_redirects=True,
            headers={
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
                "Accept": "application/json",
            },
        )
        _X_JSON_CLIENT_CLS = httpx.AsyncClient
    return _X_JSON_CLIENT


@router.get("/x-profile-info")
async def get_x_profile_info(handle: str = Query(..., min_length=1)):
    clean = _clean_x_handle(handle)
    if not clean:
        return {"ok": False, "profile": None}
    safety = get_content_safety_service()
    source_id, origin = _live_source()
    if safety.is_enabled():
        safety.assert_source_allowed(source_id)
        verdict = safety.classify_creator({"handle": clean, "source": source_id, "url": f"{origin}/{clean}"})
        if verdict.is_nsfw:
            raise_safe_mode_blocked(verdict.reason)
    if isinstance(httpx.AsyncClient, type):
        profile = await _fetch_x_user_info(_get_x_json_client(), clean)
    else:
        headers = {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
            "Accept": "application/json",
        }
        async with httpx.AsyncClient(timeout=8.0, follow_redirects=True, headers=headers) as client:
            profile = await _fetch_x_user_info(client, clean)
    if safety.is_enabled() and isinstance(profile, dict):
        verdict = safety.classify_creator({**profile, "source": source_id, "url": f"{origin}/{clean}"})
        if verdict.is_nsfw:
            raise_safe_mode_blocked(verdict.reason)
    return {"ok": bool(profile), "profile": profile}


@router.post("/x-batch-enrich")
async def batch_enrich_x_items(req: XBatchEnrichRequest):
    safety = get_content_safety_service()
    source_id, origin = _live_source()
    if safety.is_enabled():
        safety.assert_source_allowed(source_id)
    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        "Accept": "application/json",
    }
    tweets_out: dict[str, dict[str, Any]] = {}
    profiles_out: dict[str, dict[str, Any]] = {}
    sem = asyncio.Semaphore(8)
    from contextlib import asynccontextmanager

    @asynccontextmanager
    async def _borrow_x_client():
        if isinstance(httpx.AsyncClient, type):
            yield _get_x_json_client()
        else:
            async with httpx.AsyncClient(timeout=8.0, follow_redirects=True, headers=headers) as temp_client:
                yield temp_client

    async with _borrow_x_client() as client:
        async def _enrich_tweet(item: XBatchEnrichItem):
            if safety.is_enabled() and item.handle:
                ch = _clean_x_handle(item.handle)
                if ch and safety.classify_creator({"handle": ch, "source": source_id, "url": f"{origin}/{ch}"}).is_nsfw:
                    return
            async with sem:
                info = await _fetch_x_tweet_info(client, item.handle, item.id)
                if info and info.get("id"):
                    if safety.is_enabled() and safety.classify_library_item({**info, "platform": source_id}).is_nsfw:
                        return
                    tweets_out[info["id"]] = info
                    prof = info.get("profile")
                    if isinstance(prof, dict) and prof.get("handle"):
                        if not safety.is_enabled() or not safety.classify_creator({**prof, "source": source_id}).is_nsfw:
                            profiles_out[prof["handle"].lstrip("@").lower()] = prof

        async def _enrich_handle(h: str):
            clean = _clean_x_handle(h)
            if not clean:
                return
            if safety.is_enabled() and safety.classify_creator({"handle": clean, "source": source_id, "url": f"{origin}/{clean}"}).is_nsfw:
                return
            async with sem:
                prof = await _fetch_x_user_info(client, clean)
                if prof and (not safety.is_enabled() or not safety.classify_creator({**prof, "source": source_id, "url": f"{origin}/{clean}"}).is_nsfw):
                    profiles_out[clean.lower()] = prof

        tweet_items = [it for it in req.items[:24] if it.id]
        handle_set = {
            _clean_x_handle(h).lower()
            for h in ([*(it.handle for it in req.items if not it.id), *req.handles])
            if _clean_x_handle(h)
        }
        await asyncio.gather(
            *(_enrich_tweet(it) for it in tweet_items),
            *(_enrich_handle(h) for h in list(handle_set)[:20]),
            return_exceptions=True,
        )

    return {"ok": True, "tweets": tweets_out, "profiles": profiles_out}


def _extract_youtube_search_results(html: str, query_str: str) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Extract rich video/shorts posts and channel creators from YouTube search results."""
    data = _extract_yt_initial_data(html)
    posts: list[dict[str, Any]] = []
    creators: list[dict[str, Any]] = []
    seen_videos: set[str] = set()
    seen_channels: set[str] = set()
    if not data:
        return posts, creators

    def walk(node: Any):
        if isinstance(node, list):
            for item in node:
                walk(item)
            return
        if not isinstance(node, dict):
            return

        if "channelRenderer" in node and isinstance(node["channelRenderer"], dict):
            cr = node["channelRenderer"]
            ch_id = str(cr.get("channelId") or "").strip()
            ch_name = _yt_text(cr.get("title"))
            nav_ep = ((cr.get("navigationEndpoint") or {}).get("browseEndpoint") or {})
            canonical_base = str(nav_ep.get("canonicalBaseUrl") or "").strip()
            ch_url = f"https://www.youtube.com{canonical_base}" if canonical_base.startswith("/") else (
                f"https://www.youtube.com/channel/{ch_id}" if ch_id else ""
            )
            if ch_url and ch_url not in seen_channels and ch_name:
                seen_channels.add(ch_url)
                av, _, _ = _best_yt_thumbnail(cr.get("thumbnail"))
                if av and av.startswith("//"):
                    av = f"https:{av}"
                sub_text = _yt_text(cr.get("videoCountText")) or _yt_text(cr.get("subscriberCountText"))
                handle = canonical_base.lstrip("/") if canonical_base.startswith("/@") else f"@{re.sub(r'[^a-z0-9_.-]+', '', ch_name.lower())}"
                creators.append({
                    "id": f"search-yt-ch-{ch_id or len(creators)+1}",
                    "name": ch_name,
                    "handle": handle,
                    "avatar": av or "",
                    "profileUrl": ch_url,
                    "site": "youtube",
                    "verified": bool(cr.get("ownerBadges")),
                    "bio": _yt_text(cr.get("descriptionSnippet")),
                    "stats": {"subscribers": sub_text} if sub_text else {},
                })
            return

        if "videoRenderer" in node and isinstance(node["videoRenderer"], dict):
            vr = node["videoRenderer"]
            v_id = str(vr.get("videoId") or "").strip()
            if v_id and v_id not in seen_videos:
                seen_videos.add(v_id)
                v_title = _yt_text(vr.get("title"))
                v_thumb, _, _ = _best_yt_thumbnail(vr.get("thumbnail"))
                v_dur = _yt_text(vr.get("lengthText"))
                v_views = _yt_text(vr.get("shortViewCountText")) or _yt_text(vr.get("viewCountText"))
                v_time = _normalize_yt_relative_date(_yt_text(vr.get("publishedTimeText")))
                owner_name = _yt_text(vr.get("ownerText")) or _yt_text(vr.get("longBylineText")) or "YouTube"
                owner_runs = ((vr.get("ownerText") or {}).get("runs") or (vr.get("longBylineText") or {}).get("runs") or [])
                owner_path = ""
                if owner_runs and isinstance(owner_runs[0], dict):
                    owner_path = str(
                        (((owner_runs[0].get("navigationEndpoint") or {}).get("browseEndpoint") or {}).get("canonicalBaseUrl"))
                        or (((owner_runs[0].get("navigationEndpoint") or {}).get("commandMetadata") or {}).get("webCommandMetadata") or {}).get("url")
                        or ""
                    ).strip()
                owner_url = f"https://www.youtube.com{owner_path}" if owner_path.startswith("/") else "https://www.youtube.com"
                owner_handle = owner_path.lstrip("/") if owner_path.startswith("/@") else f"@{re.sub(r'[^a-z0-9_.-]+', '', owner_name.lower()) or 'youtube'}"
                ch_thumb_r = (
                    ((vr.get("channelThumbnailSupportedRenderers") or {}).get("channelThumbnailWithLinkRenderer") or {}).get("thumbnail")
                    or {}
                )
                owner_avatar, _, _ = _best_yt_thumbnail(ch_thumb_r)
                if owner_avatar and owner_avatar.startswith("//"):
                    owner_avatar = f"https:{owner_avatar}"
                is_short = False
                nav_url = str(
                    (((vr.get("navigationEndpoint") or {}).get("commandMetadata") or {}).get("webCommandMetadata") or {}).get("url")
                    or ""
                )
                if "/shorts/" in nav_url or v_dur.lower() == "shorts":
                    is_short = True
                orig_url = f"https://www.youtube.com/shorts/{v_id}" if is_short else f"https://www.youtube.com/watch?v={v_id}"
                posts.append({
                    "id": f"omni-yt-{v_id}",
                    "creatorId": owner_url if owner_url != "https://www.youtube.com" else f"yt:{owner_handle}",
                    "creatorName": owner_name,
                    "creatorHandle": owner_handle,
                    "creatorAvatar": owner_avatar or "",
                    "creatorVerified": bool(vr.get("ownerBadges")),
                    "type": "video",
                    "source": "youtube",
                    "youtubeId": v_id,
                    "isShort": is_short,
                    "videoUrl": f"/api/proxy-video-stream?url={quote(orig_url, safe='')}",
                    "originalUrl": orig_url,
                    "sourcePage": owner_url if owner_url != "https://www.youtube.com" else undefined_or_none(None),
                    "thumbnail": v_thumb or f"https://i.ytimg.com/vi/{v_id}/hqdefault.jpg",
                    "title": v_title or f"Video {v_id}",
                    "duration": v_dur or ("Shorts" if is_short else ""),
                    "views": v_views or "",
                    "resolution": "1080p",
                    "comments": [],
                    "likes": None,
                    "liked": False,
                    "favorited": False,
                    "saved": False,
                    "date": v_time or "",
                })
            return

        if "shortsLockupViewModel" in node and isinstance(node["shortsLockupViewModel"], dict):
            slm = node["shortsLockupViewModel"]
            tap = ((slm.get("onTap") or {}).get("innertubeCommand") or {}).get("reelWatchEndpoint") or {}
            v_id = str(tap.get("videoId") or "").strip()
            if v_id and v_id not in seen_videos:
                seen_videos.add(v_id)
                v_title = _yt_text((slm.get("overlayMetadata") or {}).get("primaryText"))
                v_views = _yt_text((slm.get("overlayMetadata") or {}).get("secondaryText"))
                v_thumb, _, _ = _best_yt_thumbnail(slm.get("thumbnail"))
                orig_url = f"https://www.youtube.com/shorts/{v_id}"
                posts.append({
                    "id": f"omni-yt-short-{v_id}",
                    "creatorId": "yt:shorts",
                    "creatorName": query_str.strip() or "YouTube Shorts",
                    "creatorHandle": "@youtubeshorts",
                    "creatorAvatar": "",
                    "creatorVerified": False,
                    "creatorAttribution": "source_only",
                    "type": "video",
                    "source": "youtube",
                    "youtubeId": v_id,
                    "isShort": True,
                    "videoUrl": f"/api/proxy-video-stream?url={quote(orig_url, safe='')}",
                    "originalUrl": orig_url,
                    "thumbnail": v_thumb or f"https://i.ytimg.com/vi/{v_id}/hqdefault.jpg",
                    "title": v_title or f"Short {v_id}",
                    "duration": "Shorts",
                    "views": v_views or "",
                    "resolution": "1080p",
                    "comments": [],
                    "likes": None,
                    "liked": False,
                    "favorited": False,
                    "saved": False,
                    "date": "",
                })
            return

        for val in node.values():
            if isinstance(val, (dict, list)):
                walk(val)

    walk(data.get("contents") or data)
    if not posts:
        can_v, _ = extract_youtube_videos_lexbor("https://www.youtube.com", data)
        for v in can_v[:20]:
            orig = str(v.get("originalUrl") or "")
            m = re.search(r"(?:[?&]v=|/shorts/)([A-Za-z0-9_-]{8,16})", orig)
            vid = m.group(1) if m else str(v.get("id") or "")
            is_short = "/shorts/" in orig
            posts.append({
                "id": f"omni-yt-{vid}",
                "creatorId": "yt:search",
                "creatorName": query_str.strip() or "YouTube",
                "creatorHandle": "@youtube",
                "creatorAvatar": "",
                "creatorVerified": False,
                "creatorAttribution": "source_only",
                "type": "video",
                "source": "youtube",
                "youtubeId": vid,
                "isShort": is_short,
                "videoUrl": f"/api/proxy-video-stream?url={quote(orig, safe='')}",
                "originalUrl": orig,
                "thumbnail": v.get("thumbnailUrl") or "",
                "title": v.get("title") or "YouTube Video",
                "duration": v.get("duration") or "",
                "views": v.get("views") or "",
                "resolution": "1080p",
                "comments": [],
                "likes": None,
                "liked": False,
                "favorited": False,
                "saved": False,
                "date": v.get("timeAgo") or "",
            })
    return posts[:28], creators[:10]


def undefined_or_none(val: Any) -> Any:
    return val


def _interleave_round_robin(queues: dict[str, list[dict[str, Any]]]) -> list[dict[str, Any]]:
    """Interleave per-source lists 1-by-1 in round-robin order without altering each source's internal ranking."""
    ordered_lists = [lst for lst in queues.values() if lst]
    if not ordered_lists:
        return []
    if len(ordered_lists) == 1:
        return list(ordered_lists[0])
    out: list[dict[str, Any]] = []
    max_len = max(len(lst) for lst in ordered_lists)
    for idx in range(max_len):
        for lst in ordered_lists:
            if idx < len(lst):
                out.append(lst[idx])
    return out


class IntegrateUrlRequest(BaseModel):
    url: str


@router.get("/integrated-sources")
async def get_integrated_sources():
    """Return strictly user-opted-in Timeline sources plus supported adapter catalog metadata."""
    return {
        "ok": True,
        "sources": load_integrated_sources(),
        "supportedCatalog": list_supported_integration_catalog(),
    }


@router.post("/integrate-url")
async def integrate_timeline_source_url(req: IntegrateUrlRequest):
    """Match a pasted network or profile/channel URL to a local adapter or auto-discover structurally."""
    result = integrate_url(req.url)
    if not result.get("ok") and result.get("reason") == "unsupported_domain":
        discovered = await autodiscover_connector_for_url(req.url)
        if discovered.get("ok"):
            result = integrate_url(req.url)
            if result.get("ok") and isinstance(result.get("integration"), dict):
                result["integration"] = {
                    **result["integration"],
                    "autoDiscovered": True,
                    "level": discovered.get("level") or result["integration"].get("level", "network"),
                    "suggestedHandle": discovered.get("suggestedHandle")
                    or result["integration"].get("suggestedHandle"),
                }
        elif discovered.get("reason"):
            result = {
                **result,
                "reason": discovered["reason"],
            }
    if result.get("ok"):
        _BROWSE_CACHE.clear()
        _OMNI_SEARCH_CACHE.clear()
    return result


@router.get("/connectors")
async def list_timeline_local_connectors():
    """List locally stored connectors (auto-discovered or user-imported)."""
    return {"ok": True, "connectors": list_local_connectors_summary()}


@router.get("/connectors/export")
async def export_timeline_local_connectors():
    """Export current local connector bundle JSON."""
    if get_content_safety_service().is_enabled():
        raise_safe_mode_blocked("export_blocked_while_locked")
    return export_connector_bundle()


@router.post("/connectors/import")
async def import_timeline_local_connectors(request: Request):
    """Validate and merge a JSON connector bundle into local connectors config."""
    if get_content_safety_service().is_enabled():
        raise_safe_mode_locked("import_blocked_while_locked")
    raw = await request.body()
    try:
        res = import_connector_bundle(raw)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail={"code": str(exc)}) from exc
    _BROWSE_CACHE.clear()
    _OMNI_SEARCH_CACHE.clear()
    return res


@router.delete("/connectors/{source_id}")
async def remove_timeline_local_connector(source_id: str):
    """Delete a local connector descriptor and refresh runtime caches."""
    res = delete_local_connector(source_id)
    _BROWSE_CACHE.clear()
    _OMNI_SEARCH_CACHE.clear()
    return res


@router.delete("/integrated-sources/{source_id}")
async def delete_integrated_source(source_id: str):
    """Disable an integrated Timeline source and return remaining active integrations."""
    updated = remove_integrated_source(source_id)
    _BROWSE_CACHE.clear()
    _OMNI_SEARCH_CACHE.clear()
    return {"ok": True, "removed": source_id.strip().lower(), "sources": updated}


@router.post("/integrated-sources/reset")
async def reset_all_integrated_sources():
    """Reset all integrated Timeline sources to an empty opt-in state."""
    cleared = clear_integrated_sources()
    _BROWSE_CACHE.clear()
    _OMNI_SEARCH_CACHE.clear()
    return {"ok": True, "sources": cleared}


class OmniSearchRequest(BaseModel):
    query: str
    source: str = "all"
    category: Literal["all", "profiles", "playlists", "videos", "shorts", "albums", "gifs", "posts"] = "all"
    cursors: dict[str, str] | None = None
    options: dict[str, Any] | None = None
    integrated_only: bool = False


@router.get("/search-sources")
async def get_search_sources(integrated_only: bool = Query(default=False)):
    """Return dynamically registered search providers and their supported categories."""
    allowed_ids = get_integrated_source_ids() if integrated_only else None
    safety = get_content_safety_service()
    safe_locked = safety.is_enabled()
    sources_out = []
    for provider in _available_timeline_search_providers():
        sid = provider.capabilities.source_id.lower()
        if allowed_ids is not None and sid not in allowed_ids:
            continue
        conn = get_connector_descriptor(provider.capabilities.source_id)
        native = get_native_adapter(sid)
        domains = (tuple(native.domains) if native else tuple(_connector_origins(conn)))
        verdict = safety.classify_source(sid, domains=domains)
        if safe_locked and verdict.is_nsfw:
            continue
        sources_out.append({
            "id": provider.capabilities.source_id,
            "name": native.display_name if native else provider.capabilities.display_name,
            "categories": list(provider.capabilities.categories),
            "supportsLiveConnector": provider.capabilities.supports_live_connector,
            "iconKind": conn.icon_kind if conn is not None else None,
            "accentColor": getattr(conn, "accent_color", "") if conn is not None else "",
            "urlHints": dict(getattr(conn, "url_hints", {}) or {}) if conn is not None else {},
            "origins": [native.origin_url] if native else _connector_origins(conn),
            "subfilters": list(conn.subfilters) if conn is not None else [],
            "contentRating": get_content_rating_for_source(sid),
            "contentSafety": {
                "isNsfw": verdict.is_nsfw,
                "source": verdict.source,
                "reason": verdict.reason,
                "override": verdict.explicit_state,
            },
            "capabilities": (
                conn.capabilities.to_frontend_dict(conn.search_categories)
                if conn is not None
                else None
            ),
        })
    return {"ok": True, "sources": sources_out}


@router.post("/omni-search")
async def omni_search_timeline(req: OmniSearchRequest):
    q = (req.query or "").strip()
    empty_sections: dict[str, list[dict[str, Any]]] = {cat: [] for cat in ALL_SEARCH_CATEGORIES}
    if len(q) < 2:
        return {
            "ok": True,
            "query": q,
            "posts": [],
            "creators": [],
            "sections": empty_sections,
            "cursors": {},
            "sourceStatus": {},
            "hasMore": False,
        }

    safety = get_content_safety_service()
    safe_locked = safety.is_enabled()
    target_source = (req.source or "all").strip().lower()
    native = get_native_adapter(target_source)
    if native is not None:
        target_source = native.id
    if target_source != "all":
        safety.assert_source_allowed(target_source)
    target_category = (req.category or "all").strip().lower()
    providers = _available_timeline_search_providers()
    if safe_locked:
        providers = [p for p in providers if not safety.classify_source(p.capabilities.source_id.lower()).is_nsfw]
    allowed_ids = get_integrated_source_ids() if req.integrated_only else None
    if allowed_ids is not None:
        providers = [p for p in providers if p.capabilities.source_id.lower() in allowed_ids]
        if not providers:
            return {
                "ok": True,
                "query": q,
                "posts": [],
                "creators": [],
                "sections": empty_sections,
                "cursors": {},
                "sourceStatus": {},
                "hasMore": False,
            }

    provider_sig = tuple((p.capabilities.source_id, p.capabilities.categories) for p in providers)
    cursor_sig = json.dumps(req.cursors or {}, sort_keys=True)
    options_sig = json.dumps(req.options or {}, sort_keys=True)
    gate_sig = ",".join(sorted(allowed_ids)) if allowed_ids is not None else "all"
    safety_sig = f"{int(safe_locked)}:{safety.get_revision()}"
    cache_key = f"{safety_sig}::{target_source}::{target_category}::{q.lower()}::{cursor_sig}::{options_sig}::{gate_sig}::{hash(provider_sig)}"
    now = time.time()
    cached = _cache_get(_OMNI_SEARCH_CACHE, cache_key, 180.0)
    if cached is not None:
        return cached

    work_items: list[tuple[Any, SearchCategory, str | None]] = []
    if req.cursors:
        for raw_key, cur_token in req.cursors.items():
            if not cur_token or ":" not in raw_key:
                continue
            src_id, cat_id = raw_key.split(":", 1)
            src_id = src_id.strip().lower()
            native = get_native_adapter(src_id)
            if native is not None:
                src_id = native.id
            cat_id = cat_id.strip().lower()
            if allowed_ids is not None and src_id not in allowed_ids:
                continue
            if target_source != "all" and src_id != target_source:
                continue
            if target_category != "all" and cat_id != target_category:
                continue
            provider = next((p for p in providers if p.capabilities.source_id.lower() == src_id), None)
            if provider and cat_id in provider.capabilities.categories:
                work_items.append((provider, cat_id, str(cur_token)))  # type: ignore[arg-type]
    else:
        for provider in providers:
            src_id = provider.capabilities.source_id.lower()
            if target_source != "all" and src_id != target_source:
                continue
            for cat_id in provider.capabilities.categories:
                if target_category != "all" and cat_id != target_category:
                    continue
                work_items.append((provider, cat_id, None))

    seen_profiles: set[str] = set()
    seen_items_by_cat: dict[str, set[str]] = {cat: set() for cat in ALL_SEARCH_CATEGORIES}
    seen_post_union: set[str] = set()
    profiles_by_src: dict[str, list[dict[str, Any]]] = {}
    cat_items_by_src: dict[str, dict[str, list[dict[str, Any]]]] = {cat: {} for cat in ALL_SEARCH_CATEGORIES}
    posts_by_src: dict[str, list[dict[str, Any]]] = {}
    cursors: dict[str, dict[str, Any]] = {}
    source_stats: dict[str, dict[str, Any]] = {}

    headers = {
        **DEFAULT_TRANSPORT_HEADERS,
        "Accept-Language": "en-US,en;q=0.9",
    }

    sem = asyncio.Semaphore(16)

    async def _run_one(provider, cat_id: SearchCategory, cur_token: str | None) -> tuple[str, SearchCategory, SearchPageResult]:
        async with sem:
            try:
                if req.options and getattr(provider, "supports_search_options", False):
                    coro = provider.search(client, q, cat_id, cur_token, options=req.options)
                else:
                    coro = provider.search(client, q, cat_id, cur_token)
                res = await asyncio.wait_for(
                    coro,
                    timeout=14.0,
                )
                return provider.capabilities.source_id, cat_id, res
            except asyncio.TimeoutError:
                return (
                    provider.capabilities.source_id,
                    cat_id,
                    SearchPageResult(source_id=provider.capabilities.source_id, category=cat_id, error="timeout"),
                )
            except Exception as exc:
                return (
                    provider.capabilities.source_id,
                    cat_id,
                    SearchPageResult(source_id=provider.capabilities.source_id, category=cat_id, error=str(exc)),
                )

    async with httpx.AsyncClient(
        timeout=httpx.Timeout(14.0, connect=6.0),
        follow_redirects=True,
        headers=headers,
    ) as client:
        results = await asyncio.gather(
            *[_run_one(p, c, tok) for p, c, tok in work_items],
            return_exceptions=False,
        )

    for src_id, cat_id, res in sorted(results, key=lambda result: result[1] != "profiles"):
        st = source_stats.setdefault(
            src_id,
            {"ok_count": 0, "err_count": 0, "count": 0, "hasMore": False, "error": None},
        )
        if res.error:
            st["err_count"] += 1
            if not st["error"]:
                st["error"] = res.error
        else:
            st["ok_count"] += 1

        cursors[f"{src_id}:{cat_id}"] = {
            "cursor": res.next_cursor,
            "hasMore": bool(res.has_more),
        }
        if res.has_more:
            st["hasMore"] = True

        for prof in res.profiles:
            if safe_locked and safety.classify_creator(prof).is_nsfw:
                continue
            p_key = str(prof.get("profileUrl") or prof.get("id") or "").strip().lower()
            if not p_key or p_key in seen_profiles:
                continue
            seen_profiles.add(p_key)
            profiles_by_src.setdefault(src_id, []).append(prof)
            st["count"] += 1

        for item in res.items:
            if safe_locked and safety.classify_library_item(item).is_nsfw:
                continue
            i_key = str(item.get("originalUrl") or item.get("id") or "").strip().lower()
            if not i_key:
                continue
            if i_key not in seen_items_by_cat[cat_id]:
                seen_items_by_cat[cat_id].add(i_key)
                cat_items_by_src[cat_id].setdefault(src_id, []).append(item)
                st["count"] += 1
            if i_key not in seen_post_union:
                seen_post_union.add(i_key)
                posts_by_src.setdefault(src_id, []).append(item)

    sort_by = str((req.options or {}).get("sortBy") or "relevance").strip().lower()
    interleaved_profiles, filtered_profile_noise = filter_and_rank_search_items(
        profiles_by_src,
        q,
        sort_by=sort_by,
        is_profile=True,
    )
    sections_and_noise = {
        cat: (
            (interleaved_profiles, filtered_profile_noise)
            if cat == "profiles"
            else filter_and_rank_search_items(
                cat_items_by_src[cat],
                q,
                sort_by=sort_by,
                is_profile=False,
            )
        )
        for cat in ALL_SEARCH_CATEGORIES
    }
    sections: dict[str, list[dict[str, Any]]] = {
        cat: vals[0] for cat, vals in sections_and_noise.items()
    }
    creators = list(interleaved_profiles)
    posts, filtered_post_noise = filter_and_rank_search_items(
        posts_by_src,
        q,
        sort_by=sort_by,
        is_profile=False,
    )
    filtered_noise_total = filtered_profile_noise + filtered_post_noise

    surviving_profile_keys = {
        str(p.get("profileUrl") or p.get("id") or "").strip().lower()
        for p in interleaved_profiles
    }
    surviving_post_keys = {
        str(i.get("originalUrl") or i.get("id") or "").strip().lower()
        for i in posts
    }
    surviving_count_by_src: dict[str, int] = {}
    for src_id, plist in profiles_by_src.items():
        surviving_count_by_src[src_id] = surviving_count_by_src.get(src_id, 0) + sum(
            1
            for p in plist
            if str(p.get("profileUrl") or p.get("id") or "").strip().lower() in surviving_profile_keys
        )
    for src_id, ilist in posts_by_src.items():
        surviving_count_by_src[src_id] = surviving_count_by_src.get(src_id, 0) + sum(
            1
            for i in ilist
            if str(i.get("originalUrl") or i.get("id") or "").strip().lower() in surviving_post_keys
        )

    source_status = {
        src_id: {
            "ok": bool(st["ok_count"] > 0 or st["err_count"] == 0),
            "count": surviving_count_by_src.get(src_id, 0),
            "hasMore": st["hasMore"],
            "error": None if st["ok_count"] > 0 else st["error"],
            "partialError": st["error"] if (st["ok_count"] > 0 and st["err_count"] > 0) else None,
        }
        for src_id, st in source_stats.items()
    }
    has_more = any(entry["hasMore"] for entry in cursors.values())

    payload = {
        "ok": True,
        "query": q,
        "creators": creators,
        "posts": posts,
        "sections": sections,
        "cursors": cursors,
        "sourceStatus": source_status,
        "hasMore": has_more,
        "filteredNoise": filtered_noise_total,
        "sortBy": sort_by,
    }
    if posts or creators:
        _cache_put(_OMNI_SEARCH_CACHE, cache_key, payload, 180.0)
    return payload


@router.get("/youtube-recommendations")
async def youtube_recommendations(seed: str = Query("")):
    safety = get_content_safety_service()
    from .integrated_sources_service import get_builtin_source_for_url

    clean_seed = (seed or "").strip()
    if not clean_seed:
        return {"ok": True, "posts": [], "creators": []}
    cache_key = f"{int(safety.is_enabled())}:{safety.get_revision()}::{clean_seed.lower()}"
    cached = _cache_get(_RECOMMENDATION_CACHE, cache_key, _CACHE_TTL_SECONDS)
    if cached is not None:
        return cached

    headers = {
        **DEFAULT_TRANSPORT_HEADERS,
        "Accept-Language": "en-US,en;q=0.9",
    }
    posts: list[dict[str, Any]] = []
    creators: list[dict[str, Any]] = []
    seen_ids: set[str] = set()

    queries = [clean_seed]
    if "shorts" not in clean_seed.lower():
        queries.append(f"{clean_seed} shorts")

    async with httpx.AsyncClient(timeout=10.0, follow_redirects=True, headers=headers) as client:
        async def _run_q(q_str: str):
            try:
                url = f"https://www.youtube.com/results?search_query={quote_plus(q_str)}"
                source = get_builtin_source_for_url(url)
                safety.assert_source_allowed(str(source["id"]) if source else "")
                safety.assert_url_allowed(url)
                resp = await client.get(url)
                if resp.status_code == 200:
                    p_list, c_list = _extract_youtube_search_results(resp.text, q_str)
                    for p in p_list:
                        if safety.is_enabled() and safety.classify_library_item(p).is_nsfw:
                            continue
                        if p["id"] not in seen_ids:
                            seen_ids.add(p["id"])
                            posts.append(p)
                    for c in c_list:
                        if safety.is_enabled() and safety.classify_creator(c).is_nsfw:
                            continue
                        if c["profileUrl"] not in seen_ids:
                            seen_ids.add(c["profileUrl"])
                            creators.append(c)
            except SafeModeBlockedError:
                raise
            except Exception:
                pass

        await asyncio.gather(*(_run_q(q_str) for q_str in queries[:2]))

    payload = {"ok": True, "posts": posts[:30], "creators": creators[:10]}
    if posts:
        _cache_put(_RECOMMENDATION_CACHE, cache_key, payload, _CACHE_TTL_SECONDS)
    return payload


_ALLOWED_X_VIDEO_HOSTS = frozenset({"video.twimg.com", "pbs.twimg.com", "ton.twimg.com"})
_X_VIDEO_CLIENT: httpx.AsyncClient | None = None
_X_VIDEO_REDIRECT_STATUSES = frozenset({301, 302, 303, 307, 308})


def _get_x_video_client() -> httpx.AsyncClient:
    global _X_VIDEO_CLIENT
    if _X_VIDEO_CLIENT is None or _X_VIDEO_CLIENT.is_closed:
        _X_VIDEO_CLIENT = httpx.AsyncClient(
            limits=httpx.Limits(max_connections=40, max_keepalive_connections=16, keepalive_expiry=10.0),
            timeout=httpx.Timeout(30.0, connect=10.0, read=25.0, write=15.0, pool=10.0),
            follow_redirects=False,
        )
    return _X_VIDEO_CLIENT


@router.api_route("/x-video-stream", methods=["GET", "HEAD", "OPTIONS"])
async def stream_x_video(request: Request, url: str = Query(..., min_length=10)):
    """Stream X video.twimg.com MP4s with full HTTP Range, HEAD, If-Range, and validated redirects."""
    if request.method == "OPTIONS":
        return Response(status_code=204)

    def _validate_x_url(raw: str) -> str:
        cleaned = raw.strip()
        parsed = urlsplit(cleaned)
        host = (parsed.hostname or "").lower()
        if parsed.scheme != "https" or host not in _ALLOWED_X_VIDEO_HOSTS or parsed.username or parsed.password:
            raise HTTPException(status_code=400, detail="Unsupported X video host")
        if safety.is_enabled():
            safety.assert_source_allowed(source_id)
            safety.assert_url_allowed(cleaned, source_id=source_id, allow_safe_asset_rescue=True)
        return cleaned

    safety = get_content_safety_service()
    source_id, _origin = _live_source()
    current_url = _validate_x_url(url)

    upstream_headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Referer": "https://x.com/",
        "Origin": "https://x.com",
        "Accept-Encoding": "identity",
    }
    req_range = request.headers.get("range")
    req_if_range = (request.headers.get("if-range") or "").strip()
    if req_range:
        upstream_headers["Range"] = req_range
        if req_if_range:
            upstream_headers["If-Range"] = req_if_range

    client = _get_x_video_client()
    resp: httpx.Response | None = None
    try:
        from urllib.parse import urljoin
        for _ in range(5):
            req = client.build_request(request.method, current_url, headers=upstream_headers)
            resp = await client.send(req, stream=True)
            if resp.status_code not in _X_VIDEO_REDIRECT_STATUSES:
                break
            location = resp.headers.get("location")
            await resp.aclose()
            resp = None
            if not location:
                raise HTTPException(status_code=502, detail="Redirect missing location")
            current_url = _validate_x_url(urljoin(current_url, location.strip()))
        if resp is None:
            raise HTTPException(status_code=502, detail="Too many redirects")
    except HTTPException:
        if resp is not None:
            await resp.aclose()
        raise
    except Exception as exc:
        if resp is not None:
            await resp.aclose()
        raise HTTPException(status_code=502, detail="Could not stream X video") from exc

    if resp.status_code == 416:
        out_416: dict[str, str] = {"Cache-Control": "private, no-cache"}
        for h_key in ("content-range", "accept-ranges", "etag", "last-modified"):
            if h_key in resp.headers:
                out_416["ETag" if h_key == "etag" else h_key.title()] = resp.headers[h_key]
        await resp.aclose()
        return Response(status_code=416, headers=out_416)

    if resp.status_code >= 400:
        status = resp.status_code
        await resp.aclose()
        raise HTTPException(status_code=status, detail="X video unavailable")

    out_headers: dict[str, str] = {
        "Cache-Control": "private, no-cache",
    }
    if ar := resp.headers.get("accept-ranges"):
        out_headers["Accept-Ranges"] = ar
    elif resp.status_code == 206 and str(resp.headers.get("content-range", "")).lower().startswith("bytes "):
        out_headers["Accept-Ranges"] = "bytes"
    up_ce = (resp.headers.get("content-encoding") or "").strip().lower()
    for h_key in ("content-length", "content-range", "etag", "last-modified"):
        if h_key == "content-length" and up_ce and up_ce != "identity":
            continue
        if h_key in resp.headers:
            out_headers["ETag" if h_key == "etag" else h_key.title()] = resp.headers[h_key]

    media_type = resp.headers.get("content-type") or "video/mp4"
    if request.method == "HEAD":
        await resp.aclose()
        return Response(status_code=resp.status_code, media_type=media_type, headers=out_headers)

    async def _body_iter():
        try:
            async for chunk in resp.aiter_bytes(chunk_size=65536):
                yield chunk
        except (asyncio.CancelledError, httpx.StreamError, ConnectionResetError, BrokenPipeError):
            pass
        finally:
            try:
                await resp.aclose()
            except Exception:
                pass

    return StreamingResponse(
        _body_iter(),
        status_code=resp.status_code,
        media_type=media_type,
        headers=out_headers,
    )


_POST_THREAD_CACHE: OrderedDict[str, tuple[float, dict[str, Any]]] = OrderedDict()


@router.get("/x-post-thread")
async def get_x_post_thread(
    handle: str = Query(""),
    post_id: str = Query(..., min_length=5),
):
    clean_id = re.sub(r"[^\d]", "", str(post_id or ""))
    clean_handle = _clean_x_handle(handle)
    if not clean_id:
        return {"ok": False, "post": None, "authorProfile": None, "parent": None, "replies": []}

    safety = get_content_safety_service()
    source_id, origin = _live_source()
    if safety.is_enabled():
        safety.assert_source_allowed(source_id)
        post_url = f"{origin}/{clean_handle or 'i'}/status/{clean_id}"
        safety.assert_url_allowed(post_url, source_id=source_id, allow_safe_asset_rescue=True)
        if clean_handle and safety.classify_creator({"handle": clean_handle, "source": source_id, "url": f"{origin}/{clean_handle}"}).is_nsfw:
            raise_safe_mode_blocked("creator_override")

    cache_key = f"{int(safety.is_enabled())}:{safety.get_revision()}::{clean_handle.lower()}::{clean_id}"
    cached = _cache_get(_POST_THREAD_CACHE, cache_key, 180.0)
    if cached is not None:
        return cached

    headers = {
        **DEFAULT_TRANSPORT_HEADERS,
        "Accept-Language": "en-US,en;q=0.9",
    }
    focal_post: dict[str, Any] | None = None
    parent_post: dict[str, Any] | None = None
    author_profile: dict[str, Any] | None = None

    async with httpx.AsyncClient(timeout=10.0, follow_redirects=True, headers=headers) as client:
        # 1. Fetch focal tweet (VxTwitter for real retweets + MP4 videos, plus syndication for parent)
        focal_post = await _fetch_x_tweet_info(client, clean_handle or "i", clean_id)
        try:
            syn_resp = await client.get(
                f"https://cdn.syndication.twimg.com/tweet-result?id={clean_id}&token=0",
                headers={"User-Agent": "Mozilla/5.0", "Accept": "application/json"},
            )
            if syn_resp.status_code == 200:
                syn_data = syn_resp.json()
                if isinstance(syn_data, dict):
                    if not focal_post:
                        focal_post = _parse_syndication_tweet(syn_data, fallback_handle=clean_handle)
                    if isinstance(syn_data.get("parent"), dict):
                        parent_post = _parse_syndication_tweet(syn_data["parent"])
        except Exception:
            pass

        target_handle = clean_handle or (str((focal_post or {}).get("handle") or "").lstrip("@"))
        if target_handle:
            author_profile = await _fetch_x_user_info(client, target_handle)
            if focal_post and author_profile:
                focal_post = {
                    **focal_post,
                    "handle": target_handle,
                    "name": author_profile.get("name") or focal_post.get("name") or target_handle,
                    "avatar": author_profile.get("avatar") or focal_post.get("avatar") or "",
                    "banner": author_profile.get("banner") or "",
                    "bio": author_profile.get("bio") or "",
                    "followers": author_profile.get("followers"),
                    "following": author_profile.get("following"),
                    "verified": bool(author_profile.get("verified") or focal_post.get("verified")),
                }

    if safety.is_enabled():
        if isinstance(focal_post, dict) and safety.classify_library_item({**focal_post, "platform": source_id}).is_nsfw:
            raise_safe_mode_blocked("platform_flag_sensitive")
        if isinstance(author_profile, dict) and safety.classify_creator({**author_profile, "source": source_id}).is_nsfw:
            raise_safe_mode_blocked("creator_nsfw")
        if isinstance(parent_post, dict) and safety.classify_library_item({**parent_post, "platform": source_id}).is_nsfw:
            parent_post = None

    payload = {
        "ok": bool(focal_post or author_profile),
        "post": focal_post,
        "authorProfile": author_profile,
        "parent": parent_post,
        "replies": [],
    }
    if payload["ok"]:
        _cache_put(_POST_THREAD_CACHE, cache_key, payload, 180.0)
    return payload


_BROWSE_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}


class TimelineBrowseRequest(BaseModel):
    source: str
    category: str = "popular"
    subfilter: str | None = None
    cursor: str | None = None
    limit: int = Field(default=24, ge=1, le=48)
    integrated_only: bool = False


@router.get("/browse-sources")
async def get_browse_sources(integrated_only: bool = Query(default=False)):
    """Return registered visual discovery browse providers and supported categories/subfilters."""
    allowed_ids = get_integrated_source_ids() if integrated_only else None
    safety = get_content_safety_service()
    safe_locked = safety.is_enabled()
    sources_list = []
    for provider in list_browse_providers():
        sid = provider.capabilities.source_id.lower()
        if allowed_ids is not None and sid not in allowed_ids:
            continue
        conn = get_connector_descriptor(provider.capabilities.source_id)
        builtin_src = None
        if conn is None:
            try:
                from .integrated_sources_service import get_builtin_source
                builtin_src = get_builtin_source(sid)
            except Exception:
                builtin_src = None
        domains_for_safety = (
            tuple(conn.domains)
            if conn is not None
            else (tuple(builtin_src.get("domains") or ()) if isinstance(builtin_src, dict) else ())
        )
        verdict = safety.classify_source(sid, domains=domains_for_safety)
        if safe_locked and verdict.is_nsfw:
            continue
        resolved_origins = _connector_origins(conn)
        if not resolved_origins and isinstance(builtin_src, dict) and builtin_src.get("originUrl"):
            resolved_origins = [str(builtin_src["originUrl"])]
        sources_list.append({
            "source_id": provider.capabilities.source_id,
            "display_name": provider.capabilities.display_name,
            "default_category": provider.capabilities.default_category,
            "categories": list(provider.capabilities.categories),
            "subfilters": list(provider.capabilities.subfilters),
            "supports_quick_url_open": provider.capabilities.supports_quick_url_open,
            "icon_kind": getattr(provider.capabilities, "icon_kind", "gallery_catalog"),
            "accentColor": getattr(conn, "accent_color", "") if conn is not None else ("#e60023" if sid == "pinterest" else ""),
            "urlHints": dict(getattr(conn, "url_hints", {}) or {}) if conn is not None else {},
            "origins": resolved_origins,
            "contentRating": get_content_rating_for_source(sid),
            "contentSafety": {
                "isNsfw": verdict.is_nsfw,
                "source": verdict.source,
                "reason": verdict.reason,
                "override": verdict.explicit_state,
            },
            "capabilities": getattr(provider.capabilities, "capabilities_meta", {}),
        })
    return {"ok": True, "sources": sources_list}


@router.post("/browse")
async def browse_timeline_source(req: TimelineBrowseRequest):
    """Fetch a live paginated discovery page for any configured visual catalog or forum board."""
    source_id = (req.source or "").strip().lower()
    safety = get_content_safety_service()
    conn = get_connector_descriptor(source_id)
    safety.assert_source_allowed(source_id, domains=tuple(conn.domains) if conn is not None else ())
    if req.integrated_only and source_id not in get_integrated_source_ids():
        return {
            "source": source_id,
            "category": req.category,
            "subfilter": req.subfilter,
            "items": [],
            "profiles": [],
            "next_cursor": None,
            "has_more": False,
            "resolved_origin": None,
            "error": "source_not_integrated",
        }
    provider = get_browse_provider(source_id)
    if provider is None:
        raise HTTPException(status_code=404, detail=f"Unsupported browse source: {source_id}")

    category = (req.category or provider.capabilities.default_category).strip().lower()
    subfilter = (req.subfilter or "").strip() or None
    origin_hint = conn.effective_base_url() if conn is not None else source_id
    cache_key = f"{int(safety.is_enabled())}:{safety.get_revision()}::{source_id}::{category}::{subfilter or ''}::{req.cursor or ''}::{req.limit}::{origin_hint}"
    now = time.time()
    cached = _BROWSE_CACHE.get(cache_key)
    if cached and (now - cached[0]) < 120.0:
        return cached[1]

    headers = {**DEFAULT_TRANSPORT_HEADERS, "Accept-Language": "en-US,en;q=0.9"}
    try:
        async with httpx.AsyncClient(timeout=12.0, follow_redirects=True, headers=headers) as client:
            res: BrowsePageResult = await asyncio.wait_for(
                provider.browse(client, category, subfilter=subfilter, cursor=req.cursor, limit=req.limit),
                timeout=12.0,
            )
    except SafeModeBlockedError:
        raise
    except Exception as exc:
        res = BrowsePageResult(
            source_id=source_id,
            category=category,
            subfilter=subfilter,
            resolved_origin=origin_hint if conn is not None else None,
            error=str(exc),
        )

    items_out = (
        [it for it in res.items if not safety.classify_library_item(it).is_nsfw]
        if safety.is_enabled()
        else res.items
    )
    profiles_out = (
        [p for p in res.profiles if not safety.classify_creator(p).is_nsfw]
        if safety.is_enabled()
        else res.profiles
    )
    payload = {
        "source": res.source_id,
        "category": res.category,
        "subfilter": res.subfilter,
        "items": items_out,
        "profiles": profiles_out,
        "dynamicSubfilters": list(getattr(res, "dynamic_subfilters", []) or []),
        "next_cursor": res.next_cursor,
        "has_more": res.has_more,
        "resolved_origin": res.resolved_origin,
        "error": res.error,
    }
    if not res.error and res.items:
        if len(_BROWSE_CACHE) > 256:
            _BROWSE_CACHE.clear()
        _BROWSE_CACHE[cache_key] = (now, payload)
    return payload


class CatalogEnrichItem(BaseModel):
    url: str
    source: str | None = None


class CatalogEnrichRequest(BaseModel):
    items: list[CatalogEnrichItem] = Field(default_factory=list, max_length=12)


class ThreadViewRequest(BaseModel):
    url: str
    page: int = Field(default=1, ge=1)
    page_url: str | None = Field(default=None, alias="pageUrl")

    model_config = {"populate_by_name": True}


class GalleryDetailRequest(BaseModel):
    url: str


@router.get("/directory")
async def get_catalog_directory(
    source: str = Query(..., min_length=1),
    kind: str = Query(default="categories"),
    page: int = Query(default=1, ge=1),
    page_url: str = Query(default="", alias="pageUrl", max_length=2048),
):
    """Fetch standardized category, artist, channel, or tag directories for a catalog or video portal connector."""
    if source.strip().lower() == "pinterest":
        from .integrated_sources_service import get_builtin_source
        pin_origin = str((get_builtin_source("pinterest") or {}).get("originUrl") or "").rstrip("/")
        search_suffix = "/search/" + "pins/"
        specs = [
            ("design", "Design & UI", "ui+ux+design"),
            ("motion", "Motion & 3D", "3d+motion+design"),
            ("videos", "Vídeos", "motion+video+animation"),
            ("gifs", "GIFs Animados", "gif+loop+animation"),
            ("art", "Arte Digital", "digital+art+illustration"),
            ("photography", "Fotografia", "photography+aesthetic"),
            ("architecture", "Arquitetura", "architecture+interior"),
            ("fashion", "Moda & Estilo", "fashion+editorial"),
            ("wallpaper", "Wallpapers 4K", "aesthetic+wallpaper+4k"),
            ("anime", "Anime & Ilustração", "anime+illustration+art"),
            ("gaming", "Game Art", "game+art+concept+design"),
            ("nature", "Natureza", "nature+landscape+photography"),
        ]
        pinterest_cats = [
            {"id": cid, "name": cname, "url": f"{pin_origin}{search_suffix}?q={q}", "count": None, "kind": kind}
            for cid, cname, q in specs
        ]
        return {"source": "pinterest", "kind": kind, "page": 1, "items": pinterest_cats, "has_more": False}

    conn = get_connector_descriptor(source)
    if not isinstance(conn, (CatalogDescriptor, VideoPortalDescriptor)):
        raise HTTPException(status_code=404, detail="Directory unavailable")
    safety = get_content_safety_service()
    safety.assert_source_allowed(conn.id, domains=tuple(conn.domains))
    if page_url:
        safety.assert_url_allowed(page_url, source_id=conn.id)
    headers = {**DEFAULT_TRANSPORT_HEADERS, "Accept-Language": "en-US,en;q=0.9"}
    try:
        async with httpx.AsyncClient(
            timeout=12.0,
            follow_redirects=True,
            headers=headers,
            transport=PublicHTTPSHttpxTransport(),
        ) as client:
            if isinstance(conn, VideoPortalDescriptor):
                res_dir = await asyncio.wait_for(list_video_portal_directory(client, conn, kind, page=page, page_url=page_url), timeout=12.0)
            else:
                res_dir = await asyncio.wait_for(list_catalog_directory(client, conn, kind, page=page, page_url=page_url), timeout=12.0)
            if safety.is_enabled() and isinstance(res_dir, dict) and isinstance(res_dir.get("items"), list):
                res_dir = {
                    **res_dir,
                    "items": [it for it in res_dir["items"] if not safety.classify_directory(it).is_nsfw],
                }
            return res_dir
    except SafeModeBlockedError:
        raise
    except (TimeoutError, httpx.HTTPError, ValueError):
        return {"source": conn.id, "kind": kind, "page": page, "items": [], "error": "directory_unavailable"}


@router.get("/directory-cover")
async def get_directory_cover(
    source: str = Query(..., min_length=1),
    url: str = Query(..., max_length=2048),
):
    conn = get_connector_descriptor(source)
    if not isinstance(conn, VideoPortalDescriptor):
        raise HTTPException(status_code=404, detail="Directory unavailable")
    safety = get_content_safety_service()
    safety.assert_source_allowed(conn.id, domains=tuple(conn.domains))
    safety.assert_url_allowed(url, source_id=conn.id, allow_safe_asset_rescue=True)
    key = f"{int(safety.is_enabled())}:{safety.get_revision()}::{conn.id}:{url}"
    cached = _cache_get(_DIRECTORY_COVER_CACHE, key, _CACHE_TTL_SECONDS)
    if cached is not None:
        return cached
    try:
        async with httpx.AsyncClient(timeout=5.0, follow_redirects=True, transport=PublicHTTPSHttpxTransport()) as client:
            thumbnail = await asyncio.wait_for(read_portal_category_cover(client, conn, url), timeout=6.0)
    except SafeModeBlockedError:
        raise
    except (ValueError, TimeoutError, httpx.HTTPError):
        return {"thumbnailUrl": None}
    result = {"thumbnailUrl": thumbnail or None}
    _cache_put(_DIRECTORY_COVER_CACHE, key, result, _CACHE_TTL_SECONDS)
    return result


@router.post("/catalog-enrich")
async def enrich_catalog_metadata(req: CatalogEnrichRequest):
    """Hydrate artist, channel, tag, and photo count metadata for visible gallery cards."""
    safety = get_content_safety_service()
    headers = {**DEFAULT_TRANSPORT_HEADERS, "Accept-Language": "en-US,en;q=0.9"}
    raw_items = [{"url": it.url, "source": it.source or ""} for it in req.items[:8]]
    if safety.is_enabled():
        raw_items = [
            it
            for it in raw_items
            if not safety.classify_url(it["url"], source_id=it["source"], allow_safe_asset_rescue=True).is_nsfw
        ]
        if not raw_items:
            return {"ok": True, "metadata": {}}
    async with httpx.AsyncClient(
        timeout=12.0,
        follow_redirects=True,
        headers=headers,
        transport=PublicHTTPSHttpxTransport(),
    ) as client:
        metadata = await asyncio.wait_for(enrich_catalog_items(client, raw_items), timeout=12.0)
    return {"ok": True, "metadata": metadata}


@router.get("/forum-boards")
async def get_forum_boards(source: str = Query(..., min_length=1)):
    """Fetch hierarchical board sections for a configured forum connector."""
    conn = get_connector_descriptor(source)
    if not isinstance(conn, ForumDescriptor):
        raise HTTPException(status_code=404, detail=f"Unsupported forum source: {source}")
    safety = get_content_safety_service()
    safety.assert_source_allowed(conn.id, domains=tuple(conn.domains))
    headers = {**DEFAULT_TRANSPORT_HEADERS, "Accept-Language": "en-US,en;q=0.9"}
    try:
        async with httpx.AsyncClient(
            timeout=12.0,
            follow_redirects=True,
            headers=headers,
            transport=PublicHTTPSHttpxTransport(),
        ) as client:
            sections = await asyncio.wait_for(fetch_board_hierarchy(client, conn), timeout=12.0)
            return {"ok": True, "source": conn.id, "sections": sections}
    except SafeModeBlockedError:
        raise
    except Exception as exc:
        return {"ok": False, "source": conn.id, "sections": [], "error": str(exc)}


@router.post("/thread-view")
async def read_forum_thread_view(req: ThreadViewRequest):
    """Fetch paginated forum thread posts, release specs, mirror links, and inline gallery photos."""
    target_url = (req.page_url or req.url or "").strip()
    if not target_url.startswith(("http://", "https://")):
        raise HTTPException(status_code=400, detail="Valid thread URL is required")
    safety = get_content_safety_service()
    conn = find_connector_for_url(req.url.strip())
    if conn is None:
        safety.assert_url_allowed(target_url, allow_safe_asset_rescue=True)
        raise HTTPException(status_code=404, detail="Unknown forum thread connector")
    if not isinstance(conn, ForumDescriptor):
        raise HTTPException(status_code=404, detail="Unknown forum thread connector")
    safety.assert_source_allowed(conn.id, domains=tuple(conn.domains))
    safety.assert_url_allowed(target_url, source_id=conn.id, allow_safe_asset_rescue=True)
    parsed_req = urlsplit(req.url.strip())
    if req.page_url:
        parsed_page = urlsplit(req.page_url.strip())
        req_host = (parsed_req.hostname or "").lower().removeprefix("www.")
        pg_host = (parsed_page.hostname or "").lower().removeprefix("www.")
        if req_host and pg_host and pg_host != req_host and not conn.matches_host(pg_host):
            raise HTTPException(status_code=400, detail="Thread pageUrl must match the thread forum origin")
    if not req.page_url and req.page > 1 and not re.search(r"/page\d+$", parsed_req.path, re.I):
        base_path = re.sub(r"/page\d+$", "", parsed_req.path.rstrip("/"))
        target_url = f"{parsed_req.scheme}://{parsed_req.netloc}{base_path}/page{req.page}"
        safety.assert_url_allowed(target_url, source_id=conn.id, allow_safe_asset_rescue=True)
    headers = {**DEFAULT_TRANSPORT_HEADERS, "Accept-Language": "en-US,en;q=0.9"}
    req_headers = resolve_anti_hotlink_headers(target_url, referer=req.url.strip() or conn.effective_base_url())
    try:
        async with httpx.AsyncClient(
            timeout=15.0,
            follow_redirects=True,
            headers=headers,
            transport=PublicHTTPSHttpxTransport(),
        ) as client:
            resp = await asyncio.wait_for(client.get(target_url, headers=req_headers), timeout=15.0)
            resp.raise_for_status()
            safety.assert_html_allowed(str(resp.url or target_url), resp.text or "", headers=dict(resp.headers), source_id=conn.id)
            return parse_forum_thread_page(
                resp.text or "",
                str(resp.url or target_url),
                conn,
            )
    except SafeModeBlockedError:
        raise
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Forum thread unavailable: {exc}") from exc


@router.post("/gallery-detail")
async def read_catalog_gallery_detail_route(req: GalleryDetailRequest):
    """Fetch a complete in-app visual gallery page with full-resolution photos, entities, and related galleries."""
    target_url = (req.url or "").strip()
    if not target_url.startswith(("http://", "https://")):
        raise HTTPException(status_code=400, detail="Valid gallery URL is required")
    safety = get_content_safety_service()
    conn = find_connector_for_url(target_url)
    if conn is None:
        safety.assert_url_allowed(target_url, allow_safe_asset_rescue=True)
        raise HTTPException(status_code=404, detail="Unknown gallery catalog connector")
    if not isinstance(conn, CatalogDescriptor):
        raise HTTPException(status_code=404, detail="Unknown gallery catalog connector")
    safety.assert_source_allowed(conn.id, domains=tuple(conn.domains))
    safety.assert_url_allowed(target_url, source_id=conn.id, allow_safe_asset_rescue=True)
    headers = {**DEFAULT_TRANSPORT_HEADERS, "Accept-Language": "en-US,en;q=0.9"}
    try:
        async with httpx.AsyncClient(
            timeout=15.0,
            follow_redirects=True,
            headers=headers,
            transport=PublicHTTPSHttpxTransport(),
        ) as client:
            return await asyncio.wait_for(
                read_catalog_gallery_detail(client, conn, target_url),
                timeout=15.0,
            )
    except SafeModeBlockedError:
        raise
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Gallery detail unavailable: {exc}") from exc


from .timeline_algorithm import router as _timeline_algo_router

router.include_router(_timeline_algo_router)



