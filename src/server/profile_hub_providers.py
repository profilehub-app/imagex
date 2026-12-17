"""Extensible source provider registry and safe profile/creator routing.

Centralizes known public providers (YouTube) and generic descriptor-driven
video/catalog/forum providers so sources work cleanly across Watch View,
Artists, Source Comments, Directory, and Batch Avatar Hydration without
hardcoded per-site branches scattered across modules.
"""
from __future__ import annotations

from dataclasses import dataclass
import re
import threading
from urllib.parse import urljoin, urlsplit, urlunsplit
from typing import Any, Callable


from .connector_registry import (
    CatalogDescriptor,
    ForumDescriptor,
    VideoPortalDescriptor,
    find_connector_for_url,
    native_adapter_for_url,
)
from .profile_hub_execution import https_url

_GENERIC_PROFILE_PATH_RE = re.compile(
    r"/(?:profile|user|users/profiles|users|channel|channels|creator|creators|artist|artists|model|models|"
    r"performer|performers|pornstar|pornstars|star|studio|studios|u|c|p)/[^/?#\s]+/?|/@[^/?#\s]+/?",
    re.IGNORECASE,
)
_GENERIC_DENIED_PREFIXES = (
    "/watch",
    "/video",
    "/videos",
    "/search",
    "/tag/",
    "/tags/",
    "/cat/",
    "/category/",
    "/categories/",
    "/login",
    "/signup",
    "/register",
)
_YOUTUBE_HANDLE_RE = re.compile(
    r"/(?:@[^/?#\s]+|channel/UC[A-Za-z0-9_-]{22}|(?:c|user)/[^/?#\s]+)"
    r"(?:/(?:videos|shorts|streams|live|playlists|featured|releases|podcasts|community|posts|about))?/?",
    re.IGNORECASE,
)
_YOUTUBE_CHANNEL_ID_RE = re.compile(r"UC[A-Za-z0-9_-]{22}")


_YTDLP_EXTRACTORS_LOCK = threading.Lock()
_YTDLP_EXTRACTORS: tuple[Any, ...] | None = None


def _get_ytdlp_extractors() -> tuple[Any, ...]:
    global _YTDLP_EXTRACTORS
    if _YTDLP_EXTRACTORS is not None:
        return _YTDLP_EXTRACTORS
    with _YTDLP_EXTRACTORS_LOCK:
        if _YTDLP_EXTRACTORS is None:
            from yt_dlp.extractor import gen_extractors
            _YTDLP_EXTRACTORS = tuple(
                ie for ie in gen_extractors()
                if (getattr(ie, "IE_NAME", "") or "").lower() != "generic"
            )
        return _YTDLP_EXTRACTORS


def match_ytdlp_video_id(url: str) -> str | None:
    if not isinstance(url, str) or not url.strip():
        return None
    try:
        for ie in _get_ytdlp_extractors():
            try:
                if ie.suitable(url):
                    return ie._match_id(url)
            except Exception:
                continue
    except Exception:
        return None
    return None


def _extractor_video_id(extractor_name, url):
    try:
        from yt_dlp.extractor import get_info_extractor
        extractor = get_info_extractor(extractor_name)
        return extractor._match_id(url) if extractor.suitable(url) else None
    except (ValueError, AttributeError, KeyError):
        return None


