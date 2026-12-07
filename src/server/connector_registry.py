"""Runtime loader and typed registry for external visual catalog, forum board, and image host connectors.

Reads connector manifests from `IMAGEX_CONNECTORS_FILE` (or `config/connectors.local.json`
when present), layered on top of read-only defaults shipped inside packaged builds. Keeps
engine, routing, search, and UI modules completely decoupled from specific upstream site
names or domains.
"""
from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from functools import lru_cache
import json
import os
from pathlib import Path
import re
import sys
import threading
from typing import Any
from urllib.parse import urlsplit, urlunsplit

from ..core import runtime_paths


def get_default_local_connectors_path() -> Path:
    return runtime_paths.get_app_base_dir() / "config" / "connectors.local.json"


DEFAULT_LOCAL_CONNECTORS_PATH = get_default_local_connectors_path()


VALID_CONTENT_RATINGS = ("sfw", "mixed", "nsfw", "auto")


def normalize_content_rating(value: Any) -> str:
    raw = str(value or "").strip().lower()
    if raw in ("sfw", "safe", "clean"):
        return "sfw"
    if raw in ("mixed", "partial"):
        return "mixed"
    if raw in ("nsfw", "adult", "explicit", "mature", "18+"):
        return "nsfw"
    return "auto"


@dataclass(frozen=True)
class SourceCapabilitiesSpec:
    archetype: str = "gallery_catalog"
    layout_mode: str = "editorial_wall"
    supports_comments: bool = False
    supports_source_likes: bool = False
    supports_native_playback: bool = False
    supports_videos_tab: bool = False
    supports_playlists: bool = False
    supports_artist_profiles: bool = True
    supports_directories: bool = True
    supports_thread_reader: bool = False
    directory_kinds: tuple[str, ...] = ()

    def to_frontend_dict(self, search_categories: tuple[str, ...]) -> dict[str, Any]:
        is_forum = self.archetype == "forum_board"
        is_catalog = self.archetype == "gallery_catalog"
        is_video_portal = self.archetype == "video_portal"
        return {
            "archetype": self.archetype,
            "layoutMode": self.layout_mode,
            "supportsComments": self.supports_comments,
            "supportsSourceLikes": self.supports_source_likes,
            "supportsNativePlayback": self.supports_native_playback,
            "supportsVideosTab": self.supports_videos_tab,
            "supportsPlaylists": self.supports_playlists,
            "supportsArtistProfiles": self.supports_artist_profiles,
            "supportsDirectories": self.supports_directories,
            "supportsThreadReader": self.supports_thread_reader,
            "directoryKinds": list(self.directory_kinds),
            "searchCategories": list(search_categories),
            "searchOptions": {
                "supportsBoardFilter": is_forum,
                "supportsSearchScope": is_forum,
                "supportsMediaFilter": is_forum,
                "supportsSubfilterSearch": is_forum or is_catalog or is_video_portal,
                "sortOptions": (
                    ["relevance", "recent", "replies"]
                    if is_forum
                    else (
                        ["relevance", "recent", "popular"]
                        if is_video_portal
                        else (["relevance", "popular", "recent"] if is_catalog else [])
                    )
                ),
            },
        }


_GENERIC_DISPLAY_SEO_WORDS = frozenset({
    "free", "video", "videos", "tube", "clip", "clips", "movie", "movies",
    "pic", "pics", "photo", "photos", "image", "images", "gallery", "galleries",
    "categories", "category", "watch", "online", "best", "hd", "4k", "full",
    "new", "hot", "sex", "porn", "porno", "xxx", "adult", "cam", "cams", "live",
    "and", "the", "for", "with", "of", "in", "on", "to",
})
_RAW_HOST_DISPLAY_RE = re.compile(r"^[A-Za-z0-9_-]+\.(?:com|net|org|tv|io|xxx|cc|co|me)$", re.IGNORECASE)


def sanitize_connector_display_name(raw_name: str, host: str = "") -> str:
    """Reject SEO-stuffed or raw-domain connector titles and fall back to a clean short label."""
    text = re.sub(r"\s+", " ", str(raw_name or "")).strip()
    clean_host = _clean_host(host)
    if text:
        low = text.lower()
        looks_like_raw_host = bool(_RAW_HOST_DISPLAY_RE.fullmatch(text)) or (clean_host and low == clean_host)
        words = [w for w in re.split(r"[^A-Za-z0-9]+", low) if w]
        alpha_words = [w for w in words if any(c.isalpha() for c in w)]
        has_seo_punctuation = any(sep in text for sep in (",", "&", "|", "::", "—", "·"))
        is_all_generic = bool(alpha_words) and all(w in _GENERIC_DISPLAY_SEO_WORDS for w in alpha_words)
        is_too_long = len(text) > 28 or len(words) > 3
        if not looks_like_raw_host and not has_seo_punctuation and not is_all_generic and not is_too_long:
            return text
    root_label = (clean_host.split(".", 1)[0] if clean_host else "") or ""
    cleaned_root = root_label.replace("-", " ").replace("_", " ").strip()
    return cleaned_root.title() if cleaned_root else (text[:28].strip() or "Custom Source")


