"""Extensible visual discovery browse providers for the Unified Timeline.

Powers ``GET /api/profile-hub/timeline/browse-sources`` and
``POST /api/profile-hub/timeline/browse`` dynamically from configured
catalog and forum descriptors without requiring saved creators first.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal, Protocol, TypedDict

import httpx

from .connector_registry import (
    CatalogDescriptor,
    ForumDescriptor,
    VideoPortalDescriptor,
    list_catalog_descriptors,
    list_forum_descriptors,
    list_video_portal_descriptors,
)
from .forum_board_engine import browse_forum_board
from .gallery_catalog_engine import browse_catalog
from .video_portal_engine import browse_video_portal

BrowseCategory = Literal["popular", "recent", "albums", "photos", "videos", "gifs", "posts"]


class BrowseSubfilterOption(TypedDict):
    id: str
    label_key: str
    fallback_label: str
    group: str


@dataclass(frozen=True)
class TimelineBrowseProviderCapabilities:
    source_id: str
    display_name: str
    default_category: BrowseCategory
    categories: tuple[BrowseCategory, ...]
    subfilters: tuple[BrowseSubfilterOption, ...] = ()
    supports_quick_url_open: bool = True
    icon_kind: str = "gallery_catalog"
    capabilities_meta: dict[str, Any] = field(default_factory=dict)


@dataclass
class BrowsePageResult:
    source_id: str
    category: str
    subfilter: str | None = None
    items: list[dict[str, Any]] = field(default_factory=list)
    profiles: list[dict[str, Any]] = field(default_factory=list)
    dynamic_subfilters: list[dict[str, Any]] = field(default_factory=list)
    next_cursor: str | None = None
    has_more: bool = False
    resolved_origin: str | None = None
    error: str | None = None


class TimelineBrowseProvider(Protocol):
    capabilities: TimelineBrowseProviderCapabilities

    async def browse(
        self,
        client: httpx.AsyncClient,
        category: str,
        *,
        subfilter: str | None = None,
        cursor: str | None = None,
        limit: int = 24,
    ) -> BrowsePageResult:
        ...


class CatalogBrowseProvider:
    def __init__(self, descriptor: CatalogDescriptor) -> None:
        self._desc = descriptor
        self.capabilities = TimelineBrowseProviderCapabilities(
            source_id=descriptor.id,
            display_name=descriptor.display_name,
            default_category=descriptor.default_category,  # type: ignore[arg-type]
            categories=tuple(descriptor.catalog_modes),  # type: ignore[arg-type]
            subfilters=tuple(descriptor.subfilters),  # type: ignore[arg-type]
            supports_quick_url_open=True,
            icon_kind=descriptor.icon_kind,
            capabilities_meta=descriptor.capabilities.to_frontend_dict(descriptor.search_categories),
        )

    async def browse(
        self,
        client: httpx.AsyncClient,
        category: str,
        *,
        subfilter: str | None = None,
        cursor: str | None = None,
        limit: int = 24,
    ) -> BrowsePageResult:
        return await browse_catalog(
            client,
            self._desc,
            category,
            subfilter=subfilter,
            cursor=cursor,
            limit=limit,
        )


class ForumBrowseProvider:
    def __init__(self, descriptor: ForumDescriptor) -> None:
        self._desc = descriptor
        self.capabilities = TimelineBrowseProviderCapabilities(
            source_id=descriptor.id,
            display_name=descriptor.display_name,
            default_category=descriptor.default_category,  # type: ignore[arg-type]
            categories=tuple(descriptor.catalog_modes),  # type: ignore[arg-type]
            subfilters=tuple(descriptor.subfilters),  # type: ignore[arg-type]
            supports_quick_url_open=True,
            icon_kind=descriptor.icon_kind,
            capabilities_meta=descriptor.capabilities.to_frontend_dict(descriptor.search_categories),
        )

    async def browse(
        self,
        client: httpx.AsyncClient,
        category: str,
        *,
        subfilter: str | None = None,
        cursor: str | None = None,
        limit: int = 24,
    ) -> BrowsePageResult:
        return await browse_forum_board(
            client,
            self._desc,
            category,
            subfilter=subfilter,
            cursor=cursor,
            limit=limit,
        )


class VideoPortalBrowseProvider:
    def __init__(self, descriptor: VideoPortalDescriptor) -> None:
        self._desc = descriptor
        self.capabilities = TimelineBrowseProviderCapabilities(
            source_id=descriptor.id,
            display_name=descriptor.display_name,
            default_category=descriptor.default_category,  # type: ignore[arg-type]
            categories=tuple(descriptor.catalog_modes),  # type: ignore[arg-type]
            subfilters=tuple(descriptor.subfilters),  # type: ignore[arg-type]
            supports_quick_url_open=True,
            icon_kind=descriptor.icon_kind,
            capabilities_meta=descriptor.capabilities.to_frontend_dict(descriptor.search_categories),
        )

    async def browse(
        self,
        client: httpx.AsyncClient,
        category: str,
        *,
        subfilter: str | None = None,
        cursor: str | None = None,
        limit: int = 24,
    ) -> BrowsePageResult:
        return await browse_video_portal(
            client,
            self._desc,
            category,
            subfilter=subfilter,
            cursor=cursor,
            limit=limit,
        )


class PinterestBrowseProvider:
    """Native Timeline Explore / Browse provider for Pinterest (videos, GIFs, photos, popular, recent)."""

    def __init__(self) -> None:
        self.capabilities = TimelineBrowseProviderCapabilities(
            source_id="pinterest",
            display_name="Pinterest",
            default_category="popular",
            categories=("popular", "recent", "photos", "videos", "gifs"),
            subfilters=(
                {"id": "design", "label_key": "pinterestDesign", "fallback_label": "Design & UI", "group": "category"},
                {"id": "motion", "label_key": "pinterestMotion", "fallback_label": "Motion & 3D", "group": "category"},
                {"id": "art", "label_key": "pinterestArt", "fallback_label": "Arte", "group": "category"},
                {"id": "photography", "label_key": "pinterestPhoto", "fallback_label": "Fotografia", "group": "category"},
                {"id": "architecture", "label_key": "pinterestArch", "fallback_label": "Arquitetura", "group": "category"},
                {"id": "fashion", "label_key": "pinterestFashion", "fallback_label": "Moda", "group": "category"},
                {"id": "wallpaper", "label_key": "pinterestWallpaper", "fallback_label": "Wallpapers", "group": "category"},
                {"id": "anime", "label_key": "pinterestAnime", "fallback_label": "Anime", "group": "category"},
            ),
            supports_quick_url_open=True,
            icon_kind="pinterest",
            capabilities_meta={
                "archetype": "social_visual",
                "supportsVideosTab": True,
                "supportsPlaylists": True,
                "supportsDirectories": True,
                "directoryKinds": ["categories"],
            },
        )

    async def browse(
        self,
        client: httpx.AsyncClient,
        category: str,
        *,
        subfilter: str | None = None,
        cursor: str | None = None,
        limit: int = 36,
    ) -> BrowsePageResult:
        from pathlib import Path as _PinBrowsePath
        from urllib.parse import quote as _quote
        from .pinterest_service import (
            async_browse_pinterest,
            get_pinterest_session_manager,
            PinterestAuthRequiredError,
        )

        data_dir = _PinBrowsePath(__file__).resolve().parent.parent.parent / "data"
        session_mgr = get_pinterest_session_manager(data_dir)
        try:
            res = await async_browse_pinterest(
                category=category or "popular",
                subfilter=subfilter or "",
                cursor=cursor,
                limit=limit,
                session_mgr=session_mgr,
            )
        except PinterestAuthRequiredError:
            return BrowsePageResult(
                source_id="pinterest",
                category=category or "popular",
                subfilter=subfilter,
                items=[],
                next_cursor=None,
                has_more=False,
                resolved_origin="https://www.pinterest.com",
                error="pinterest_auth_required",
            )

        mapped_items: list[dict[str, Any]] = []
        for idx, it in enumerate(res.get("items") or [], start=1):
            pin_id = str(it.get("pin_id") or it.get("id") or idx)
            pin_url = str(it.get("pin_url") or it.get("url") or f"https://www.pinterest.com/pin/{pin_id}/")
            mtype = (it.get("media_type") or "image").lower()
            is_vid = mtype == "video" or bool(it.get("is_video"))
            is_gif = mtype == "gif" or bool(it.get("is_gif"))
            thumb = str(it.get("thumbnail_url") or it.get("poster_url") or it.get("original_url") or "")
            orig = str(it.get("original_url") or thumb)
            v_direct = str(it.get("video_mp4_url") or it.get("video_stream_url") or it.get("video_url") or "")
            dur_s = float(it.get("duration_seconds") or 0.0)
            dur_str = f"{int(dur_s)//60}:{int(dur_s)%60:02d}" if dur_s > 0 else ("GIF" if is_gif else "")
            author = str(it.get("author") or it.get("author_username") or "Pinterest").strip()
            author_u = str(it.get("author_username") or "").strip().lstrip("@")
            mapped_items.append({
                "id": f"pin:{pin_id}",
                "source": "pinterest",
                "type": "video" if is_vid else ("gif" if is_gif else "photo_grid"),
                "mediaType": "video" if is_vid else ("gif" if is_gif else "photo"),
                "title": str(it.get("title") or f"Pin {pin_id}")[:160],
                "originalUrl": pin_url,
                "sourcePage": f"https://www.pinterest.com/{author_u}/" if author_u else "https://www.pinterest.com/",
                "thumbnailUrl": thumb,
                "previewHdUrl": orig,
                "photos": [orig] if (orig and not is_vid) else ([thumb] if thumb else []),
                "videoUrl": f"/api/proxy-video-stream?url={_quote(v_direct or pin_url, safe='')}&referer={_quote(pin_url, safe='')}" if (is_vid or (is_gif and v_direct)) else "",
                "duration": dur_str,
                "creatorId": f"pinterest:{author_u}" if author_u else f"pinterest:{pin_id}",
                "creatorName": author,
                "creatorHandle": f"@{author_u}" if author_u else "@pinterest",
                "creatorAvatar": "",
                "tags": [],
                "date": str(it.get("created_at") or ""),
            })

        return BrowsePageResult(
            source_id="pinterest",
            category=category or "popular",
            subfilter=subfilter,
            items=mapped_items,
            next_cursor=res.get("next_bookmark"),
            has_more=bool(res.get("has_more")),
            resolved_origin="https://www.pinterest.com",
        )


_BROWSE_PROVIDERS: dict[str, TimelineBrowseProvider] = {
    "pinterest": PinterestBrowseProvider(),
}


def register_browse_provider(provider: TimelineBrowseProvider) -> None:
    sid = str(provider.capabilities.source_id or "").strip().lower()
    if not sid:
        raise ValueError("Browse provider source_id must be non-empty")
    _BROWSE_PROVIDERS[sid] = provider


def _dynamic_browse_providers() -> dict[str, TimelineBrowseProvider]:
    merged: dict[str, TimelineBrowseProvider] = {}
    for c in list_catalog_descriptors():
        merged[c.id] = CatalogBrowseProvider(c)
    for f in list_forum_descriptors():
        merged[f.id] = ForumBrowseProvider(f)
    for vp in list_video_portal_descriptors():
        merged[vp.id] = VideoPortalBrowseProvider(vp)
    merged.update(_BROWSE_PROVIDERS)
    return merged


def list_browse_providers() -> tuple[TimelineBrowseProvider, ...]:
    return tuple(_dynamic_browse_providers().values())


def get_browse_provider(source_id: str) -> TimelineBrowseProvider | None:
    return _dynamic_browse_providers().get(str(source_id or "").strip().lower())