@dataclass(frozen=True)
class ProfileProviderSpec:
    provider_id: str
    domains: tuple[str, ...] = ()
    domain_prefixes: tuple[str, ...] = ()
    domain_suffixes: tuple[str, ...] = ()
    profile_path_patterns: tuple[re.Pattern[str], ...] = ()
    avatar_selectors: tuple[str, ...] = ()
    avatar_bg_selectors: tuple[str, ...] = ()
    confirmed_no_avatar_selectors: tuple[tuple[str, str] | str, ...] = ()
    profile_meta_fallback_allowed: bool = False
    max_html_bytes: int = 1536 * 1024
    video_identity_resolver: Callable[[str], str | None] | None = None
    custom_path_matcher: Callable[[str], bool] | None = None

    def video_identity(self, url: str) -> str | None:
        return self.video_identity_resolver(url) if self.video_identity_resolver else None

    def matches_host(self, host: str) -> bool:
        h = host.lower().lstrip(".").removeprefix("www.").removeprefix("m.")
        if h in self.domains:
            return True
        if any(h.endswith(f".{d}") for d in self.domains if d):
            return True
        if any(h == p or h.startswith(f"{p}.") or h.startswith(p) and "." in h for p in self.domain_prefixes):
            # Guard prefix match to label boundary (e.g. mirror subdomains/numbering)
            first_label = h.split(".", 1)[0]
            if any(first_label.startswith(p) for p in self.domain_prefixes):
                return True
        if any(h.endswith(s) for s in self.domain_suffixes):
            return True
        return False

    def allows_profile_path(self, path: str) -> bool:
        norm = path or "/"
        if self.custom_path_matcher is not None:
            return bool(self.custom_path_matcher(norm))
        if any(norm.lower().startswith(bad) for bad in _GENERIC_DENIED_PREFIXES):
            return False
        if self.profile_path_patterns:
            return any(pat.fullmatch(norm) for pat in self.profile_path_patterns)
        return bool(_GENERIC_PROFILE_PATH_RE.fullmatch(norm))


GENERIC_PROVIDER = ProfileProviderSpec(
    provider_id="generic",
    video_identity_resolver=match_ytdlp_video_id,
    profile_path_patterns=(_GENERIC_PROFILE_PATH_RE,),
    avatar_selectors=(
        "img#getAvatar",
        "#avatarPicture img",
        "img.chlogo",
        ".pf-avatar img",
        ".landing-info__logo-image",
        "[class*=profile-avatar] img",
        "img[class*=avatar]",
    ),
    avatar_bg_selectors=(".pf-avatar",),
    confirmed_no_avatar_selectors=(
        (".pf-avatar .pf-letter", ".pf-avatar img"),
        "img#getAvatar[src*='/users/default/']",
    ),
    profile_meta_fallback_allowed=True,
    max_html_bytes=2 * 1024 * 1024,
)

_PINTEREST_RESERVED_ROOTS = frozenset({
    "pin", "pins", "ideas", "today", "business", "search", "explore",
    "settings", "login", "signup", "password", "about", "_", "resource", "v3",
})
_PINTEREST_PIN_ID_RE = re.compile(r"/pin/(?:[^/]*?--)?(\d+)(?:/|$)", re.IGNORECASE)


def _pinterest_video_identity(url: str) -> str | None:
    if not isinstance(url, str) or not url.strip():
        return None
    m = _PINTEREST_PIN_ID_RE.search(urlsplit(url).path or "")
    return f"pinterest:{m.group(1)}" if m else None


def _pinterest_profile_path_ok(path: str) -> bool:
    norm = (path or "/").strip("/")
    if not norm:
        return False
    segments = [s for s in norm.split("/") if s]
    if not segments:
        return False
    first = segments[0].lower()
    if first in _PINTEREST_RESERVED_ROOTS or first.startswith("_"):
        return False
    return len(segments) <= 2 and bool(re.fullmatch(r"[A-Za-z0-9._-]{2,64}", segments[0]))


_BUILTIN_PROVIDERS: tuple[ProfileProviderSpec, ...] = (
    ProfileProviderSpec(
        provider_id="youtube",
        video_identity_resolver=lambda url: _extractor_video_id('Youtube', url),
        domains=("youtube.com", "youtu.be"),
        domain_suffixes=(".youtube.com",),
        profile_path_patterns=(_YOUTUBE_HANDLE_RE,),
        avatar_selectors=(
            "link[rel='image_src']",
            "meta[property='og:image']",
        ),
        profile_meta_fallback_allowed=True,
        max_html_bytes=2 * 1024 * 1024,
    ),
    ProfileProviderSpec(
        provider_id="pinterest",
        video_identity_resolver=_pinterest_video_identity,
        domains=(
            "pinterest.com", "pin.it", "pinterest.co.uk", "pinterest.de",
            "pinterest.fr", "pinterest.es", "pinterest.it", "pinterest.jp",
            "pinterest.ca", "pinterest.com.mx", "pinterest.com.au", "pinterest.pt",
        ),
        domain_prefixes=("pinterest",),
        domain_suffixes=(".pinterest.com",),
        avatar_selectors=("meta[property='og:image']",),
        profile_meta_fallback_allowed=True,
        max_html_bytes=2 * 1024 * 1024,
        custom_path_matcher=_pinterest_profile_path_ok,
    ),
)