@dataclass(frozen=True)
class CatalogDescriptor:
    id: str
    display_name: str
    base_url: str
    domains: tuple[str, ...] = ()
    domain_patterns: tuple[str, ...] = ()
    base_url_env: str = ""
    icon_kind: str = "gallery_catalog"
    root_mode: str = "api_list"
    catalog_modes: tuple[str, ...] = ("popular", "recent", "albums")
    default_category: str = "recent"
    search_categories: tuple[str, ...] = ("all", "profiles", "albums")
    subfilters: tuple[dict[str, str], ...] = ()
    capabilities: SourceCapabilitiesSpec = field(default_factory=SourceCapabilitiesSpec)
    browse: dict[str, Any] = field(default_factory=dict)
    selectors: dict[str, Any] = field(default_factory=dict)
    content_rating: str = "auto"
    auto_discovered: bool = False

    def effective_base_url(self) -> str:
        if self.base_url_env:
            override = os.environ.get(self.base_url_env, "").strip()
            if override:
                return override.rstrip("/")
        return self.base_url.rstrip("/")

    def matches_exact_domain(self, host: str) -> bool:
        return _match_exact_domain(host, self.domains, self.effective_base_url())

    def matches_pattern(self, host: str) -> bool:
        return _match_domain_pattern(host, self.domain_patterns)

    def matches_host(self, host: str) -> bool:
        return self.matches_exact_domain(host) or self.matches_pattern(host)


@dataclass(frozen=True)
class ForumDescriptor:
    id: str
    display_name: str
    base_url: str
    domains: tuple[str, ...] = ()
    domain_patterns: tuple[str, ...] = ()
    base_url_env: str = ""
    icon_kind: str = "forum_board"
    catalog_modes: tuple[str, ...] = ("albums", "videos", "gifs", "posts", "recent")
    default_category: str = "albums"
    search_categories: tuple[str, ...] = ("all", "profiles", "albums", "videos", "gifs", "posts")
    subfilters: tuple[dict[str, str], ...] = ()
    capabilities: SourceCapabilitiesSpec = field(
        default_factory=lambda: SourceCapabilitiesSpec(
            archetype="forum_board",
            supports_videos_tab=False,
            supports_thread_reader=True,
            directory_kinds=("boards",),
        )
    )
    forum: dict[str, Any] = field(default_factory=dict)
    content_rating: str = "auto"
    auto_discovered: bool = False

    def effective_base_url(self) -> str:
        if self.base_url_env:
            override = os.environ.get(self.base_url_env, "").strip()
            if override:
                return override.rstrip("/")
        return self.base_url.rstrip("/")

    def matches_exact_domain(self, host: str) -> bool:
        return _match_exact_domain(host, self.domains, self.effective_base_url())

    def matches_pattern(self, host: str) -> bool:
        return _match_domain_pattern(host, self.domain_patterns)

    def matches_host(self, host: str) -> bool:
        return self.matches_exact_domain(host) or self.matches_pattern(host)


@dataclass(frozen=True)
class VideoPortalDescriptor:
    id: str
    display_name: str
    canonical_origin: str
    domains: tuple[str, ...] = ()
    domain_patterns: tuple[str, ...] = ()
    base_url_env: str = ""
    icon_kind: str = "video_portal"
    accent_color: str = ""
    enabled: bool = True
    catalog_modes: tuple[str, ...] = ("videos", "popular", "recent", "playlists")
    default_category: str = "recent"
    search_categories: tuple[str, ...] = ("all", "profiles", "videos", "playlists")
    subfilters: tuple[dict[str, str], ...] = ()
    url_hints: dict[str, Any] = field(default_factory=dict)
    capabilities: SourceCapabilitiesSpec = field(
        default_factory=lambda: SourceCapabilitiesSpec(
            archetype="video_portal",
            layout_mode="video_wall",
            supports_comments=True,
            supports_source_likes=True,
            supports_native_playback=True,
            supports_videos_tab=True,
            supports_playlists=True,
            supports_artist_profiles=True,
            supports_directories=True,
            supports_thread_reader=False,
        )
    )
    routing: dict[str, Any] = field(default_factory=dict)
    video_cards: dict[str, Any] = field(default_factory=dict)
    profile: dict[str, Any] = field(default_factory=dict)
    watch: dict[str, Any] = field(default_factory=dict)
    comments: dict[str, Any] = field(default_factory=dict)
    browse: dict[str, Any] = field(default_factory=dict)
    search: dict[str, Any] = field(default_factory=dict)
    stream_fallback: dict[str, Any] = field(default_factory=dict)
    scraper: dict[str, Any] = field(default_factory=dict)
    content_rating: str = "auto"
    auto_discovered: bool = False

    @property
    def base_url(self) -> str:
        return self.canonical_origin

    def effective_base_url(self) -> str:
        if self.base_url_env:
            override = os.environ.get(self.base_url_env, "").strip()
            if override:
                return override.rstrip("/")
        return self.canonical_origin.rstrip("/")

    def matches_exact_domain(self, host: str) -> bool:
        return _match_exact_domain(host, self.domains, self.effective_base_url())

    def matches_pattern(self, host: str) -> bool:
        return _match_domain_pattern(host, self.domain_patterns)

    def matches_host(self, host: str) -> bool:
        return self.matches_exact_domain(host) or self.matches_pattern(host)

    def default_headers(self, referer: str | None = None) -> dict[str, str]:
        origin = self.effective_base_url()
        return {
            "Referer": referer or (origin + "/"),
            "Origin": origin,
            "Accept-Language": "en-US,en;q=0.9,pt-BR;q=0.8",
        }

    def origins_list(self) -> list[str]:
        origins: list[str] = []
        base = self.effective_base_url()
        if base:
            origins.append(base)
        for d in self.domains:
            clean = str(d or "").strip().removeprefix("*.")
            if not clean:
                continue
            origin = clean if "://" in clean else f"https://{clean}"
            if origin not in origins:
                origins.append(origin.rstrip("/"))
        return origins

    def to_frontend_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "displayName": self.display_name,
            "iconKind": self.icon_kind,
            "accentColor": self.accent_color,
            "urlHints": dict(self.url_hints or {}),
            "catalogModes": list(self.catalog_modes),
            "defaultCategory": self.default_category,
            "searchCategories": list(self.search_categories),
            "subfilters": [dict(sf) for sf in self.subfilters],
            "capabilities": self.capabilities.to_frontend_dict(self.search_categories),
            "origins": self.origins_list(),
            "contentRating": self.content_rating,
        }


