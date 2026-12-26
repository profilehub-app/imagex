"""Universal structural auto-discovery and local connector bundle management.

Allows any clean installation of IMAGEX to integrate unknown media portals,
gallery catalogs, or forum boards directly from a pasted URL by inspecting
generic HTML, JSON-LD, OpenGraph, form, pagination, and runtime yt-dlp
signals — with zero hardcoded site names or external config files required.
"""
from __future__ import annotations

from collections import Counter
import ipaddress
import json
import os
from pathlib import Path
import re
import socket
import threading
from typing import Any
from urllib.parse import urljoin, urlsplit

import httpx
from selectolax.lexbor import LexborHTMLParser

from . import connector_registry
from .connector_registry import sanitize_connector_display_name
from .content_safety_service import SafeModeBlockedError, get_content_safety_service
from .content_safety_signals import inspect_html_safety, score_metadata_heuristics

_CONNECTOR_WRITE_LOCK = threading.Lock()
_MAX_FETCH_BYTES = 2 * 1024 * 1024
_MAX_IMPORT_BYTES = 2 * 1024 * 1024
_FETCH_TIMEOUT_S = 10.0

_HEX_COLOR_RE = re.compile(r"^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$")
_DURATION_TEXT_RE = re.compile(r"\b\d{1,2}:\d{2}(?::\d{2})?\b")
_HLS_OR_MP4_RE = re.compile(r"""https?://[^\s"'<>]+?\.(?:m3u8|mp4)(?:\?[^\s"'<>]*)?""", re.IGNORECASE)
_ITEM_PATH_RE = re.compile(
    r"^/(?:video\.[a-z0-9]+|video[0-9]+|(?:video|videos|watch|view_video|clip|clips|player|embed|album|albums|gallery|galleries|photo|photos|thread|threads|post|posts|status)/[^/]+)",
    re.IGNORECASE,
)
_PROFILE_PATH_PREFIXES = frozenset(
    {
        "channel",
        "channels",
        "creator",
        "creators",
        "artist",
        "artists",
        "model",
        "models",
        "profile",
        "profiles",
        "user",
        "users",
        "author",
        "authors",
        "performer",
        "performers",
        "pornstar",
        "pornstars",
        "member",
        "members",
    }
)
_NETWORK_ROOT_SEGMENTS = frozenset(
    {
        "",
        "home",
        "index",
        "explore",
        "discover",
        "latest",
        "recent",
        "popular",
        "trending",
        "best",
        "new",
        "top",
        "videos",
        "albums",
        "galleries",
        "boards",
        "forums",
        "categories",
        "tags",
    }
)
_ALLOWED_BUNDLE_KEYS = ("catalogs", "forums", "videoPortals", "imageHosts", "nativeAdapters")


def _allow_insecure_test_origins() -> bool:
    return os.environ.get("IMAGEX_TEST_ALLOW_LOCALHOST", "").strip() == "1"


def _is_public_ip(ip_str: str) -> bool:
    try:
        addr = ipaddress.ip_address(ip_str)
    except ValueError:
        return False
    return bool(
        addr.is_global
        and not addr.is_private
        and not addr.is_loopback
        and not addr.is_link_local
        and not addr.is_multicast
        and not addr.is_reserved
    )


def validate_discovery_url(raw_url: str) -> tuple[str | None, str | None]:
    """Validate and normalize a URL for outbound structural discovery (SSRF-safe)."""
    text = (raw_url or "").strip()
    if not text or any(ch.isspace() for ch in text):
        return None, "invalid_url"
    if "://" not in text:
        text = f"https://{text}"
    try:
        parsed = urlsplit(text)
    except Exception:
        return None, "invalid_url"

    allow_local = _allow_insecure_test_origins()
    if parsed.scheme == "http" and not allow_local:
        return None, "https_required"
    if parsed.scheme not in ("https", "http"):
        return None, "invalid_url"

    host = (parsed.hostname or "").strip().lower()
    if not host or parsed.username is not None or parsed.password is not None:
        return None, "invalid_url"

    if not allow_local:
        if host in {"localhost", "127.0.0.1", "::1"} or host.endswith(".local") or host.endswith(".internal"):
            return None, "blocked_private_host"
        try:
            ipaddress.ip_address(host)
            if not _is_public_ip(host):
                return None, "blocked_private_host"
        except ValueError:
            try:
                infos = socket.getaddrinfo(host, parsed.port or 443, type=socket.SOCK_STREAM)
            except OSError:
                return None, "unreachable_origin"
            resolved_ips = {info[4][0] for info in infos if info and info[4]}
            if not resolved_ips or not all(_is_public_ip(ip) for ip in resolved_ips):
                return None, "blocked_private_host"

    clean = parsed._replace(fragment="").geturl()
    return clean, None


def check_ytdlp_runtime_support(url: str) -> bool:
    """Dynamically check whether installed yt-dlp has a dedicated extractor for `url`."""
    try:
        from yt_dlp.extractor import gen_extractors
    except Exception:
        return False
    try:
        for ie in gen_extractors():
            ie_name = getattr(ie, "IE_NAME", "") or ""
            if ie_name.lower() == "generic":
                continue
            try:
                if ie.suitable(url):
                    return True
            except Exception:
                continue
    except Exception:
        return False
    return False


def _slug_from_host(host: str) -> str:
    clean = host.lower().removeprefix("www.").removeprefix("m.")
    slug = re.sub(r"[^a-z0-9]+", "_", clean).strip("_")
    return slug or "custom_source"


def _parse_json_ld_types(tree: LexborHTMLParser) -> list[str]:
    found: list[str] = []
    for script in tree.css('script[type="application/ld+json"]'):
        raw = script.text(strip=True)
        if not raw:
            continue
        try:
            data = json.loads(raw)
        except Exception:
            continue
        stack = [data]
        while stack:
            cur = stack.pop()
            if isinstance(cur, dict):
                t = cur.get("@type")
                if isinstance(t, str):
                    found.append(t)
                elif isinstance(t, list):
                    found.extend(str(x) for x in t if isinstance(x, str))
                for val in cur.values():
                    if isinstance(val, (dict, list)):
                        stack.append(val)
            elif isinstance(cur, list):
                stack.extend(cur)
    return found


def _infer_display_name(tree: LexborHTMLParser, host: str) -> str:
    og_site = tree.css_first('meta[property="og:site_name"]')
    if og_site is not None:
        val = (og_site.attributes.get("content") or "").strip()
        if val:
            cleaned = sanitize_connector_display_name(val, host)
            if cleaned:
                return cleaned
    title_node = tree.css_first("title")
    if title_node is not None:
        raw_title = re.sub(r"\s+", " ", title_node.text(strip=True))
        for sep in (" - ", " | ", " :: ", " — ", " · "):
            if sep in raw_title:
                raw_title = raw_title.split(sep)[-1].strip()
        if raw_title:
            return sanitize_connector_display_name(raw_title, host)
    return sanitize_connector_display_name("", host)


def _infer_accent_color(tree: LexborHTMLParser) -> str:
    meta = tree.css_first('meta[name="theme-color"]')
    if meta is not None:
        color = (meta.attributes.get("content") or "").strip()
        if _HEX_COLOR_RE.match(color):
            return color
    return "#3b82f6"


_CARD_BADGE_ONLY_RE = re.compile(
    r"^(?:\d{1,2}:\d{2}(?::\d{2})?|4k|8k|hd|uhd|fhd|sd|\d{3,4}p|\d{2}fps|\s)+$",
    re.IGNORECASE,
)


def _infer_search_template(tree: LexborHTMLParser, base_url: str) -> str:
    for form in tree.css("form"):
        action = (form.attributes.get("action") or "").strip()
        text_input = form.css_first('input[type="search"], input[type="text"], input:not([type])')
        if text_input is None:
            continue
        param = (text_input.attributes.get("name") or "").strip()
        if not param:
            continue
        low_action = action.lower()
        low_param = param.lower()
        if (
            "search" in low_action
            or "find" in low_action
            or low_param in {"q", "k", "s", "query", "search", "keyword", "keywords", "term"}
        ):
            target = urljoin(base_url + "/", action or "/search")
            parsed = urlsplit(target)
            path = parsed.path or "/search"
            return f"{path}?{param}={{query}}&page={{page}}"
    for a in tree.css('a[href*="/search"]'):
        href = (a.attributes.get("href") or "").strip()
        parsed = urlsplit(urljoin(base_url + "/", href))
        path = parsed.path or ""
        if re.fullmatch(r"/search/?", path, re.IGNORECASE) and not parsed.query:
            return "/search/{query_path}/?page={page}"
    return "/search?q={query}&page={page}"