_REGISTRY: dict[str, ProfileProviderSpec] = {spec.provider_id: spec for spec in _BUILTIN_PROVIDERS}


def _spec_from_connector(conn: CatalogDescriptor | ForumDescriptor | VideoPortalDescriptor) -> ProfileProviderSpec:
    if isinstance(conn, VideoPortalDescriptor):
        from .video_portal_engine import allows_portal_profile_path, extract_portal_video_id

        base_host = (urlsplit(conn.effective_base_url()).hostname or "").lower()
        clean_domains = tuple(
            dict.fromkeys(
                d.strip().lower().removeprefix("*.")
                for d in (*conn.domains, base_host)
                if d and d.strip()
            )
        )
        def _portal_path_ok(path: str, _desc: VideoPortalDescriptor = conn) -> bool:
            norm = path or "/"
            if any(norm.lower().startswith(bad) for bad in _GENERIC_DENIED_PREFIXES):
                return False
            if allows_portal_profile_path(norm, _desc):
                return True
            return bool(_GENERIC_PROFILE_PATH_RE.fullmatch(norm))

        return ProfileProviderSpec(
            provider_id=conn.id,
            domains=clean_domains,
            domain_prefixes=conn.domain_patterns,
            avatar_selectors=tuple(
                conn.profile.get("avatarSelectors") or (".profile-pic img", "meta[property='og:image']")
            ),
            profile_meta_fallback_allowed=True,
            video_identity_resolver=lambda url, _desc=conn: extract_portal_video_id(url, _desc),
            custom_path_matcher=_portal_path_ok,
        )
    if isinstance(conn, ForumDescriptor):
        return ProfileProviderSpec(
            provider_id=conn.id,
            domains=conn.domains,
            domain_prefixes=conn.domain_patterns,
            profile_path_patterns=(
                re.compile(r"/(?:threads|forums|members)/[^/?#\s]+(?:/page\d+)?/?"),
            ),
            avatar_selectors=(".avatarcontainer img", ".userinfo img", "img.avatar"),
            profile_meta_fallback_allowed=True,
        )
    return ProfileProviderSpec(
        provider_id=conn.id,
        domains=conn.domains,
        domain_prefixes=conn.domain_patterns,
        profile_path_patterns=(
            re.compile(r"/(?:pornstars|models|channels|creators|artists|tags)/[^/?#\s]+/?"),
            re.compile(r"/(?!popular(?:/|$)|recent(?:/|$)|rating(?:/|$)|likes(?:/|$)|views(?:/|$)|galleries/|pics/|search/|page/)[a-z0-9-]+/?"),
        ),
        avatar_selectors=(
            ".model-info img",
            ".channel-info img",
            ".pornstar-info img",
            ".artist-info img",
            "img.avatar",
        ),
        profile_meta_fallback_allowed=True,
    )


def register_provider(spec: ProfileProviderSpec) -> None:
    """Register or override a creator/source provider specification."""
    _REGISTRY[spec.provider_id] = spec


def unregister_provider(provider_id: str) -> None:
    """Remove a custom provider if registered (built-ins remain restoreable)."""
    _REGISTRY.pop(provider_id, None)


def list_providers() -> tuple[ProfileProviderSpec, ...]:
    return tuple(_REGISTRY.values())