@dataclass(frozen=True)
class ImageHostRule:
    id: str
    domains: tuple[str, ...] = ()
    viewer_path_prefixes: tuple[str, ...] = ()
    viewer_path_regex: str = ""
    direct_host_regex: str = ""
    direct_path_prefixes: tuple[str, ...] = ()
    direct_path_markers: tuple[str, ...] = ()
    thumb_to_full_replace: tuple[str, str] | None = None
    gateway_submit_names: tuple[str, ...] = ("imgContinue", "continue")
    content_rating: str = "auto"

    def matches_host(self, host: str) -> bool:
        h = _clean_host(host)
        if not h:
            return False
        for d in self.domains:
            d_clean = _clean_host(d)
            if h == d_clean or h.endswith("." + d_clean):
                return True
        if self.direct_host_regex:
            try:
                if re.search(self.direct_host_regex, h, re.IGNORECASE):
                    return True
            except re.error:
                pass
        return False


@dataclass(frozen=True)
class NativeAdapter:
    id: str
    display_name: str
    origin_url: str
    canonical_host: str
    domains: tuple[str, ...]
    media_domains: tuple[str, ...]
    aliases: tuple[str, ...]
    profile_paths: tuple[re.Pattern[str], ...]
    extractor: str
    content_rating: str = "auto"

    def matches_url(self, url: str, *, include_media: bool = False) -> bool:
        try:
            parts = urlsplit(url)
            host = (parts.hostname or "").lower().rstrip(".")
        except ValueError:
            return False
        return (
            parts.scheme in {"http", "https"}
            and parts.username is None
            and parts.password is None
            and any(host == domain or host.endswith("." + domain)
                    for domain in (self.domains + self.media_domains if include_media else self.domains))
        )


@dataclass(frozen=True)
class ConnectorBundle:
    catalogs: tuple[CatalogDescriptor, ...] = ()
    forums: tuple[ForumDescriptor, ...] = ()
    video_portals: tuple[VideoPortalDescriptor, ...] = ()
    native_adapters: tuple[NativeAdapter, ...] = ()
    image_hosts: tuple[ImageHostRule, ...] = ()


_BUNDLE_CACHE: tuple[str, float, ConnectorBundle] | None = None
_BUNDLE_LOCK = threading.RLock()
_CONFIG_PATHS_FOR_SCAN: ContextVar[tuple[Path, ...] | None] = ContextVar("connector_config_paths_for_scan", default=None)
_SCAN_BUNDLE: ContextVar[ConnectorBundle | None] = ContextVar("connector_scan_bundle", default=None)


def clear_connector_cache() -> None:
    global _BUNDLE_CACHE
    with _BUNDLE_LOCK:
        _BUNDLE_CACHE = None
        _native_adapter_index.cache_clear()


def _clean_host(host_or_url: str) -> str:
    raw = (host_or_url or "").strip()
    if "://" in raw:
        raw = urlsplit(raw).hostname or ""
    h = raw.lower().split(":", 1)[0].strip(".")
    if h.startswith("www."):
        h = h[4:]
    elif h.startswith("m."):
        h = h[2:]
    return h