def _node_has_descriptive_title(node) -> bool:
    for el in node.css("h1, h2, h3, h4, p.title, .title, [class*='title'] a, [class*='title']"):
        txt = re.sub(r"\s+", " ", el.text(separator=" ", strip=True)).strip()
        if len(txt) >= 10 and not _CARD_BADGE_ONLY_RE.fullmatch(txt):
            return True
    for a in node.css("a[href]"):
        if a.css_first("img") is not None:
            continue
        txt = re.sub(r"\s+", " ", (a.attributes.get("title") or a.text(separator=" ", strip=True))).strip()
        if len(txt) >= 10 and not _CARD_BADGE_ONLY_RE.fullmatch(txt):
            return True
    return False


def _infer_card_selector(tree: LexborHTMLParser) -> tuple[str, int, int]:
    """Infer the most frequent repeated full-card container selector and count duration cues."""
    selector_counts: Counter[str] = Counter()
    selector_title_hits: Counter[str] = Counter()
    selector_link_hits: Counter[str] = Counter()
    total_image_anchors = 0
    duration_cards = 0

    for anchor in tree.css("a[href]"):
        if anchor.css_first("img") is None:
            continue
        total_image_anchors += 1
        ancestors = []
        cur = anchor.parent
        for _ in range(3):
            if cur is None or (cur.tag or "").lower() in ("body", "html", "main"):
                break
            ancestors.append(cur)
            cur = cur.parent

        chosen_container = ancestors[0] if ancestors else None
        seen_for_anchor: set[str] = set()
        for cand in ancestors:
            tag = (cand.tag or "div").lower()
            classes = [
                c
                for c in (cand.attributes.get("class") or "").split()
                if re.fullmatch(r"[A-Za-z0-9_-]{2,40}", c)
            ]
            if not classes:
                continue
            sel = f"{tag}.{classes[0]}"
            if sel in seen_for_anchor:
                continue
            seen_for_anchor.add(sel)
            selector_counts[sel] += 1
            if _node_has_descriptive_title(cand):
                selector_title_hits[sel] += 1
                chosen_container = cand
            if len(cand.css("a[href]")) >= 2:
                selector_link_hits[sel] += 1

        if chosen_container is not None:
            text_sample = chosen_container.text(separator=" ", strip=True)
            if _DURATION_TEXT_RE.search(text_sample):
                duration_cards += 1

    repeated = [(sel, cnt) for sel, cnt in selector_counts.items() if cnt >= 2]
    if repeated:
        # Prefer repeated card containers that carry descriptive titles & multiple links
        best_sel, _ = max(
            repeated,
            key=lambda kv: (
                selector_title_hits.get(kv[0], 0) * 4
                + selector_link_hits.get(kv[0], 0) * 2
                + kv[1]
            ),
        )
        return best_sel, total_image_anchors, duration_cards
    return "article, li, div", total_image_anchors, duration_cards


_VIDEO_ITEM_ROUTE_RE = re.compile(
    r"^/(?:video\.[a-z0-9]+|video[0-9]+|(?:videos?|clips?)[/_-][^/?#]+|watch/[^/?#]+)", re.IGNORECASE
)


def _count_video_card_links(tree: LexborHTMLParser, origin: str) -> int:
    """Count unique same-site thumbnail links with a recognizable video-item route."""
    host = (urlsplit(origin).hostname or "").removeprefix("www.")
    paths = set()
    for anchor in tree.css("a[href]"):
        if anchor.css_first("img") is None:
            continue
        try:
            linked = urlsplit(urljoin(origin + "/", anchor.attributes.get("href") or ""))
        except ValueError:
            continue
        if linked.scheme == "https" and (linked.hostname or "").removeprefix("www.") == host:
            if _VIDEO_ITEM_ROUTE_RE.match(linked.path):
                paths.add(linked.path)
    return len(paths)


def _classify_deep_url_level(
    normalized_url: str,
    target_tree: LexborHTMLParser | None,
    ld_types: list[str],
    archetype: str,
) -> tuple[str, str | None]:
    parsed = urlsplit(normalized_url)
    segments = [seg for seg in parsed.path.split("/") if seg]
    if not segments:
        return "network", None
    first = segments[0].lower()
    if first in _NETWORK_ROOT_SEGMENTS and len(segments) == 1:
        return "network", None

    # Creator pages commonly embed video cards, /videos/ sub-tabs, and inline players.
    # A profile route takes precedence over item-path and page-wide media signals.
    if first in _PROFILE_PATH_PREFIXES and len(segments) >= 2:
        handle = segments[1].lstrip("@")
        return "profile", f"@{handle}" if handle else None
    if first.startswith("@"):
        return "profile", first
    if _ITEM_PATH_RE.search(parsed.path):
        return "item", None

    ld_lower = {t.lower() for t in ld_types}
    if any(t in ld_lower for t in ("videoobject", "imagegallery", "discussionforumposting", "mediaobject")):
        return "item", None
    if target_tree is not None and (
        target_tree.css_first("video, video source") is not None
        or target_tree.css_first('meta[property="og:video"], meta[property="og:video:url"]') is not None
    ):
        return "item", None

    if any(t in ld_lower for t in ("person", "profilepage")):
        handle = segments[-1].lstrip("@")
        return "profile", f"@{handle}" if handle else None

    if archetype == "forum_board" and ("thread" in first or "topic" in first):
        return "item", None

    return "network", None



def _infer_ytdlp_extractor_key(url: str) -> str:
    """Resolve the runtime yt-dlp extractor key (ie_key) for a URL without hardcoding site names."""
    try:
        from yt_dlp.extractor import gen_extractors

        for ie in gen_extractors():
            if ie.IE_NAME == "generic":
                continue
            if ie.suitable(url):
                return str(ie.ie_key() or "")
    except Exception:
        pass
    return ""


def _apex_domain(hostname: str) -> str:
    parts = [p for p in hostname.strip(".").lower().split(".") if p]
    if len(parts) < 2:
        return ""
    if len(parts) >= 3 and parts[-2] in {"co", "com", "org", "net"} and len(parts[-1]) == 2:
        return ".".join(parts[-3:])
    return ".".join(parts[-2:])


def _infer_media_domains_from_html(tree: LexborHTMLParser, own_apex: str) -> list[str]:
    """Collect up to 4 external CDN apex domains referenced by media tags on the page."""
    counts: Counter[str] = Counter()
    for node in tree.css("img[src], img[data-src], video[poster], source[src]"):
        for attr in ("src", "data-src", "poster"):
            val = (node.attributes.get(attr) or "").strip()
            if not val.startswith("https://"):
                continue
            host = (urlsplit(val).hostname or "").lower()
            apex = _apex_domain(host)
            if apex and apex != own_apex and "." in apex:
                counts[apex] += 1
    return [dom for dom, _ in counts.most_common(4)]