def resolve_provider(url: str | None) -> ProfileProviderSpec:
    """Resolve matching provider spec for a URL, falling back to GENERIC_PROVIDER."""
    if not isinstance(url, str) or not url.strip():
        return GENERIC_PROVIDER
    host = (urlsplit(url).hostname or "").lower().removeprefix("www.").removeprefix("m.")
    if not host:
        return GENERIC_PROVIDER
    # Check custom/non-builtin registrations before defaults so overrides take effect first.
    builtin_ids = {p.provider_id for p in _BUILTIN_PROVIDERS}
    for pid, spec in reversed(list(_REGISTRY.items())):
        if pid not in builtin_ids and spec.matches_host(host):
            return spec
    for spec in _REGISTRY.values():
        if spec.matches_host(host):
            return spec
    adapter = native_adapter_for_url(url)
    if adapter is not None:
        return ProfileProviderSpec(
            provider_id=adapter.id, domains=adapter.domains, profile_path_patterns=adapter.profile_paths,
            avatar_selectors=GENERIC_PROVIDER.avatar_selectors,
            avatar_bg_selectors=GENERIC_PROVIDER.avatar_bg_selectors,
            confirmed_no_avatar_selectors=GENERIC_PROVIDER.confirmed_no_avatar_selectors,
            profile_meta_fallback_allowed=True,
            max_html_bytes=GENERIC_PROVIDER.max_html_bytes,
            video_identity_resolver=(
                (lambda value: _extractor_video_id(adapter.extractor, value)) if adapter.extractor else match_ytdlp_video_id
            ),
        )
    conn = find_connector_for_url(url)
    if conn is not None:
        return _spec_from_connector(conn)
    return GENERIC_PROVIDER


def canonicalize_profile_url(url: str) -> str | None:
    """Normalize URL to validated fragment-free HTTPS URL, returning None if unsafe/invalid."""
    if not isinstance(url, str):
        return None
    raw = url.strip()
    if not raw:
        return None
    try:
        parsed = urlsplit(raw)
        clean = urlunsplit((parsed.scheme, parsed.netloc, parsed.path, parsed.query, ""))
        return https_url(clean)
    except ValueError:
        return None


def _base_domain(host: str) -> str:
    return (host or "").lower().removeprefix("www.").removeprefix("m.")


def normalize_source_author_url(record: dict, source_url: str) -> str | None:
    """Validate and canonicalize a creator/author/commenter profile URL from source data.

    Rejects cross-site links, credentials, video/category/search routes, and unsafe URLs.
    Supports known providers explicitly and future generic providers via same-owner routing.
    """
    if not isinstance(source_url, str) or not isinstance(record, dict):
        return None
    owner_spec = resolve_provider(source_url)
    owner_host = _base_domain(urlsplit(source_url).hostname or "")
    if not owner_host:
        return None

    if owner_spec.provider_id == "youtube":
        cid = record.get("author_id")
        canonical = (
            f"https://www.youtube.com/channel/{cid}"
            if isinstance(cid, str) and _YOUTUBE_CHANNEL_ID_RE.fullmatch(cid)
            else None
        )
        raw_author_url = record.get("author_url")
        if isinstance(raw_author_url, str) and raw_author_url.strip():
            raw_joined = urljoin("https://www.youtube.com", raw_author_url.strip())
            try:
                safe = https_url(raw_joined)
            except ValueError:
                return canonical
            parsed = urlsplit(safe)
            target_host = _base_domain(parsed.hostname or "")
            if parsed.query:
                return canonical
            if target_host == "youtube.com" and owner_spec.allows_profile_path(parsed.path):
                if canonical and parsed.path.startswith("/channel/") and parsed.path != f"/channel/{cid}":
                    return canonical
                return safe
        return canonical

    raw_author_url = record.get("author_url")
    if not isinstance(raw_author_url, str) or not raw_author_url.strip():
        return None
    base_url = f"https://{urlsplit(source_url).netloc or owner_host}"
    try:
        safe = https_url(urljoin(base_url, raw_author_url.strip()))
    except ValueError:
        return None

    parsed = urlsplit(safe)
    if parsed.query:
        return None
    target_host = _base_domain(parsed.hostname or "")
    # Enforce same-owner host parity unless identical provider domain alias (e.g. locale subdomain -> apex)
    if owner_spec.provider_id == "generic":
        if target_host != owner_host:
            return None
    else:
        owner_conn = find_connector_for_url(source_url)
        if owner_conn is not None:
            if not owner_conn.matches_host(target_host):
                return None
        elif not owner_spec.matches_host(target_host):
            return None

    if owner_spec.allows_profile_path(parsed.path):
        return safe
    return None