def _match_exact_domain(
    host: str,
    domains: tuple[str, ...],
    effective_base_url: str = "",
) -> bool:
    h = _clean_host(host)
    if not h:
        return False
    all_domains = list(domains)
    if effective_base_url:
        base_host = _clean_host(effective_base_url)
        if base_host and base_host not in all_domains:
            all_domains.append(base_host)
    for d in all_domains:
        d_clean = _clean_host(d)
        if d_clean.startswith("*."):
            d_clean = d_clean[2:]
        if d_clean and (h == d_clean or h.endswith("." + d_clean)):
            return True
    return False


def _match_domain_pattern(
    host: str,
    patterns: tuple[str, ...],
) -> bool:
    h = _clean_host(host)
    if not h:
        return False
    for pat in patterns:
        p = pat.strip().lower()
        if p and p in h:
            return True
    return False


def _match_host(
    host: str,
    domains: tuple[str, ...],
    patterns: tuple[str, ...],
    effective_base_url: str = "",
) -> bool:
    return _match_exact_domain(host, domains, effective_base_url) or _match_domain_pattern(host, patterns)


def _parse_capabilities(
    raw: dict[str, Any] | None,
    *,
    default_archetype: str,
    default_layout_mode: str = "editorial_wall",
) -> SourceCapabilitiesSpec:
    data = raw or {}
    default_thread = default_archetype == "forum_board"
    default_dirs: tuple[str, ...] = ("boards",) if default_archetype == "forum_board" else ("categories",)
    raw_dirs = data.get("directoryKinds") or default_dirs
    normalized_dirs = tuple(
        "boards" if str(k).strip().lower() == "sections" else str(k).strip().lower()
        for k in raw_dirs
        if str(k).strip()
    )
    return SourceCapabilitiesSpec(
        archetype=str(data.get("archetype") or default_archetype),
        layout_mode=str(data.get("layoutMode") or default_layout_mode),
        supports_comments=bool(data.get("supportsComments", False)),
        supports_source_likes=bool(data.get("supportsSourceLikes", False)),
        supports_native_playback=bool(data.get("supportsNativePlayback", False)),
        supports_videos_tab=bool(data.get("supportsVideosTab", False)),
        supports_playlists=bool(data.get("supportsPlaylists", False)),
        supports_artist_profiles=bool(data.get("supportsArtistProfiles", True)),
        supports_directories=bool(data.get("supportsDirectories", True)),
        supports_thread_reader=bool(data.get("supportsThreadReader", default_thread)),
        directory_kinds=normalized_dirs,
    )


def get_writable_connectors_path() -> Path:
    env_path = os.environ.get("IMAGEX_CONNECTORS_FILE", "").strip()
    if env_path:
        return Path(env_path)
    return get_default_local_connectors_path()


def get_bundled_connectors_path() -> Path | None:
    """Read-only default connectors shipped inside the packaged executable, if any.

    `IMAGEX_BUNDLED_CONNECTORS_FILE` overrides the location (used by tests and custom builds).
    """
    env_path = os.environ.get("IMAGEX_BUNDLED_CONNECTORS_FILE", "").strip()
    if env_path:
        return Path(env_path)
    bundle_root = getattr(sys, "_MEIPASS", None)
    if getattr(sys, "frozen", False) and bundle_root:
        # Prefer the explicitly staged defaults, while retaining support for older packaging.
        folder = Path(bundle_root) / "config"
        shipped = folder / "connectors.defaults.json"
        return shipped if shipped.is_file() else folder / "connectors.local.json"
    return None


def _resolve_config_paths() -> list[Path]:
    """Return existing connector files in merge order: bundled defaults first, user file last."""
    candidates: list[Path] = []
    bundled = get_bundled_connectors_path()
    if bundled is not None:
        candidates.append(bundled)
    local_path = get_writable_connectors_path()
    candidates.extend((local_path, local_path.with_name("connectors.adapters.local.json")))
    out: list[Path] = []
    seen: set[str] = set()
    for p in candidates:
        try:
            key = str(p.resolve())
        except OSError:
            key = str(p)
        if key in seen or not p.is_file():
            continue
        seen.add(key)
        out.append(p)
    return out


@contextmanager
def connector_config_paths_for_scan():
    """Resolve paths once for a scan while retaining file-change checks on each load."""
    token = _CONFIG_PATHS_FOR_SCAN.set(tuple(_resolve_config_paths()))
    try:
        yield
    finally:
        _CONFIG_PATHS_FOR_SCAN.reset(token)


@contextmanager
def use_connector_bundle(bundle: ConnectorBundle | None = None):
    """Pin an already-loaded ConnectorBundle across nested lookups within a classification call."""
    active = bundle if bundle is not None else load_connector_bundle()
    token = _SCAN_BUNDLE.set(active)
    try:
        yield active
    finally:
        _SCAN_BUNDLE.reset(token)


_MERGE_KEYS = ("catalogs", "forums", "imageHosts", "videoPortals", "nativeAdapters")