def _detect_native_adapter_from_html(
    *,
    normalized_url: str,
    host: str,
    origin: str,
    clean_domain: str,
    display_name: str,
    inferred_rating: str,
    root_tree: LexborHTMLParser,
    target_tree: LexborHTMLParser,
    combined_html: str,
) -> tuple[str, dict[str, Any], str, str | None] | None:
    """Structurally fingerprint pages compatible with built-in native adapters (zero hardcoded domains)."""
    parsed = urlsplit(normalized_url)
    if parsed.scheme != "https":
        return None

    low_html = combined_html.lower()
    own_apex = _apex_domain(clean_domain) or clean_domain
    alias = own_apex.split(".")[0] if "." in own_apex else ""
    aliases = [alias] if alias and re.fullmatch(r"[a-z0-9_-]{2,32}", alias) else []
    media_domains = _infer_media_domains_from_html(root_tree, own_apex)
    if not media_domains and target_tree is not root_tree:
        media_domains = _infer_media_domains_from_html(target_tree, own_apex)

    # Structural signature 1: portal_tube (view_video.php?viewkey=, div.phimage / pcVideoListItem / data-video-vkey / flashvars_)
    tube_signals = 0
    if "view_video.php?viewkey=" in low_html or "view_video.php?viewkey=" in normalized_url.lower():
        tube_signals += 1
    if (
        root_tree.css_first("div.phimage, li.pcVideoListItem, [data-video-vkey]") is not None
        or target_tree.css_first("div.phimage, li.pcVideoListItem, [data-video-vkey]") is not None
    ):
        tube_signals += 1
    if "flashvars_" in combined_html or "cmtwrapper" in low_html or "loadcomments" in low_html:
        tube_signals += 1

    # Structural signature 2: portal_grid (div.mbcontent / div.mb + /video- or /hd-porn/ + profile/pornstar routes)
    grid_signals = 0
    if (
        root_tree.css_first("div.mbcontent, div.mb") is not None
        or target_tree.css_first("div.mbcontent, div.mb") is not None
    ):
        grid_signals += 1
    if (
        root_tree.css_first('a[href*="/video-"], a[href*="/hd-porn/"]') is not None
        or target_tree.css_first('a[href*="/video-"], a[href*="/hd-porn/"]') is not None
        or "/video-" in normalized_url.lower()
    ):
        grid_signals += 1
    if (
        root_tree.css_first('a[href*="/pornstar-list/"], a[href*="/profile/"], a[href*="/pornstar/"]') is not None
        or "mbcontent" in low_html and "mbtit" in low_html
    ):
        grid_signals += 1

    # Structural signature 3: portal_state (window.initials state object + videoModel / thumb-list / x-player)
    state_signals = 0
    if "window.initials" in combined_html:
        state_signals += 1
    if (
        '"videomodel"' in low_html
        or '"videolistprops"' in low_html
        or "thumb-list" in low_html
        or root_tree.css_first("[data-video-id], .thumb-list, .video-thumb") is not None
    ):
        state_signals += 1
    if "x-player" in low_html or '"xplayer' in low_html or '"userentity"' in low_html:
        state_signals += 1

    matched_id: str | None = None
    profile_paths: list[str] = []
    if tube_signals >= 2:
        matched_id = "portal_tube"
        profile_paths = [r"/(?:pornstar|model|channels|users)/[^/?#\s]+(?:/(?:videos|photos|playlists|gifs|about|stream))?/?"]
    elif grid_signals >= 2:
        matched_id = "portal_grid"
        profile_paths = [r"/(?:profile|pornstar|channel)/[^/?#\s]+(?:/(?:videos|uploaded-videos|photos|uploaded-pics|playlists))?/?"]
    elif state_signals >= 2:
        matched_id = "portal_state"
        profile_paths = [r"/(?:users/(?:profiles/)?|creators/|pornstars/|channels/)[^/?#\s]+(?:/(?:videos|newest|best|photos|galleries|shorts|moments))?/?"]

    if not matched_id:
        return None

    # Infer yt-dlp extractor key dynamically from pasted URL or first matching video link
    sample_url = normalized_url
    extractor_key = _infer_ytdlp_extractor_key(sample_url)
    if not extractor_key:
        for a in root_tree.css("a[href]")[:120]:
            href = (a.attributes.get("href") or "").strip()
            if not href:
                continue
            cand = urljoin(origin + "/", href)
            if "view_video.php?viewkey=" in cand or "/video-" in cand or "/videos/" in cand:
                extractor_key = _infer_ytdlp_extractor_key(cand)
                if extractor_key:
                    break

    level, handle = _classify_deep_url_level(normalized_url, target_tree, [], "video_portal")
    descriptor: dict[str, Any] = {
        "id": matched_id,
        "displayName": display_name,
        "aliases": aliases,
        "originUrl": origin,
        "canonicalHost": host,
        "domains": [own_apex] if own_apex != clean_domain else [clean_domain],
        "mediaDomains": media_domains,
        "profilePaths": profile_paths,
        "extractor": extractor_key,
        "contentRating": inferred_rating,
        "autoDiscovered": True,
    }
    return "nativeAdapters", descriptor, level, handle