def _merge_connector_payloads(payloads: list[dict[str, Any]]) -> dict[str, list[Any]]:
    """Merge connector payloads by id; later payloads override earlier entries with the same id."""
    merged: dict[str, list[Any]] = {}
    for key in _MERGE_KEYS:
        by_id: dict[str, Any] = {}
        anonymous: list[Any] = []
        for payload in payloads:
            for row in payload.get(key) or []:
                sid = str(row.get("id") or "").strip().lower() if isinstance(row, dict) else ""
                if sid:
                    by_id[sid] = row
                else:
                    anonymous.append(row)
        merged[key] = [*by_id.values(), *anonymous]
    return merged


def _read_native_adapters(rows: list[Any]) -> tuple[NativeAdapter, ...]:
    def strings(values: Any) -> tuple[str, ...]:
        return tuple(value.strip() for value in values if isinstance(value, str) and value.strip()) if isinstance(values, list) else ()

    def domains(values: Any) -> tuple[str, ...]:
        return tuple(domain.strip(".").lower() for domain in strings(values)
                     if re.fullmatch(r"[A-Za-z0-9.-]+", domain) and "." in domain.strip("."))

    adapters = []
    for row in rows:
        if not isinstance(row, dict) or row.get("enabled") is False:
            continue
        source_id = str(row.get("id") or "").strip().lower()
        origin_url = str(row.get("originUrl") or "").rstrip("/")
        hostnames = domains(row.get("domains"))
        canonical = str(row.get("canonicalHost") or "").lower()
        try:
            parts = urlsplit(origin_url)
            if (not source_id or not hostnames or parts.scheme != "https" or parts.username is not None
                    or parts.netloc != parts.hostname or parts.path or parts.query or parts.fragment
                    or not any(parts.hostname == domain or parts.hostname.endswith("." + domain) for domain in hostnames)):
                continue
            if not canonical:
                canonical = parts.hostname
            if not any(canonical == domain or canonical.endswith("." + domain) for domain in hostnames):
                continue
            patterns = tuple(re.compile(value, re.I) for value in strings(row.get("profilePaths")))
        except (ValueError, re.error):
            continue
        adapters.append(NativeAdapter(
            id=source_id, display_name=str(row.get("displayName") or source_id), origin_url=origin_url,
            canonical_host=canonical, domains=hostnames, media_domains=domains(row.get("mediaDomains")),
            aliases=tuple(value.lower() for value in strings(row.get("aliases"))),
            profile_paths=patterns, extractor=str(row.get("extractor") or ""),
            content_rating=normalize_content_rating(row.get("contentRating")),
        ))
    return tuple(adapters)


@lru_cache(maxsize=8)
def _native_adapter_index(local_override: str, bundled_override: str) -> dict[str, NativeAdapter]:
    return {name: row for row in load_connector_bundle().native_adapters for name in (row.id, *row.aliases)}


def get_native_adapter(source_id: str, *, _bundle: ConnectorBundle | None = None) -> NativeAdapter | None:
    sid = (source_id or "").strip().lower()
    if not sid:
        return None
    if _bundle is not None:
        return next((row for row in _bundle.native_adapters if sid == row.id or sid in row.aliases), None)
    return _native_adapter_index(
        os.environ.get("IMAGEX_CONNECTORS_FILE", ""),
        os.environ.get("IMAGEX_BUNDLED_CONNECTORS_FILE", ""),
    ).get(sid)


def native_adapter_for_url(url: str, *, _bundle: ConnectorBundle | None = None) -> NativeAdapter | None:
    if _bundle is not None:
        return next((row for row in _bundle.native_adapters if row.matches_url(url)), None)
    entries = _native_adapter_index(
        os.environ.get("IMAGEX_CONNECTORS_FILE", ""),
        os.environ.get("IMAGEX_BUNDLED_CONNECTORS_FILE", ""),
    )
    return next((row for sid, row in entries.items() if sid == row.id and row.matches_url(url)), None)


def native_adapter_url(source_id: str, fallback_url: str) -> str:
    row = get_native_adapter(source_id)
    if row is None:
        return fallback_url
    original = urlsplit(fallback_url)
    configured = urlsplit(row.origin_url)
    return urlunsplit((configured.scheme, configured.netloc, original.path, original.query, original.fragment))


def native_adapter_origin(source_id: str, fallback: str) -> str:
    row = get_native_adapter(source_id)
    return row.origin_url if row else fallback


def native_adapter_host(source_id: str, fallback: str) -> str:
    row = get_native_adapter(source_id)
    return row.canonical_host if row else fallback


def native_adapter_matches(source_id: str, url: str, *, include_media: bool = False) -> bool:
    row = get_native_adapter(source_id)
    return row is not None and row.matches_url(url, include_media=include_media)


def load_connector_bundle(force_reload: bool = False) -> ConnectorBundle:
    global _BUNDLE_CACHE
    if force_reload:
        clear_connector_cache()
    else:
        pinned = _SCAN_BUNDLE.get()
        if pinned is not None:
            return pinned
    scan_paths = None if force_reload else _CONFIG_PATHS_FOR_SCAN.get()
    paths = _resolve_config_paths() if scan_paths is None else scan_paths
    if not paths:
        return ConnectorBundle()
    stamps: list[str] = []
    for p in paths:
        try:
            stamps.append(f"{p}:{p.stat().st_mtime_ns}")
        except OSError:
            continue
    key = "|".join(stamps)
    with _BUNDLE_LOCK:
        if _BUNDLE_CACHE is not None and _BUNDLE_CACHE[0] == key:
            return _BUNDLE_CACHE[2]
    payloads: list[dict[str, Any]] = []
    for p in paths:
        try:
            raw_payload = json.loads(p.read_text(encoding="utf-8"))
        except Exception:
            continue
        if isinstance(raw_payload, dict):
            payloads.append(raw_payload)
    if not payloads:
        return ConnectorBundle()
    payload = _merge_connector_payloads(payloads)
    mtime = 0.0

    native_adapters = _read_native_adapters(payload.get("nativeAdapters") or [])

    def _raw_hosts(raw_row: dict[str, Any], origin_str: str) -> set[str]:
        hosts_out: set[str] = set()
        for d in (raw_row.get("domains") or []):
            ch = _clean_host(str(d or "").removeprefix("*."))
            if ch:
                hosts_out.add(ch)
        if origin_str:
            oh = _clean_host(origin_str)
            if oh:
                hosts_out.add(oh)
        return hosts_out

    owned_domains: set[str] = set()
    for adapter in native_adapters:
        for d in adapter.domains:
            ch = _clean_host(d)
            if ch:
                owned_domains.add(ch)
        oh = _clean_host(adapter.origin_url)
        if oh:
            owned_domains.add(oh)
    for section_key in ("catalogs", "forums", "videoPortals"):
        for raw in payload.get(section_key) or []:
            if not isinstance(raw, dict) or raw.get("enabled") is False:
                continue
            if raw.get("autoDiscovered"):
                continue
            origin_str = str(raw.get("canonicalOrigin") or raw.get("baseUrl") or "").strip()
            owned_domains.update(_raw_hosts(raw, origin_str))

    def _is_shadowed_auto_connector(raw_row: dict[str, Any], origin_str: str) -> bool:
        if not raw_row.get("autoDiscovered"):
            return False
        hosts_set = _raw_hosts(raw_row, origin_str)
        if not hosts_set:
            return False
        if any(adapter.matches_url(f"https://{h}/") for adapter in native_adapters for h in hosts_set):
            return True
        return hosts_set.issubset(owned_domains)

    catalogs: list[CatalogDescriptor] = []
    for raw in payload.get("catalogs") or []:
        if not isinstance(raw, dict) or not raw.get("id") or not raw.get("baseUrl"):
            continue
        base_str = str(raw["baseUrl"]).rstrip("/")
        if _is_shadowed_auto_connector(raw, base_str):
            continue
        is_auto = bool(raw.get("autoDiscovered", False))
        raw_dname = str(raw.get("displayName") or raw["id"])
        primary_host = next((str(d) for d in (raw.get("domains") or []) if d), base_str)
        display_name = sanitize_connector_display_name(raw_dname, primary_host) if is_auto else raw_dname
        root_mode = str(raw.get("rootMode") or "api_list")
        default_layout = "category_showcase" if root_mode == "category_first" else "editorial_wall"
        catalogs.append(
            CatalogDescriptor(
                id=str(raw["id"]).strip().lower(),
                display_name=display_name,
                base_url=base_str,
                domains=tuple(str(d) for d in (raw.get("domains") or [])),
                domain_patterns=tuple(str(p) for p in (raw.get("domainPatterns") or [])),
                base_url_env=str(raw.get("baseUrlEnv") or ""),
                icon_kind=str(raw.get("iconKind") or "gallery_catalog"),
                root_mode=root_mode,
                catalog_modes=tuple(str(m) for m in (raw.get("catalogModes") or ("popular", "recent", "albums"))),
                default_category=str(raw.get("defaultCategory") or "recent"),
                search_categories=tuple(str(c) for c in (raw.get("searchCategories") or ("all", "profiles", "albums"))),
                subfilters=tuple(dict(sf) for sf in (raw.get("subfilters") or []) if isinstance(sf, dict)),
                capabilities=_parse_capabilities(
                    raw.get("capabilities"),
                    default_archetype="gallery_catalog",
                    default_layout_mode=default_layout,
                ),
                browse=dict(raw.get("browse") or {}),
                selectors=dict(raw.get("selectors") or {}),
                content_rating=normalize_content_rating(raw.get("contentRating")),
                auto_discovered=is_auto,
            )
        )

    forums: list[ForumDescriptor] = []
    for raw in payload.get("forums") or []:
        if not isinstance(raw, dict) or not raw.get("id") or not raw.get("baseUrl"):
            continue
        base_str = str(raw["baseUrl"]).rstrip("/")
        if _is_shadowed_auto_connector(raw, base_str):
            continue
        is_auto = bool(raw.get("autoDiscovered", False))
        raw_dname = str(raw.get("displayName") or raw["id"])
        primary_host = next((str(d) for d in (raw.get("domains") or []) if d), base_str)
        display_name = sanitize_connector_display_name(raw_dname, primary_host) if is_auto else raw_dname
        forums.append(
            ForumDescriptor(
                id=str(raw["id"]).strip().lower(),
                display_name=display_name,
                base_url=base_str,
                domains=tuple(str(d) for d in (raw.get("domains") or [])),
                domain_patterns=tuple(str(p) for p in (raw.get("domainPatterns") or [])),
                base_url_env=str(raw.get("baseUrlEnv") or ""),
                icon_kind=str(raw.get("iconKind") or "forum_board"),
                catalog_modes=tuple(str(m) for m in (raw.get("catalogModes") or ("albums", "videos", "gifs", "posts", "recent"))),
                default_category=str(raw.get("defaultCategory") or "albums"),
                search_categories=tuple(
                    str(c) for c in (raw.get("searchCategories") or ("all", "profiles", "albums", "videos", "gifs", "posts"))
                ),
                subfilters=tuple(dict(sf) for sf in (raw.get("subfilters") or []) if isinstance(sf, dict)),
                capabilities=_parse_capabilities(
                    raw.get("capabilities"),
                    default_archetype="forum_board",
                    default_layout_mode="forum_index",
                ),
                forum=dict(raw.get("forum") or {}),
                content_rating=normalize_content_rating(raw.get("contentRating")),
                auto_discovered=is_auto,
            )
        )

    hosts: list[ImageHostRule] = []
    for raw in payload.get("imageHosts") or []:
        if not isinstance(raw, dict) or not raw.get("id"):
            continue
        rep = raw.get("thumbToFullReplace")
        rep_tuple: tuple[str, str] | None = (
            (str(rep[0]), str(rep[1])) if isinstance(rep, list) and len(rep) == 2 else None
        )
        hosts.append(
            ImageHostRule(
                id=str(raw["id"]).strip().lower(),
                domains=tuple(str(d) for d in (raw.get("domains") or [])),
                viewer_path_prefixes=tuple(str(p) for p in (raw.get("viewerPathPrefixes") or [])),
                viewer_path_regex=str(raw.get("viewerPathRegex") or ""),
                direct_host_regex=str(raw.get("directHostRegex") or ""),
                direct_path_prefixes=tuple(str(p) for p in (raw.get("directPathPrefixes") or [])),
                direct_path_markers=tuple(str(p) for p in (raw.get("directPathMarkers") or [])),
                thumb_to_full_replace=rep_tuple,
                gateway_submit_names=tuple(str(n) for n in (raw.get("gatewaySubmitNames") or ("imgContinue", "continue"))),
                content_rating=normalize_content_rating(raw.get("contentRating")),
            )
        )

    video_portals: list[VideoPortalDescriptor] = []
    for raw in payload.get("videoPortals") or []:
        if not isinstance(raw, dict) or not raw.get("id"):
            continue
        if raw.get("enabled") is False:
            continue
        origin = str(raw.get("canonicalOrigin") or raw.get("baseUrl") or "").strip().rstrip("/")
        domains = tuple(str(d) for d in (raw.get("domains") or []) if d)
        if not origin and domains:
            origin = f"https://{domains[0].removeprefix('*.')}"
        if not origin:
            continue
        if _is_shadowed_auto_connector(raw, origin):
            continue
        is_auto = bool(raw.get("autoDiscovered", False))
        raw_dname = str(raw.get("displayName") or raw["id"])
        primary_host = domains[0] if domains else origin
        display_name = sanitize_connector_display_name(raw_dname, primary_host) if is_auto else raw_dname
        video_portals.append(
            VideoPortalDescriptor(
                id=str(raw["id"]).strip().lower(),
                display_name=display_name,
                canonical_origin=origin,
                domains=domains,
                domain_patterns=tuple(str(p) for p in (raw.get("domainPatterns") or [])),
                base_url_env=str(raw.get("baseUrlEnv") or ""),
                icon_kind=str(raw.get("iconKind") or "video_portal"),
                accent_color=str(raw.get("accentColor") or ""),
                enabled=bool(raw.get("enabled", True)),
                catalog_modes=tuple(
                    str(m) for m in (raw.get("catalogModes") or ("videos", "popular", "recent", "playlists"))
                ),
                default_category=str(raw.get("defaultCategory") or "recent"),
                search_categories=tuple(
                    str(c) for c in (raw.get("searchCategories") or ("all", "profiles", "videos", "playlists"))
                ),
                subfilters=tuple(dict(sf) for sf in (raw.get("subfilters") or []) if isinstance(sf, dict)),
                url_hints=dict(raw.get("urlHints") or {}),
                capabilities=_parse_capabilities(
                    raw.get("capabilities"),
                    default_archetype="video_portal",
                    default_layout_mode="video_wall",
                ),
                routing=dict(raw.get("routing") or {}),
                video_cards=dict(raw.get("videoCards") or {}),
                profile=dict(raw.get("profile") or {}),
                watch=dict(raw.get("watch") or {}),
                comments=dict(raw.get("comments") or {}),
                browse=dict(raw.get("browse") or {}),
                search=dict(raw.get("search") or {}),
                stream_fallback=dict(raw.get("streamFallback") or {}),
                scraper=dict(raw["scraper"]) if isinstance(raw.get("scraper"), dict) else {},
                content_rating=normalize_content_rating(raw.get("contentRating")),
                auto_discovered=is_auto,
            )
        )

    bundle = ConnectorBundle(
        catalogs=tuple(catalogs),
        forums=tuple(forums),
        video_portals=tuple(video_portals),
        native_adapters=native_adapters,
        image_hosts=tuple(hosts),
    )
    with _BUNDLE_LOCK:
        _BUNDLE_CACHE = (key, mtime, bundle)
    return bundle