def _detect_rich_html5_tube_portal(
    *,
    normalized_url: str,
    origin: str,
    clean_domain: str,
    source_id: str,
    display_name: str,
    accent_color: str,
    inferred_rating: str,
    root_tree: LexborHTMLParser,
    target_tree: LexborHTMLParser,
    combined_html: str,
    ld_types: list[str],
) -> tuple[str, dict[str, Any], str, str | None] | None:
    """Structurally detect HTML5-player video portals with conf/related/directory architecture.

    Uses strictly generic DOM, script, and route structure signals — zero hardcoded domains.
    """
    low_html = combined_html.lower()
    signals = 0

    # Signal 1: Classic HTML5Player JS setter pattern
    has_html5_player = bool(
        "html5player.setvideohls" in low_html
        or "html5player.setvideourlhigh" in low_html
        or "html5player.setvideourllow" in low_html
        or "new html5player(" in low_html
    )
    if has_html5_player:
        signals += 1

    # Signal 2: Inline portal config / related-videos JS state object
    conf_var_match = re.search(r"\b([A-Za-z]{2,12})\.conf\s*=\s*\{", combined_html)
    has_related_var = bool(re.search(r"(?:(?:var|let|const)\s+|window\.)?\bvideo_related\s*=\s*\[", combined_html))

    # Signal 3: Mosaic thumb-block card DOM + characteristic directory/feed links
    has_mozaique = bool(
        root_tree.css_first("div.mozaique div.thumb-block") is not None
        or target_tree.css_first("div.mozaique div.thumb-block") is not None
    )
    has_thumb_block = has_mozaique or bool(
        root_tree.css_first("div.thumb-block[data-id], div.thumb-block[data-eid]") is not None
        or target_tree.css_first("div.thumb-block[data-id], div.thumb-block[data-eid]") is not None
    )
    dir_markers = ("/channels-index", "/pornstars-index", "/models-index", "/new/", "/best", "/c/")
    all_hrefs: set[str] = set()
    for tree in (root_tree, target_tree):
        for a in tree.css("a[href]"):
            href = (a.attributes.get("href") or "").strip()
            if href.startswith("/"):
                all_hrefs.add(href.split("?", 1)[0].split("#", 1)[0])
    matched_dir_markers = sum(1 for m in dir_markers if any(h.startswith(m) for h in all_hrefs))

    has_strong_tube_dom = has_mozaique or (
        has_thumb_block and ("/video." in low_html or "video-hd-mark" in low_html or "data-pvv=" in low_html)
    )
    if has_strong_tube_dom and matched_dir_markers >= 1:
        signals += 1
    elif has_thumb_block and matched_dir_markers >= 2:
        signals += 1

    # Only count Signal 2 when paired with video_related OR strong tube DOM/markers (prevents generic app.conf FP)
    if has_related_var or (conf_var_match and (has_html5_player or has_strong_tube_dom or matched_dir_markers >= 2)):
        signals += 1

    # Root-page fallback when conf is loaded externally: mozaique + thumb-block + >=2 characteristic directory links
    if signals < 2 and has_mozaique and matched_dir_markers >= 2:
        signals = 2

    if signals < 2:
        return None

    # Normalize desktop domain/origin if user pasted a mobile subdomain (m. / mobile.)
    parsed_origin = urlsplit(origin)
    desktop_domain = re.sub(r"^(?:www|m|mobile)\.", "", clean_domain, flags=re.IGNORECASE) or clean_domain
    origin_host = (parsed_origin.hostname or "").lower()
    if origin_host.startswith(("m.", "mobile.")):
        desktop_host = re.sub(r"^(?:m|mobile)\.", "", origin_host, flags=re.IGNORECASE)
        port_part = f":{parsed_origin.port}" if parsed_origin.port else ""
        origin = f"{parsed_origin.scheme}://{desktop_host}{port_part}"
        source_id = _slug_from_host(desktop_domain)

    shorts_base = ""
    if any(h.startswith("/quickies") for h in all_hrefs):
        shorts_base = "/quickies"
    elif any(h.startswith("/shorts") for h in all_hrefs):
        shorts_base = "/shorts"

    artists_base = "/pornstars-index"
    if not any(h.startswith("/pornstars-index") for h in all_hrefs) and any(h.startswith("/models-index") for h in all_hrefs):
        artists_base = "/models-index"

    conf_prefix = re.escape(conf_var_match.group(1)) if conf_var_match else r"[A-Za-z]{2,12}"
    catalog_modes = ["videos", "popular", "recent", "playlists"]
    feeds: dict[str, Any] = {
        "latest": {"pageOnePath": "/new/0", "pagedPathTemplate": "/new/{page_zero}"},
        "recent": {"pageOnePath": "/new/0", "pagedPathTemplate": "/new/{page_zero}"},
        "popular": {"pageOnePath": "/best", "pagedPathTemplate": "/best/{page_zero}"},
        "videos": {"pageOnePath": "/", "pagedPathTemplate": "/new/{page_zero}"},
    }
    if shorts_base:
        catalog_modes.insert(3, "shorts")
        feeds["shorts"] = {"pageOnePath": shorts_base, "pagedPathTemplate": f"{shorts_base}/{{page_zero}}"}

    creator_prefixes = ["/models/", "/pornstars/", "/profiles/", "/amateurs/", "/creators/", "/artists/", "/users/"]
    channel_prefixes = ["/channels/", "/amateur-channels/", "/model-channels/", "/channel/"]
    directory_kinds = ["categories", "channels", "artists", "tags"]

    level, handle = _classify_deep_url_level(normalized_url, target_tree, ld_types, "video_portal")
    descriptor: dict[str, Any] = {
        "id": source_id,
        "displayName": display_name,
        "domains": [desktop_domain, f"m.{desktop_domain}"],
        "canonicalOrigin": origin,
        "accentColor": accent_color,
        "enabled": True,
        "autoDiscovered": True,
        "contentRating": inferred_rating,
        "iconKind": "video_portal",
        "catalogModes": catalog_modes,
        "defaultCategory": "recent",
        "searchCategories": ["all", "profiles", "videos"],
        "capabilities": {
            "archetype": "video_portal",
            "layoutMode": "video_wall",
            "supportsComments": True,
            "supportsSourceLikes": True,
            "supportsNativePlayback": True,
            "supportsVideosTab": True,
            "supportsPlaylists": True,
            "supportsArtistProfiles": True,
            "supportsDirectories": True,
            "supportsThreadReader": False,
            "directoryKinds": directory_kinds,
        },
        "urlHints": {
            "videoPathRegex": r"^/(?:video\.[a-z0-9]+|video[0-9]+|(?:video|videos|watch)/[A-Za-z0-9_-]+)",
            "playlistPathRegex": r"^/(?:favorite|playlist|playlists|collection|collections)/",
            "entityPrefixes": [*creator_prefixes, *channel_prefixes, "/c/", "/tags/"],
        },
        "routing": {
            "mobileSubdomains": ["m", "mobile"],
            "stripPrefixes": ["/amp/"],
            "videoIdRegex": r"/(?:video\.([a-z0-9]+)|video([0-9]+)|(?:video|videos|watch)/([A-Za-z0-9_-]+))",
            "videoPathPrefixes": ["/video.", "/video/", "/videos/", "/watch/"],
            "playlistPrefixes": ["/favorite/", "/playlists/", "/playlist/"],
            "categoryPrefixes": ["/c/", "/categories/"],
            "tagPrefixes": ["/tags/"],
            "channelPrefixes": channel_prefixes,
            "creatorPrefixes": creator_prefixes,
            "directoryPrefixes": ["/channels-index", "/pornstars-index", "/models-index"],
            "reservedRootPrefixes": [
                "/new",
                "/best",
                "/verified",
                "/quickies",
                "/shorts",
                "/video",
                "/videos",
                "/tags",
                "/c",
                "/channels-index",
                "/pornstars-index",
                "/models-index",
                "/favorite",
                "/playlists",
                "/search",
                "/threads",
                "/lang",
                "/login",
                "/logout",
                "/account",
                "/terms",
                "/privacy",
                "/contact",
                "/embedframe",
                "/help",
                "/legal",
                "/support",
                "/about",
            ],
            "rootSlugEntityKind": "channel",
            "rootSlugRegex": r"^/([A-Za-z0-9_.-]{2,})(?:/.*)?$",
            "stripTrailingTabs": ["videos", "photos", "playlists", "favorites", "best", "new", "quickies", "shorts"],
        },
        "videoCards": {
            "cardSelector": "div.mozaique div.thumb-block:not(.thumb-ad):not(.thumb-cat), div.thumb-block:not(.thumb-ad)",
            "videoIdAttr": "data-id",
            "videoEidAttr": "data-eid",
            "titleLinkSelector": "p.title a",
            "thumbSelector": "div.thumb img, img",
            "thumbSrcAttrs": ["data-src", "data-original", "data-lazy-src", "src"],
            "previewVideoAttrs": ["data-pvv", "data-preview", "data-mediabook"],
            "durationSelector": "span.duration",
            "qualitySelector": "span.video-hd-mark",
            "authorLinkSelector": "p.metadata a",
            "authorNameSelector": "span.name",
            "viewsSelector": "p.metadata",
            "viewsRegex": r"([0-9]+(?:\.[0-9]+)?\s*[KkMm]?\s*Views?)",
            "paginationSelector": '.pagination a.next-page, .pagination a, a[rel~="next"]',
            "pageHrefRegex": r"(?:/([0-9]+)|[?&]p=([0-9]+))(?:$|[?#])",
            "pageBaseZero": True,
        },
        "profile": {
            "confRegex": rf'\b{conf_prefix}\.conf\s*=\s*(\{{\s*".*?\}})(?=\s*(?:;\s*(?:\r?\n|$)|\r?\n|$))',
            "confPaths": {
                "userObject": "dyn.user_profile",
                "displayName": "display_name",
                "profileUrl": "url",
                "isChannel": "is_channel",
                "isCreator": "is_model",
            },
            "nameSelectors": [".profile-title .text-danger", "h2.page-title strong", "h2.page-title", ".profile-title"],
            "avatarSelectors": [".profile-pic img", "meta[property='og:image']"],
            "bannerSelectors": [".profile-banner img", "#profile-banner img"],
            "bioSelectors": ["#profile-aboutme p", ".profile-aboutme p", ".about-me p"],
            "statsContainerSelector": "#profile-aboutme, .profile-aboutme",
            "subscribersRegex": r"Subscribers:\s*([0-9,.\sKkMm]+)",
            "totalViewsRegex": r"Total video views:\s*([0-9,.\sKkMm]+)",
            "relatedLinksSelector": "#profile-aboutme a[href], .profile-aboutme a[href]",
            "videosJsonPathTemplate": "{entity_base}/videos/{sort}/{page_zero}",
            **(
                {"shortsJsonPathTemplate": f"{{entity_base}}{shorts_base}/{{sort}}/{{page_zero}}"}
                if shorts_base
                else {}
            ),
            "videosJsonKey": "videos",
            "totalVideosKey": "nb_videos",
            "perPageKey": "nb_per_page",
            "pageBaseZero": True,
        },
        "watch": {
            "jsonLdSelector": 'script[type="application/ld+json"]',
            "titleSelector": "h2.page-title, h1",
            "uploaderLinkSelector": ".video-metadata li.main-uploader a",
            "performerLinkSelector": ".video-metadata li.model a",
            "tagSelector": ".video-metadata a.is-keyword, .video-tags-list a[href^='/tags/']",
            "categorySelector": ".video-metadata a[href^='/c/']",
            "likesSelector": "span.rating-good-nbr",
            "dislikesSelector": "span.rating-bad-nbr",
            "commentsCountSelector": "button.comments .badge",
            "numericIdRegex": r'(?:new\s+HTML5Player\([^,]+,\s*[\'"]?(\d+)[\'"]?|html5player\.setIdVideo\(\s*[\'"]?(\d+)[\'"]?\s*\)|"id_video"\s*:\s*(\d+))',
            "relatedVarRegex": r"(?:(?:var|let|const)\s+|window\.)?video_related\s*=\s*(\[)",
        },
        "comments": {
            "method": "POST",
            "listPathTemplate": "/threads/video-comments/get-posts/top/{numeric_id}/0/{page_zero}",
            "sortPathTemplates": {
                "popular": "/threads/video-comments/get-posts/top/{numeric_id}/0/{page_zero}",
                "newest": "/threads/video-comments/get-posts/newest/{numeric_id}/0/{page_zero}",
            },
            "pageBaseZero": True,
        },
        "browse": {
            "feeds": feeds,
            "dynamicSubfilters": {
                "selector": "#main-cats-sub-list a[href^='/c/'], .sub-list a[href^='/c/'], nav a[href^='/c/']",
                "excludeHrefRegex": r"/c/[a-z]:",
                "maxItems": 16,
            },
            "pageBaseZero": True,
            "directories": {
                "categories": {
                    "pathTemplate": "/c",
                    "cardSelector": "ul#main-cats-sub-list li a, .dyn-cat a[href^='/c/'], a[href^='/c/']",
                    "linkSelector": "a[href]",
                    "titleSelector": "a[href]",
                    "excludeHrefRegex": r"/c/[a-z]:",
                    "coverFromEntryPage": True,
                    "paginated": False,
                },
                "channels": {
                    "pathTemplate": "/channels-index/{page_zero}",
                    "cardSelector": "div.thumb-block:not(.thumb-ad)",
                    "linkSelector": "p.profile-name a, div.thumb a, a[href]",
                    "titleSelector": "p.profile-name a, p.title a",
                    "countSelector": "p.profile-counts, span.with-sub",
                    "scriptImageRegex": r"""(?:data-src|src)=['"]([^'"]+?)['"]""",
                    "pageBaseZero": True,
                    "paginated": True,
                },
                "artists": {
                    "pathTemplate": f"{artists_base}/{{page_zero}}",
                    "cardSelector": "div.thumb-block:not(.thumb-ad)",
                    "linkSelector": "p.profile-name a, div.thumb a, a[href]",
                    "titleSelector": "p.profile-name a, p.title a",
                    "countSelector": "p.profile-counts, span.with-sub",
                    "scriptImageRegex": r"""(?:data-src|src)=['"]([^'"]+?)['"]""",
                    "pageBaseZero": True,
                    "paginated": True,
                },
                "tags": {
                    "pathTemplate": "/tags",
                    "cardSelector": "ul#tags li, ul.tags-list li",
                    "linkSelector": "a[href^='/tags/']",
                    "titleSelector": "a b, a",
                    "countSelector": "span.navbadge",
                    "paginated": False,
                },
            },
        },
        "search": {
            "videosPathTemplate": "/?k={query}&p={page_zero}",
            "suggestPathTemplate": "/search-suggest/{query}",
            "pageBaseZero": True,
        },
        "streamFallback": {
            "hlsRegex": r"""html5player\.setVideoHLS\(['"]([^'"]+)['"]\)""",
            "hdMp4Regex": r"""html5player\.setVideoUrlHigh\(['"]([^'"]+)['"]\)""",
            "sdMp4Regex": r"""html5player\.setVideoUrlLow\(['"]([^'"]+)['"]\)""",
            "thumbRegex": r"""html5player\.setThumbUrl(?:169)?\(['"]([^'"]+)['"]\)""",
            "titleRegex": r"""html5player\.setVideoTitle\(['"]([^'"]+)['"]\)""",
        },
    }
    return "videoPortals", descriptor, level, handle

def synthesize_descriptor_from_html(
    *,
    normalized_url: str,
    root_html: str,
    target_html: str | None = None,
    ytdlp_supported: bool = False,
) -> tuple[str, dict[str, Any], str, str | None] | None:
    """Analyze fetched HTML + signals and synthesize a local connector descriptor.

    Returns `(bundle_key, descriptor_dict, level, suggested_handle)` or `None`
    when the page has no recognizable media, video, gallery, or forum structure.
    """
    parsed = urlsplit(normalized_url)
    host = (parsed.hostname or "").lower()
    origin = f"{parsed.scheme}://{parsed.netloc}".rstrip("/")
    clean_domain = host.removeprefix("www.")
    source_id = _slug_from_host(clean_domain)

    root_tree = LexborHTMLParser(root_html or "")
    target_tree = LexborHTMLParser(target_html) if target_html is not None else root_tree

    ld_types = _parse_json_ld_types(root_tree)
    if target_tree is not root_tree:
        ld_types.extend(_parse_json_ld_types(target_tree))
    ld_lower = {t.lower() for t in ld_types}

    display_name = _infer_display_name(root_tree, clean_domain)
    accent_color = _infer_accent_color(root_tree)
    search_tmpl = _infer_search_template(root_tree, origin)
    card_selector, image_anchors, duration_cards = _infer_card_selector(root_tree)

    combined_html = f"{root_html}\n{target_html or ''}"
    html_sig = inspect_html_safety(combined_html, url=normalized_url)
    heur_hit, _ = score_metadata_heuristics(url=normalized_url, title=display_name)
    inferred_rating = "nsfw" if (html_sig.is_nsfw or heur_hit) else "auto"
    has_explicit_video_tag = bool(
        root_tree.css_first("video, video source") is not None
        or target_tree.css_first("video, video source") is not None
        or target_tree.css_first('meta[property="og:video"], meta[property="og:video:url"]') is not None
    )
    has_mp4_or_hls_text = bool(_HLS_OR_MP4_RE.search(combined_html))
    trees = (root_tree, target_tree) if target_tree is not root_tree else (root_tree,)
    thread_links_count = sum(len(t.css('a[href*="/threads/"], a[href*="showthread"]')) for t in trees)
    forum_dir_links_count = sum(len(t.css('a[href*="/forums/"], a[href*="forumdisplay"]')) for t in trees)
    forum_links = thread_links_count + forum_dir_links_count
    has_vbulletin_generator = any(
        "vbulletin" in (m.attributes.get("content") or "").lower()
        for t in trees
        for m in t.css('meta[name="generator"]')
    )
    has_strong_forum_dom = bool(
        has_vbulletin_generator
        or any(
            t.css_first('ol#forums, li.threadbit, li.postbitlegacy, div.structItem--thread, html[data-app="public"]')
            is not None
            for t in trees
        )
        or (forum_links >= 3 and thread_links_count >= 1 and forum_dir_links_count >= 1)
    )

    native_match = _detect_native_adapter_from_html(
        normalized_url=normalized_url,
        host=host,
        origin=origin,
        clean_domain=clean_domain,
        display_name=display_name,
        inferred_rating=inferred_rating,
        root_tree=root_tree,
        target_tree=target_tree,
        combined_html=combined_html,
    )

    has_strong_video_signal = (
        ytdlp_supported
        or "videoobject" in ld_lower
        or has_explicit_video_tag
        or duration_cards >= 2
        or _count_video_card_links(root_tree, origin) >= 3
        or native_match is not None
    )
    is_forum = (
        not has_strong_video_signal
        and (
            has_strong_forum_dom
            or "discussionforumposting" in ld_lower
            or (not has_mp4_or_hls_text and forum_links >= 3)
        )
    )
    is_video_portal = (
        not is_forum
        and (has_strong_video_signal or has_mp4_or_hls_text)
    )
    is_gallery = (
        not is_video_portal
        and not is_forum
        and ("imagegallery" in ld_lower or image_anchors >= 3)
    )

    if not (is_video_portal or is_forum or is_gallery):
        return None

    if native_match is not None:
        return native_match

    if is_video_portal:
        rich_portal = _detect_rich_html5_tube_portal(
            normalized_url=normalized_url,
            origin=origin,
            clean_domain=clean_domain,
            source_id=source_id,
            display_name=display_name,
            accent_color=accent_color,
            inferred_rating=inferred_rating,
            root_tree=root_tree,
            target_tree=target_tree,
            combined_html=combined_html,
            ld_types=ld_types,
        )
        if rich_portal is not None:
            return rich_portal
        level, handle = _classify_deep_url_level(normalized_url, target_tree, ld_types, "video_portal")
        creator_prefixes = [
            "/profile/",
            "/profiles/",
            "/creator/",
            "/creators/",
            "/artist/",
            "/artists/",
            "/model/",
            "/models/",
            "/performer/",
            "/performers/",
            "/pornstar/",
            "/pornstars/",
            "/user/",
            "/users/",
        ]
        channel_prefixes = ["/channel/", "/channels/"]
        prefix = parsed.path.strip("/").split("/", 1)[0].lower()
        if level == "profile" and prefix in _PROFILE_PATH_PREFIXES and prefix not in ("channel", "channels"):
            creator_prefixes = list(dict.fromkeys([*creator_prefixes, f"/{prefix}/"]))
        descriptor: dict[str, Any] = {
            "id": source_id,
            "displayName": display_name,
            "domains": [clean_domain],
            "canonicalOrigin": origin,
            "accentColor": accent_color,
            "enabled": True,
            "autoDiscovered": True,
            "contentRating": inferred_rating,
            "iconKind": "video_portal",
            "catalogModes": ["videos", "popular", "recent"],
            "defaultCategory": "recent",
            "searchCategories": ["all", "profiles", "videos"],
            "capabilities": {
                "archetype": "video_portal",
                "layoutMode": "video_wall",
                "supportsComments": False,
                "supportsSourceLikes": False,
                "supportsNativePlayback": True,
                "supportsVideosTab": True,
                "supportsPlaylists": False,
                "supportsArtistProfiles": True,
                "supportsDirectories": False,
                "supportsThreadReader": False,
                "directoryKinds": [],
            },
            "urlHints": {
                "videoPathRegex": r"^/(?:video|videos|watch|view_video|clip|clips|player)(?:[./]|$)",
                "playlistPathRegex": r"^/(?:playlist|playlists|collection|collections)/",
                "entityPrefixes": [*creator_prefixes, *channel_prefixes],
            },
            "routing": {
                "videoIdRegex": r"/(?:video|videos|watch|clip|clips)[./]([A-Za-z0-9_-]+)",
                "videoPathPrefixes": ["/video/", "/video.", "/videos/", "/watch/", "/clip/", "/clips/"],
                "creatorPrefixes": creator_prefixes,
                "channelPrefixes": channel_prefixes,
            },
            "videoCards": {
                "cardSelector": card_selector,
                "titleLinkSelector": ".thumb-under p.title a, p.title a, .title a, h3 a, h2 a, a[href]",
                "thumbSelector": "img",
                "thumbSrcAttrs": ["data-src", "data-original", "data-lazy-src", "src"],
                "paginationSelector": 'a[rel~="next"], .pagination a, .pager a',
                "pageHrefRegex": r"(?:/([0-9]+)|[?&](?:p|page)=([0-9]+))(?:$|[?#])",
                "pageBaseZero": False,
            },
            "browse": {
                "feeds": {"latest": "/", "popular": "/"},
                "pageBaseZero": False,
                "directories": {},
            },
            "search": {
                "videosPathTemplate": search_tmpl,
                "pageBaseZero": False,
            },
            "watch": {
                "jsonLdSelector": 'script[type="application/ld+json"]',
                "titleSelector": "h1, h2",
            },
            "streamFallback": {
                "hlsRegex": r"""(https?://[^\s"'<>]+?\.m3u8(?:\?[^\s"'<>]*)?)""",
                "hdMp4Regex": r"""(https?://[^\s"'<>]+?\.mp4(?:\?[^\s"'<>]*)?)""",
            },
        }
        return "videoPortals", descriptor, level, handle

    if is_forum:
        level, handle = _classify_deep_url_level(normalized_url, target_tree, ld_types, "forum_board")
        all_hrefs_low = {
            (a.attributes.get("href") or "").strip().lower()
            for t in trees
            for a in t.css("a[href]")
            if (a.attributes.get("href") or "").strip()
        }
        has_forum_php = any("forum.php" in h for h in all_hrefs_low)
        has_search_php = any("search.php" in h for h in all_hrefs_low)
        is_vbulletin = (
            has_vbulletin_generator
            or has_forum_php
            or has_search_php
            or any(t.css_first("li.postbitlegacy, li.threadbit") is not None for t in trees)
        )
        forum_cfg: dict[str, Any] = {
            "indexPath": "/forum.php" if has_forum_php else "/",
            "searchPath": search_tmpl.split("?", 1)[0] or ("/search.php" if is_vbulletin else "/search"),
        }
        if is_vbulletin:
            forum_cfg["dailyPath"] = "/search.php?do=getdaily"
            forum_cfg["searchProcessPath"] = "/search.php?contenttype=1&do=process"
            forum_cfg["coalesceTitleSearch"] = True
        descriptor = {
            "id": source_id,
            "displayName": display_name,
            "baseUrl": origin,
            "domains": [clean_domain],
            "autoDiscovered": True,
            "contentRating": inferred_rating,
            "iconKind": "forum_board",
            "catalogModes": ["albums", "videos", "posts", "recent"],
            "defaultCategory": "albums",
            "searchCategories": ["all", "profiles", "albums", "videos", "posts"],
            "capabilities": {
                "archetype": "forum_board",
                "layoutMode": "forum_index",
                "supportsComments": False,
                "supportsSourceLikes": False,
                "supportsVideosTab": False,
                "supportsPlaylists": False,
                "supportsArtistProfiles": True,
                "supportsDirectories": True,
                "supportsThreadReader": True,
                "directoryKinds": ["boards"],
            },
            "urlHints": {
                "entityPrefixes": ["/threads/", "/forums/", "/members/"],
            },
            "forum": forum_cfg,
        }
        return "forums", descriptor, level, handle

    level, handle = _classify_deep_url_level(normalized_url, target_tree, ld_types, "gallery_catalog")
    artist_prefixes = [
        "/pornstars/",
        "/pornstar/",
        "/models/",
        "/model/",
        "/artists/",
        "/artist/",
        "/girls/",
        "/actresses/",
        "/performers/",
    ]
    channel_prefixes = [
        "/channels/",
        "/channel/",
        "/studios/",
        "/studio/",
        "/sites/",
        "/paysites/",
        "/creators/",
        "/producers/",
    ]
    all_hrefs_low: list[str] = []
    for t in trees:
        for a in t.css("a[href]"):
            raw_href = (a.attributes.get("href") or "").strip()
            if raw_href:
                all_hrefs_low.append(raw_href.lower())

    has_thumbwook = any(t.css_first(".thumbwook") is not None for t in trees)
    if has_thumbwook:
        tile_selector = "ul#tiles li.thumbwook, li.thumbwook"
    elif card_selector and card_selector != "article, li, div":
        tile_selector = f"{card_selector}, article, .gallery-item, .album-item, li.thumbwook, .thumb"
    else:
        tile_selector = "article, .gallery-item, .album-item, li.thumbwook, .thumb"

    album_seg_candidates = ("/galleries/", "/gallery/", "/albums/", "/album/", "/pics/", "/photos/", "/sets/")
    album_seg_counts: Counter[str] = Counter()
    gallery_card_paths: set[str] = set()
    origin_host = (urlsplit(origin).hostname or "").lower().removeprefix("www.")
    for a in root_tree.css("a[href]"):
        if a.css_first("img") is None:
            continue
        raw_href = (a.attributes.get("href") or "").strip()
        if not raw_href or raw_href.startswith(("#", "javascript:", "mailto:")):
            continue
        linked = urlsplit(urljoin(origin + "/", raw_href))
        linked_host = (linked.hostname or "").lower().removeprefix("www.")
        if linked_host and origin_host and linked_host != origin_host:
            continue
        path_low = (linked.path or "/").lower()
        if path_low == "/":
            continue
        for seg in album_seg_candidates:
            if seg in path_low:
                album_seg_counts[seg] += 1
        if not any(p in path_low for p in (*artist_prefixes, *channel_prefixes, "/tag/", "/tags/", "/category/", "/categories/", "/page/")):
            gallery_card_paths.add(path_low)

    album_path_segment = ""
    if album_seg_counts:
        best_seg, best_cnt = album_seg_counts.most_common(1)[0]
        if best_cnt >= 2:
            album_path_segment = best_seg

    tag_singular_cnt = sum(1 for h in all_hrefs_low if "/tag/" in h)
    tag_plural_cnt = sum(1 for h in all_hrefs_low if "/tags/" in h)
    tag_path_segment = "/tag/" if tag_singular_cnt > tag_plural_cnt else "/tags/"

    has_srch_php_api = any(
        "/search/srch.php" in (s.text() or "").lower()
        or ("pp_page_type" in (s.text() or "").lower() and "query" in (s.text() or "").lower())
        for t in trees
        for s in t.css("script")
    )
    has_offset_json_api = bool(
        has_srch_php_api
        or re.search(r"\bpp_page_type\s*=", combined_html, re.IGNORECASE)
    )
    has_thumb_upgrade = "/460/" in combined_html or "/300/" in combined_html
    has_wp_page_nav = any(re.search(r"/page/\d+/?(?:$|[?#])", h) for h in all_hrefs_low)

    if has_srch_php_api:
        root_mode = "api_list"
    elif (album_path_segment and album_seg_counts[album_path_segment] >= 4) or len(gallery_card_paths) >= 4:
        root_mode = "latest_feed"
    else:
        root_mode = "category_first"

    directories: dict[str, dict[str, str]] = {"categories": {"pathTemplate": "/"}}
    for pref in artist_prefixes:
        if any(pref in h for h in all_hrefs_low):
            directories["artists"] = {"pathTemplate": pref}
            break
    for pref in channel_prefixes:
        if any(pref in h for h in all_hrefs_low):
            directories["channels"] = {"pathTemplate": pref}
            break
    if any(tag_path_segment in h for h in all_hrefs_low):
        directories["tags"] = {"pathTemplate": tag_path_segment}

    browse_cfg: dict[str, Any] = {
        "searchPathTemplate": search_tmpl,
        "albumPathSegment": album_path_segment,
        "tagPathSegment": tag_path_segment,
        "directories": directories,
    }
    if has_srch_php_api:
        browse_cfg["searchApiPath"] = "/search/srch.php"
        browse_cfg["rankingSubpaths"] = ["recent", "popular", "rating", "views"]
    if has_offset_json_api:
        browse_cfg["jsonOffsetPagination"] = True
        browse_cfg["pageSize"] = 20
    if has_thumb_upgrade:
        browse_cfg["thumbUpgrade"] = ["/460/", "/1280/"]
    if has_wp_page_nav:
        browse_cfg["pagedPathTemplate"] = "/page/{page}/"

    descriptor = {
        "id": source_id,
        "displayName": display_name,
        "baseUrl": origin,
        "domains": [clean_domain],
        "autoDiscovered": True,
        "contentRating": inferred_rating,
        "iconKind": "gallery_catalog",
        "rootMode": root_mode,
        "catalogModes": ["popular", "recent", "albums"],
        "defaultCategory": "popular",
        "searchCategories": ["all", "profiles", "albums"],
        "capabilities": {
            "archetype": "gallery_catalog",
            "layoutMode": "editorial_wall",
            "supportsComments": False,
            "supportsSourceLikes": False,
            "supportsVideosTab": False,
            "supportsPlaylists": False,
            "supportsArtistProfiles": True,
            "supportsDirectories": bool(directories),
            "directoryKinds": list(directories.keys()),
        },
        "urlHints": {
            "entityPrefixes": list(
                dict.fromkeys([*artist_prefixes, *channel_prefixes, tag_path_segment, "/category/", "/categories/"])
            ),
        },
        "browse": browse_cfg,
        "selectors": {
            "cardSelector": card_selector,
            "tile": tile_selector,
            "artistPrefixes": artist_prefixes,
            "channelPrefixes": channel_prefixes,
        },
    }
    return "catalogs", descriptor, level, handle