def list_catalog_descriptors() -> tuple[CatalogDescriptor, ...]:
    return load_connector_bundle().catalogs


def list_forum_descriptors() -> tuple[ForumDescriptor, ...]:
    return load_connector_bundle().forums


def list_video_portal_descriptors() -> tuple[VideoPortalDescriptor, ...]:
    return load_connector_bundle().video_portals


def list_image_host_rules() -> tuple[ImageHostRule, ...]:
    return load_connector_bundle().image_hosts


def get_connector_descriptor(
    source_id: str,
    *,
    _bundle: ConnectorBundle | None = None,
) -> CatalogDescriptor | ForumDescriptor | VideoPortalDescriptor | None:
    sid = str(source_id or "").strip().lower()
    bundle = _bundle if _bundle is not None else load_connector_bundle()
    for c in bundle.catalogs:
        if c.id == sid:
            return c
    for f in bundle.forums:
        if f.id == sid:
            return f
    for vp in bundle.video_portals:
        if vp.id == sid:
            return vp
    return None


def find_connector_for_url(
    url: str,
    *,
    _bundle: ConnectorBundle | None = None,
) -> CatalogDescriptor | ForumDescriptor | VideoPortalDescriptor | None:
    host = _clean_host(url)
    if not host:
        return None
    bundle = _bundle if _bundle is not None else load_connector_bundle()
    # Pass 1: exact / subdomain domain matches always take precedence over substring patterns
    for c in bundle.catalogs:
        if c.matches_exact_domain(host):
            return c
    for f in bundle.forums:
        if f.matches_exact_domain(host):
            return f
    for vp in bundle.video_portals:
        if vp.matches_exact_domain(host):
            return vp
    # Pass 2: fallback substring pattern matches
    for c in bundle.catalogs:
        if c.matches_pattern(host):
            return c
    for f in bundle.forums:
        if f.matches_pattern(host):
            return f
    for vp in bundle.video_portals:
        if vp.matches_pattern(host):
            return vp
    return None