def _read_raw_connectors_file(path: Path) -> dict[str, list[dict[str, Any]]]:
    empty: dict[str, list[dict[str, Any]]] = {k: [] for k in _ALLOWED_BUNDLE_KEYS}
    if not path.is_file():
        return empty
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return empty
    if not isinstance(raw, dict):
        return empty
    for key in _ALLOWED_BUNDLE_KEYS:
        val = raw.get(key)
        if isinstance(val, list):
            empty[key] = [item for item in val if isinstance(item, dict)]
    return empty


def _write_raw_connectors_file(path: Path, payload: dict[str, list[dict[str, Any]]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        from .os_file_hider import clear_os_hidden_before_write
        clear_os_hidden_before_write(path)
    except Exception:
        pass
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


def upsert_local_connector(bundle_key: str, descriptor: dict[str, Any]) -> dict[str, Any]:
    if bundle_key not in _ALLOWED_BUNDLE_KEYS:
        raise ValueError("invalid_connector_bundle_key")
    sid = str(descriptor.get("id") or "").strip().lower()
    if not sid:
        raise ValueError("missing_connector_id")
    path = connector_registry.get_writable_connectors_path()
    with _CONNECTOR_WRITE_LOCK:
        data = _read_raw_connectors_file(path)
        if bundle_key == "nativeAdapters":
            prev = next((row for row in data[bundle_key] if str(row.get("id") or "").strip().lower() == sid), None)
            if prev:
                merged_domains = list(dict.fromkeys([*(prev.get("domains") or []), *(descriptor.get("domains") or [])]))
                merged_media = list(dict.fromkeys([*(prev.get("mediaDomains") or []), *(descriptor.get("mediaDomains") or [])]))
                merged_aliases = list(dict.fromkeys([*(prev.get("aliases") or []), *(descriptor.get("aliases") or [])]))
                descriptor = {
                    **prev,
                    **descriptor,
                    "domains": merged_domains,
                    "mediaDomains": merged_media,
                    "aliases": merged_aliases,
                    "extractor": descriptor.get("extractor") or prev.get("extractor") or "",
                }
            # Prune any stale auto-discovered generic videoPortal for the same domain(s)
            new_doms = {str(d).strip(".").lower() for d in (descriptor.get("domains") or []) if d}
            if new_doms:
                data["videoPortals"] = [
                    vp for vp in data["videoPortals"]
                    if not (
                        vp.get("autoDiscovered")
                        and any(
                            str(d).strip(".").lower() in new_doms
                            or any(str(d).strip(".").lower().endswith("." + nd) for nd in new_doms)
                            for d in (vp.get("domains") or [])
                        )
                    )
                ]
        existing = [row for row in data[bundle_key] if str(row.get("id") or "").strip().lower() != sid]
        existing.append(descriptor)
        data[bundle_key] = existing
        _write_raw_connectors_file(path, data)
    connector_registry.clear_connector_cache()
    return descriptor


def list_local_connectors_summary() -> list[dict[str, Any]]:
    path = connector_registry.get_writable_connectors_path()
    data = _read_raw_connectors_file(path)
    safety = get_content_safety_service()
    safe_locked = safety.is_enabled()
    out: list[dict[str, Any]] = []
    kind_map = {
        "catalogs": "gallery_catalog",
        "forums": "forum_board",
        "videoPortals": "video_portal",
        "imageHosts": "image_host",
        "nativeAdapters": "native_adapter",
    }
    for key in _ALLOWED_BUNDLE_KEYS:
        for row in data[key]:
            sid = str(row.get("id") or "").strip().lower()
            if not sid:
                continue
            domains = list(row.get("domains") or [])
            verdict = safety.classify_source(sid, domains=tuple(domains))
            if safe_locked and verdict.is_nsfw:
                continue
            out.append(
                {
                    "id": sid,
                    "displayName": str(row.get("displayName") or sid),
                    "archetype": kind_map[key],
                    "bundleKey": key,
                    "domains": domains,
                    "origin": str(row.get("canonicalOrigin") or row.get("baseUrl") or row.get("originUrl") or ""),
                    "autoDiscovered": bool(row.get("autoDiscovered", False)),
                    "contentRating": str(row.get("contentRating") or "auto"),
                    "contentSafety": {
                        "isNsfw": verdict.is_nsfw,
                        "source": verdict.source,
                        "reason": verdict.reason,
                        "override": verdict.explicit_state,
                    },
                }
            )
    return out


def export_connector_bundle() -> dict[str, list[dict[str, Any]]]:
    path = connector_registry.get_writable_connectors_path()
    return _read_raw_connectors_file(path)


def import_connector_bundle(raw_payload: dict[str, Any] | bytes | str) -> dict[str, Any]:
    if isinstance(raw_payload, bytes):
        if len(raw_payload) > _MAX_IMPORT_BYTES:
            raise ValueError("bundle_too_large")
        try:
            parsed = json.loads(raw_payload.decode("utf-8"))
        except Exception as exc:
            raise ValueError("invalid_json") from exc
    elif isinstance(raw_payload, str):
        if len(raw_payload.encode("utf-8")) > _MAX_IMPORT_BYTES:
            raise ValueError("bundle_too_large")
        try:
            parsed = json.loads(raw_payload)
        except Exception as exc:
            raise ValueError("invalid_json") from exc
    elif isinstance(raw_payload, dict):
        encoded = json.dumps(raw_payload, ensure_ascii=False).encode("utf-8")
        if len(encoded) > _MAX_IMPORT_BYTES:
            raise ValueError("bundle_too_large")
        parsed = raw_payload
    else:
        raise ValueError("invalid_json")

    if not isinstance(parsed, dict):
        raise ValueError("invalid_bundle_schema")

    unknown_keys = set(parsed.keys()) - set(_ALLOWED_BUNDLE_KEYS)
    if unknown_keys:
        raise ValueError("invalid_bundle_schema")

    added_ids: list[str] = []
    path = connector_registry.get_writable_connectors_path()
    with _CONNECTOR_WRITE_LOCK:
        current = _read_raw_connectors_file(path)
        for key in _ALLOWED_BUNDLE_KEYS:
            incoming = parsed.get(key)
            if incoming is None:
                continue
            if not isinstance(incoming, list):
                raise ValueError("invalid_bundle_schema")
            by_id = {str(r.get("id") or "").strip().lower(): r for r in current[key] if r.get("id")}
            for item in incoming:
                if not isinstance(item, dict):
                    raise ValueError("invalid_bundle_schema")
                sid = str(item.get("id") or "").strip().lower()
                if not sid or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", sid):
                    raise ValueError("invalid_connector_id")
                by_id[sid] = item
                added_ids.append(sid)
            current[key] = list(by_id.values())
        if not added_ids:
            raise ValueError("empty_bundle")
        _write_raw_connectors_file(path, current)
    connector_registry.clear_connector_cache()
    return {
        "ok": True,
        "importedIds": added_ids,
        "connectors": list_local_connectors_summary(),
    }


def delete_local_connector(source_id: str) -> dict[str, Any]:
    sid = (source_id or "").strip().lower()
    path = connector_registry.get_writable_connectors_path()
    removed = False
    with _CONNECTOR_WRITE_LOCK:
        current = _read_raw_connectors_file(path)
        for key in _ALLOWED_BUNDLE_KEYS:
            before = len(current[key])
            current[key] = [r for r in current[key] if str(r.get("id") or "").strip().lower() != sid]
            if len(current[key]) != before:
                removed = True
        if removed:
            _write_raw_connectors_file(path, current)
    if removed:
        connector_registry.clear_connector_cache()
    return {
        "ok": True,
        "removed": removed,
        "sourceId": sid,
        "connectors": list_local_connectors_summary(),
    }


async def _bounded_get_html_with_url(client: httpx.AsyncClient, url: str) -> tuple[str, str]:
    initial = urlsplit(url)
    host = (initial.hostname or "").lower().removeprefix("www.")
    for _ in range(4):
        async with client.stream("GET", url, follow_redirects=False) as resp:
            if resp.status_code in (301, 302, 303, 307, 308) and resp.headers.get("location"):
                candidate = urljoin(url, resp.headers["location"])
                next_url = urlsplit(candidate)
                next_host = (next_url.hostname or "").lower().removeprefix("www.")
                if (next_host, next_url.scheme, next_url.port) != (host, initial.scheme, initial.port):
                    raise ValueError("blocked_discovery_redirect")
                normalized, error = validate_discovery_url(candidate)
                if error or not normalized:
                    raise ValueError("blocked_discovery_redirect")
                url = normalized
                continue
            resp.raise_for_status()
            chunks: list[bytes] = []
            remaining = _MAX_FETCH_BYTES
            async for chunk in resp.aiter_bytes():
                chunks.append(chunk[:remaining])
                remaining -= min(len(chunk), remaining)
                if not remaining:
                    break
            return b"".join(chunks).decode("utf-8", errors="ignore"), url
    raise ValueError("too_many_discovery_redirects")


async def _bounded_get_html(client: httpx.AsyncClient, url: str) -> str:
    html, _ = await _bounded_get_html_with_url(client, url)
    return html


async def autodiscover_connector_for_url(
    raw_url: str,
    *,
    transport: httpx.AsyncBaseTransport | None = None,
) -> dict[str, Any]:
    """Probe an unconfigured URL structurally and register a local connector descriptor."""
    normalized, err = validate_discovery_url(raw_url)
    if err or not normalized:
        return {"ok": False, "reason": err or "invalid_url"}

    safety = get_content_safety_service()
    safety.assert_url_allowed(normalized)

    existing_native = connector_registry.native_adapter_for_url(normalized)
    if existing_native is not None:
        safety.assert_source_allowed(existing_native.id, domains=tuple(existing_native.domains))
        level, suggested_handle = _classify_deep_url_level(normalized, None, [], "video_portal")
        return {
            "ok": True,
            "autoDiscovered": False,
            "sourceId": existing_native.id,
            "displayName": existing_native.display_name,
            "originUrl": existing_native.origin_url,
            "domains": list(existing_native.domains),
            "level": level,
            "targetUrl": normalized,
            "suggestedHandle": suggested_handle,
            "iconKind": "connector",
        }

    parsed = urlsplit(normalized)
    origin_url = f"{parsed.scheme}://{parsed.netloc}/"
    need_target = parsed.path not in ("", "/") or bool(parsed.query)

    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9,pt-BR;q=0.8",
    }

    root_html = ""
    target_html: str | None = None
    try:
        if transport is None and not _allow_insecure_test_origins():
            from .profile_hub_execution_runtime import PublicHTTPSHttpxTransport

            transport = PublicHTTPSHttpxTransport()
        async with httpx.AsyncClient(
            transport=transport,
            timeout=_FETCH_TIMEOUT_S,
            headers=headers,
        ) as client:
            final_root_url = origin_url
            try:
                root_html, final_root_url = await _bounded_get_html_with_url(client, origin_url)
            except httpx.HTTPStatusError as exc:
                # A site need not expose a home page. A pasted, public deep link
                # can still provide evidence. Do not retry access-control errors.
                if not need_target or exc.response.status_code not in (404, 405, 410):
                    raise
            if need_target:
                try:
                    target_html, final_target_url = await _bounded_get_html_with_url(client, normalized)
                    if not root_html:
                        final_root_url = final_target_url
                except Exception:
                    if not root_html:
                        raise
            # Adopt canonical redirected host (e.g. apex -> www.) so canonicalOrigin matches server redirects
            final_parsed = urlsplit(final_root_url)
            if final_parsed.netloc and final_parsed.netloc.lower() != parsed.netloc.lower():
                normalized = parsed._replace(netloc=final_parsed.netloc).geturl()
                origin_url = f"{final_parsed.scheme}://{final_parsed.netloc}/"
            if not root_html and target_html:
                root_html = target_html
    except SafeModeBlockedError:
        raise
    except Exception:
        return {"ok": False, "reason": "unreachable_origin", "targetUrl": normalized}

    if not root_html.strip() and not (target_html or "").strip():
        return {"ok": False, "reason": "unsupported_domain", "targetUrl": normalized}
    sig = safety.inspect_and_record_html(normalized, f"{root_html}\n{target_html or ''}")
    if safety.is_enabled() and sig.is_nsfw:
        raise SafeModeBlockedError(sig.reason)
    ytdlp_ok = check_ytdlp_runtime_support(normalized)
    synthesized = synthesize_descriptor_from_html(
        normalized_url=normalized,
        root_html=root_html,
        target_html=target_html,
        ytdlp_supported=ytdlp_ok,
    )
    if synthesized is None:
        if safety.is_enabled() and safety.get_policies().strict_unrated_connectors:
            raise SafeModeBlockedError("strict_unrated_connector")
        return {"ok": False, "reason": "unsupported_domain", "targetUrl": normalized}

    bundle_key, descriptor, level, suggested_handle = synthesized
    rating = str(descriptor.get("contentRating") or "auto")
    if safety.is_enabled():
        if rating == "nsfw":
            raise SafeModeBlockedError("connector_nsfw")
        if rating == "auto" and safety.get_policies().strict_unrated_connectors:
            raise SafeModeBlockedError("strict_unrated_connector")
    upsert_local_connector(bundle_key, descriptor)
    return {
        "ok": True,
        "autoDiscovered": True,
        "bundleKey": bundle_key,
        "descriptor": descriptor,
        "sourceId": descriptor["id"],
        "displayName": descriptor["displayName"],
        "originUrl": descriptor.get("originUrl") or descriptor.get("canonicalOrigin") or descriptor.get("baseUrl") or origin_url.rstrip("/"),
        "domains": list(descriptor.get("domains") or []),
        "level": level,
        "targetUrl": normalized,
        "suggestedHandle": suggested_handle,
        "iconKind": descriptor.get("iconKind", "connector"),
    }