def has_connector_for_host(host_or_url: str, *, _bundle: ConnectorBundle | None = None) -> bool:
    """Return True if any configured catalog, forum, video portal, image host, or native adapter matches host."""
    host = _clean_host(host_or_url)
    if not host:
        return False
    bundle = _bundle if _bundle is not None else load_connector_bundle()
    url = f"https://{host}/"
    if find_connector_for_url(url, _bundle=bundle) is not None:
        return True
    if any(rule.matches_host(host) for rule in bundle.image_hosts):
        return True
    return any(nat.matches_url(url, include_media=True) for nat in bundle.native_adapters)


def get_content_rating_for_host(host_or_url: str, *, _bundle: ConnectorBundle | None = None) -> str:
    """Resolve contentRating ('sfw'|'mixed'|'nsfw'|'auto') for a host across all connector types."""
    host = _clean_host(host_or_url)
    if not host:
        return "auto"
    bundle = _bundle if _bundle is not None else load_connector_bundle()
    conn = find_connector_for_url(f"https://{host}/", _bundle=bundle)
    if conn is not None:
        return getattr(conn, "content_rating", "auto") or "auto"
    for rule in bundle.image_hosts:
        if rule.matches_host(host):
            return rule.content_rating or "auto"
    for nat in bundle.native_adapters:
        if nat.matches_url(f"https://{host}/", include_media=True):
            return nat.content_rating or "auto"
    return "auto"


def get_content_rating_for_source(source_id: str, *, _bundle: ConnectorBundle | None = None) -> str:
    """Resolve contentRating ('sfw'|'mixed'|'nsfw'|'auto') by source/connector ID."""
    sid = str(source_id or "").strip().lower()
    if not sid:
        return "auto"
    bundle = _bundle if _bundle is not None else load_connector_bundle()
    conn = get_connector_descriptor(sid, _bundle=bundle)
    if conn is not None:
        return getattr(conn, "content_rating", "auto") or "auto"
    nat = get_native_adapter(sid, _bundle=bundle)
    if nat is not None:
        return nat.content_rating or "auto"
    return "auto"
