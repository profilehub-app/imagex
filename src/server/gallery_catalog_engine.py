"""Generic visual gallery catalog engine driven by declarative CatalogDescriptor rules.

Handles:
- Descriptive title extraction (never treating pixel dimension keys like ``h`` as titles)
- Both JSON-feed and category-first HTML catalog roots
- Scoped artist/channel/tag metadata extraction and TTL-cached batch enrichment
- Standardized directory browsing (categories, artists, channels, tags)
- Paginated in-app visual entity profile resolution with related entities
"""
from __future__ import annotations

import asyncio
from collections import OrderedDict
import hashlib
import json
import re
import time
from typing import Any, Literal
from urllib.parse import parse_qsl, quote_plus, unquote_plus, urlencode, urljoin, urlsplit, urlunsplit
import weakref

import httpx
from selectolax.lexbor import LexborHTMLParser

from ..core.network_profiles import resolve_anti_hotlink_headers
from .connector_registry import CatalogDescriptor, find_connector_for_url
from .content_safety_service import SafeModeBlockedError, get_content_safety_service
from .original_image_resolver import is_placeholder_media_url
from .timeline_directory import directory_next_url, directory_path, directory_thumbnail, search_directory_profiles, valid_directory_url

_ENRICH_CACHE: OrderedDict[str, tuple[float, dict[str, Any]]] = OrderedDict()
_ENRICH_CACHE_TTL_S = 1800.0
_ENRICH_CACHE_MAX = 512
_GALLERY_DETAIL_CACHE: OrderedDict[str, tuple[float, dict[str, Any]]] = OrderedDict()
_GALLERY_DETAIL_CACHE_TTL_S = 600.0
_GALLERY_DETAIL_CACHE_MAX = 128
_CATALOG_PAGINATION_CACHE: OrderedDict[str, tuple[float, dict[str, Any]]] = OrderedDict()
_CATALOG_PAGINATION_CACHE_TTL_S = 600.0
_CATALOG_PAGINATION_CACHE_MAX = 256
_ENRICH_SEMAPHORES: "weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Semaphore]" = weakref.WeakKeyDictionary()

_IMAGE_URL_RE = re.compile(r"\.(?:jpe?g|png|webp|avif|gif)(?:\?|$)", re.IGNORECASE)
_LOCALE_PATH_RE = re.compile(
    r"^/(?:es|de|fr|it|pt|ru|ja|jp|nl|pl|sv|zh|ko|tr|cs|hu|ro|el|da|fi|no|ar|he|th|vi)/",
    re.IGNORECASE,
)
_UTILITY_SLUG_SET = frozenset({
    "cookie", "cookies", "cookie-policy", "dmca", "terms", "tos", "terms-of-service",
    "privacy", "privacy-policy", "contact", "contact-us", "2257", "login", "logout",
    "register", "signup", "sign-up", "forgot-password", "password", "reset-password",
    "verify-email", "email-verification", "content-removal", "removal", "guidelines",
    "faq", "about", "about-us", "help", "support", "advertise", "advertising",
    "webmasters", "sitemap", "feedback", "legal", "disclaimer", "report", "abuse",
    "rss", "feed", "parents", "parental-controls", "rta", "billing", "account",
    "settings", "favorites", "likes", "bookmarks", "history", "comments", "popular",
    "recent", "rating", "views", "trending", "latest", "top", "new",
    "videos", "app", "live", "cams", "dating", "games", "ai", "chat", "sex-chat", "list",
})
_LEGAL_LABEL_RE = re.compile(
    r"\b(?:cookie\s+policy|privacy\s+policy|terms\s+of|terms\b|dmca|2257|verify\s+email|"
    r"forgot\s+password|content\s+removal|contact\s+us|contact\b|sign\s*in|log\s*in|"
    r"sign\s*up|register|webmasters|parental|record-keeping|compliance\s+statement)\b",
    re.IGNORECASE,
)
_STATIC_DOC_EXT_RE = re.compile(r"\.(?:shtml|html?|php|asp|aspx|xml|txt|pdf|svg)$", re.IGNORECASE)
_PAGE_NUM_RE = re.compile(r"/(?:page/)?(\d+)/?$")
_CARD_PHOTO_COUNT_RE = re.compile(r"\b(\d{1,4})\s*(?:pics?|photos?|images?|imgs?|files?)\b", re.IGNORECASE)
_ENTITY_ALBUM_COUNT_RE = re.compile(r"\b(\d[\d,.]*)\s*(?:galleries|albums|sets)\b", re.IGNORECASE)
_RELATED_CONTAINER_TOKENS = (
    "related",
    "recommended",
    "similar",
    "more-galleries",
    "more_galleries",
    "you-may-also-like",
    "you_may_also_like",
    "also-like",
)
_MAIN_GRID_IDS = frozenset({"tiles", "container", "gallery-list", "galleries", "main-grid"})
_AJAX_QUERY_RE = re.compile(r"\bQUERY\s*=\s*['\"]([^'\"]*)['\"]")
_AJAX_P_MAX_RE = re.compile(r"\bP_MAX\s*=\s*(\d+)")
_AJAX_LANG_RE = re.compile(r"\bPP_LANG\s*=\s*['\"]([a-zA-Z_-]{2,10})['\"]")
_AJAX_PAGE_TYPE_RE = re.compile(r"\bPP_PAGE_TYPE\s*=\s*['\"]([^'\"]+)['\"]")
_AJAX_DESKTOP_LIMIT_RE = re.compile(r"\bdesktopLimit\s*:\s*(\d+)")
_WP_RESIZE_SUFFIX_RE = re.compile(r"-\d{2,5}x\d{2,5}(?=\.(?:jpe?g|png|webp|avif|gif)(?:\?|$))", re.IGNORECASE)
_DATE_ISO_RE = re.compile(r"\b(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?)\b")
_DATE_DMY_SLASH_RE = re.compile(r"\b(\d{1,2})/(\d{1,2})/(\d{4})\b")


def _strip_wp_resize_suffix(url: str) -> str:
    if not url:
        return ""
    return _WP_RESIZE_SUFFIX_RE.sub("", url)


def _pick_srcset_largest(base: str, srcset: str) -> str:
    best_url = ""
    best_score = -1
    for part in (srcset or "").split(","):
        tokens = part.strip().split()
        if not tokens:
            continue
        raw_u = tokens[0].strip()
        if not raw_u or is_placeholder_media_url(raw_u):
            continue
        score = 0
        if len(tokens) >= 2:
            desc = tokens[1].strip().lower()
            if desc.endswith("w") and desc[:-1].isdigit():
                score = int(desc[:-1])
            elif desc.endswith("x"):
                try:
                    score = int(float(desc[:-1]) * 1000)
                except ValueError:
                    score = 0
        abs_u = _abs_http_url(base, raw_u)
        if abs_u and score >= best_score:
            best_score = score
            best_url = abs_u
    return best_url


def _extract_card_photo_count(node: Any) -> int | None:
    for badge in node.css(".photo-count, .pic-count, .pics-count, .g-count, .count, .num-pics"):
        raw = (badge.text(separator=" ", strip=True) or "").strip()
        if not raw:
            continue
        m_lbl = _CARD_PHOTO_COUNT_RE.search(raw)
        if m_lbl:
            val = int(m_lbl.group(1))
            if val > 0:
                return val
        digits = re.sub(r"[^\d]", "", raw)
        if digits.isdigit() and re.fullmatch(r"\(?[\d,.\s]+\)?", raw):
            val = int(digits)
            if val > 0:
                return val
    txt = node.text(separator=" ", strip=True) or ""
    m = _CARD_PHOTO_COUNT_RE.search(txt)
    if m:
        val = int(m.group(1))
        if val > 0:
            return val
    return None


def _extract_card_published_at(node: Any) -> tuple[str | None, str | None]:
    time_node = node.css_first("time[datetime], time")
    if time_node is not None:
        raw_dt = (time_node.attributes.get("datetime") or time_node.text(strip=True) or "").strip()
        if raw_dt:
            m_iso = _DATE_ISO_RE.search(raw_dt)
            if m_iso:
                iso = m_iso.group(1)
                prec = "day" if len(iso) == 10 else "exact"
                return iso, prec
    for date_node in node.css(".date, .post-date, .entry-date, .published"):
        raw_d = (date_node.attributes.get("datetime") or date_node.text(strip=True) or "").strip()
        if not raw_d:
            continue
        m_iso = _DATE_ISO_RE.search(raw_d)
        if m_iso:
            iso = m_iso.group(1)
            prec = "day" if len(iso) == 10 else "exact"
            return iso, prec
        m_dmy = _DATE_DMY_SLASH_RE.search(raw_d)
        if m_dmy:
            p1, p2, yr = int(m_dmy.group(1)), int(m_dmy.group(2)), int(m_dmy.group(3))
            if 1 <= p1 <= 12 and 1 <= p2 <= 31:
                return f"{yr:04d}-{p1:02d}-{p2:02d}", "day"
            if 1 <= p2 <= 12 and 1 <= p1 <= 31:
                return f"{yr:04d}-{p2:02d}-{p1:02d}", "day"
    return None, None


def _is_inside_chrome_container(node: Any) -> bool:
    curr = getattr(node, "parent", None)
    depth = 0
    while curr is not None and depth < 12:
        tag = (getattr(curr, "tag", "") or "").lower()
        if tag in ("footer", "header"):
            return True
        attrs = getattr(curr, "attributes", None) or {}
        cls_id = f"{attrs.get('class', '')} {attrs.get('id', '')}".lower()
        if any(tok in cls_id for tok in ("footer", "cookie", "legal", "lang-switch", "language", "modal-login", "auth-modal")):
            return True
        curr = getattr(curr, "parent", None)
        depth += 1
    return False


def _is_inside_related_container(node: Any) -> bool:
    """Return True if a card node lives inside a related/recommended/similar section."""
    curr = getattr(node, "parent", None)
    depth = 0
    while curr is not None and depth < 10:
        attrs = getattr(curr, "attributes", None) or {}
        el_id = str(attrs.get("id") or "").lower()
        cls_id = f"{attrs.get('class', '')} {el_id}".lower()
        if any(tok in cls_id for tok in _RELATED_CONTAINER_TOKENS):
            return True
        tag = (getattr(curr, "tag", "") or "").lower()
        if tag in ("section", "aside"):
            heading = curr.css_first("h1, h2, h3, h4, .section-title, .heading")
            if heading is not None:
                h_txt = (heading.text(separator=" ", strip=True) or "").lower()
                if any(
                    phrase in h_txt
                    for phrase in ("related", "recommended", "similar", "more galleries", "you may also like")
                ):
                    return True
        curr = getattr(curr, "parent", None)
        depth += 1
    return False


def _parse_int_stat(raw: Any) -> int | None:
    if isinstance(raw, bool) or raw is None:
        return None
    if isinstance(raw, int):
        return raw if raw > 0 else None
    text = str(raw).strip()
    if not text or not re.fullmatch(r"\d+(?:,\d{3})*", text):
        return None
    val = int(text.replace(",", ""))
    return val if val > 0 else None


def _extract_catalog_total_count(html: str, tree: LexborHTMLParser) -> int | None:
    """Extract real gallery/album total from JSON-LD additionalProperty or entity stats HTML."""
    # 1. JSON-LD additionalProperty (strictly galleries/albums/sets — never photo count)
    for script in tree.css('script[type="application/ld+json"]'):
        raw_js = (script.text(strip=True) or "").strip()
        if not raw_js:
            continue
        try:
            payload = json.loads(raw_js)
        except Exception:
            continue
        stack = [payload]
        while stack:
            cur = stack.pop()
            if isinstance(cur, dict):
                props = cur.get("additionalProperty")
                prop_list = props if isinstance(props, list) else ([props] if isinstance(props, dict) else [])
                for prop in prop_list:
                    if not isinstance(prop, dict):
                        continue
                    pname = str(prop.get("name") or "").strip().lower()
                    if pname in ("galleries", "albums", "sets"):
                        parsed = _parse_int_stat(prop.get("value"))
                        if parsed is not None:
                            return parsed
                for v in cur.values():
                    if isinstance(v, (dict, list)):
                        stack.append(v)
            elif isinstance(cur, list):
                stack.extend(cur)

    # 2. Entity stats HTML fallback
    for node in tree.css(".entity-card-stats__item, .model-info, .channel-info, .pornstar-info, .artist-info"):
        txt = re.sub(r"\s+", " ", node.text(separator=" ", strip=True) or "").strip()
        if not txt:
            continue
        m = _ENTITY_ALBUM_COUNT_RE.search(txt)
        if m:
            parsed = _parse_int_stat(m.group(1))
            if parsed is not None:
                return parsed
    return None


def _extract_catalog_ajax_meta(
    html: str,
    descriptor: CatalogDescriptor,
    *,
    total_albums: int | None = None,
) -> dict[str, Any]:
    """Detect AJAX/JSON offset pagination config from HTML script variables and descriptor."""
    m_q = _AJAX_QUERY_RE.search(html or "")
    raw_query = (m_q.group(1) or "").strip() if m_q else ""
    query = unquote_plus(raw_query).strip() if raw_query else ""

    m_pmax = _AJAX_P_MAX_RE.search(html or "")
    p_max = int(m_pmax.group(1)) if m_pmax and int(m_pmax.group(1)) > 0 else None

    m_lang = _AJAX_LANG_RE.search(html or "")
    lang = m_lang.group(1).strip().lower() if m_lang else "en"

    has_page_type = _AJAX_PAGE_TYPE_RE.search(html or "") is not None
    m_limit = _AJAX_DESKTOP_LIMIT_RE.search(html or "")
    desc_page_size = _parse_int_stat(descriptor.browse.get("pageSize"))
    page_size = (
        desc_page_size
        or (int(m_limit.group(1)) if m_limit and 5 <= int(m_limit.group(1)) <= 100 else None)
        or 20
    )

    search_api_path = str(descriptor.browse.get("searchApiPath") or "").strip()
    if not search_api_path and (
        "/search/srch.php" in (html or "").lower() or (has_page_type and bool(query))
    ):
        search_api_path = "/search/srch.php"

    if query and search_api_path and (has_page_type or p_max is not None or bool(descriptor.browse.get("jsonOffsetPagination"))):
        api_mode: Literal["search_api", "offset_json", "html"] = "search_api"
    elif bool(descriptor.browse.get("jsonOffsetPagination")) or (has_page_type and not query):
        api_mode = "offset_json"
    else:
        api_mode = "html"

    return {
        "query": query or None,
        "p_max": p_max,
        "lang": lang,
        "total_albums": total_albums,
        "api_mode": api_mode,
        "search_api_path": search_api_path,
        "page_size": page_size,
    }


def _pagination_cache_key(key: str) -> str:
    norm_key = (key or "").rstrip("/")
    if not norm_key:
        return ""
    try:
        safety = get_content_safety_service()
        return f"{int(safety.is_enabled())}:{safety.get_revision()}::{norm_key}"
    except Exception:
        return f"0:0::{norm_key}"


def _put_pagination_cache(key: str, meta: dict[str, Any]) -> None:
    cache_key = _pagination_cache_key(key)
    if not cache_key:
        return
    now = time.monotonic()
    _CATALOG_PAGINATION_CACHE[cache_key] = (now + _CATALOG_PAGINATION_CACHE_TTL_S, dict(meta))
    _CATALOG_PAGINATION_CACHE.move_to_end(cache_key)
    while len(_CATALOG_PAGINATION_CACHE) > _CATALOG_PAGINATION_CACHE_MAX:
        _CATALOG_PAGINATION_CACHE.popitem(last=False)


def _get_pagination_cache(key: str) -> dict[str, Any] | None:
    cache_key = _pagination_cache_key(key)
    if not cache_key:
        return None
    entry = _CATALOG_PAGINATION_CACHE.get(cache_key)
    if not entry:
        return None
    expires_at, meta = entry
    if expires_at <= time.monotonic():
        _CATALOG_PAGINATION_CACHE.pop(cache_key, None)
        return None
    _CATALOG_PAGINATION_CACHE.move_to_end(cache_key)
    return dict(meta)


def clear_catalog_pagination_cache() -> None:
    _CATALOG_PAGINATION_CACHE.clear()


def _is_utility_or_legal_link(path_low: str, label: str) -> bool:
    if not path_low or path_low == "/":
        return True
    if _LOCALE_PATH_RE.match(path_low):
        return True
    if _STATIC_DOC_EXT_RE.search(path_low):
        return True
    segs = [s for s in path_low.strip("/").split("/") if s]
    if not segs:
        return True
    if any(seg in _UTILITY_SLUG_SET for seg in segs):
        return True
    if label and _LEGAL_LABEL_RE.search(label):
        return True
    return False


def clear_enrichment_cache() -> None:
    _ENRICH_CACHE.clear()
    _GALLERY_DETAIL_CACHE.clear()
    _CATALOG_PAGINATION_CACHE.clear()


def _get_enrich_semaphore() -> asyncio.Semaphore:
    loop = asyncio.get_running_loop()
    sem = _ENRICH_SEMAPHORES.get(loop)
    if sem is None:
        sem = asyncio.Semaphore(4)
        _ENRICH_SEMAPHORES[loop] = sem
    return sem


def _abs_http_url(base: str, raw: str | None) -> str:
    val = (raw or "").strip()
    if not val or val.startswith(("#", "javascript:", "mailto:", "data:")):
        return ""
    if val.startswith("//"):
        return "https:" + val
    joined = urljoin(base, val)
    return joined if urlsplit(joined).scheme in ("http", "https") else ""


def _pick_img_thumb(base: str, attrs: dict[str, Any]) -> str:
    for attr in ("data-src", "data-original", "data-lazy-src", "data-lazy", "src"):
        candidate = (attrs.get(attr) or "").strip()
        if not candidate or is_placeholder_media_url(candidate):
            continue
        url = _abs_http_url(base, candidate)
        if url:
            return url
    return ""


def _upgrade_thumb(thumb: str, upgrade_pair: Any) -> str:
    if not thumb:
        return ""
    if isinstance(upgrade_pair, (list, tuple)) and len(upgrade_pair) == 2:
        src_seg, dst_seg = str(upgrade_pair[0]), str(upgrade_pair[1])
        if src_seg and src_seg in thumb:
            return thumb.replace(src_seg, dst_seg, 1)
        if dst_seg == "/1280/" and "/300/" in thumb:
            return thumb.replace("/300/", "/1280/", 1)
    return thumb


def humanize_slug_title(url: str, fallback: str = "") -> str:
    path = urlsplit(url or "").path.strip("/")
    if not path:
        return fallback
    parts = [p for p in path.split("/") if p]
    if not parts:
        return fallback
    slug = parts[-1]
    if slug.isdigit() and len(parts) >= 2:
        slug = parts[-2]
    slug = re.sub(r"\.[a-z0-9]{2,5}$", "", slug, flags=re.IGNORECASE)
    slug = re.sub(r"[-_]\d{4,}$", "", slug)
    slug = re.sub(r"[-_]+", " ", slug).strip()
    if not slug or slug.isdigit():
        return fallback
    words = []
    for w in slug.split():
        words.append(w.upper() if len(w) <= 4 and w.isupper() else w.capitalize())
    return " ".join(words) or fallback


def _clean_catalog_title(raw_title: Any, item_url: str, fallback: str) -> str:
    text = str(raw_title or "").strip() if raw_title is not None else ""
    if not text or text.isdigit():
        return humanize_slug_title(item_url, fallback=fallback)
    return text


def detect_catalog_entity_kind(url: str, descriptor: CatalogDescriptor) -> str:
    path = urlsplit(url or "").path.lower()
    artist_prefixes = tuple(descriptor.selectors.get("artistPrefixes") or ("/pornstars/", "/models/", "/artists/"))
    channel_prefixes = tuple(descriptor.selectors.get("channelPrefixes") or ("/channels/", "/creators/"))
    tag_seg = str(descriptor.browse.get("tagPathSegment") or "/tags/").lower()
    if any(pref in path for pref in artist_prefixes):
        return "artist"
    if any(pref in path for pref in channel_prefixes):
        return "channel"
    if tag_seg and tag_seg in path:
        return "tag"
    return "category"


def parse_catalog_api_rows(
    rows: list[Any],
    descriptor: CatalogDescriptor,
    *,
    item_type: Literal["album", "gif", "photo_grid"] = "album",
    extra_tags: tuple[str, ...] = (),
) -> list[dict[str, Any]]:
    from .timeline_search_providers import make_item_entry

    base_url = descriptor.effective_base_url()
    upgrade = descriptor.browse.get("thumbUpgrade")
    items: list[dict[str, Any]] = []
    seen: set[str] = set()
    for row in rows or []:
        if not isinstance(row, dict):
            continue
        raw_g = str(row.get("g_url") or row.get("url") or row.get("albumUrl") or "").strip()
        g_url = _abs_http_url(base_url, raw_g)
        thumb = _abs_http_url(base_url, str(row.get("t_url") or row.get("t_url_460") or row.get("thumb") or ""))
        if not g_url or g_url in seen or is_placeholder_media_url(thumb):
            continue
        seen.add(g_url)

        # Reject numeric pixel dimensions (e.g. `h`: 447) — only accept genuine text titles.
        raw_desc = row.get("desc") or row.get("title") or row.get("name") or ""
        title = _clean_catalog_title(raw_desc, g_url, descriptor.display_name)
        hd_thumb = _upgrade_thumb(thumb, upgrade)
        gid = str(row.get("gid") or row.get("id") or hashlib.sha1(g_url.encode()).hexdigest()[:12])

        author_name = str(row.get("author") or row.get("model") or descriptor.display_name).strip()
        author_url = _abs_http_url(base_url, str(row.get("author_url") or row.get("model_url") or ""))
        entry = make_item_entry(
            source_id=descriptor.id,
            item_id=f"{descriptor.id}_{gid}",
            item_type="gif" if item_type == "gif" else "album",
            title=title,
            original_url=g_url,
            thumbnail=thumb,
            creator_name=author_name,
            creator_handle=author_name.lower().replace(" ", "") if author_url else descriptor.id,
            source_page=author_url or "",
            album_url=g_url,
            neutral_label=descriptor.display_name,
        )
        entry["previewHdUrl"] = hd_thumb
        entry["mediaType"] = "gif" if item_type == "gif" else ("photo" if item_type == "photo_grid" else "album")
        entry["needsEnrichment"] = not bool(author_url)
        if extra_tags:
            entry["tags"] = list(extra_tags)
        if isinstance(row.get("artists"), list):
            entry["artists"] = row["artists"]
        if isinstance(row.get("channels"), list):
            entry["channels"] = row["channels"]
        items.append(entry)
    return items


def parse_catalog_html_items(
    html: str,
    descriptor: CatalogDescriptor,
    *,
    base_url: str | None = None,
    current_page: int = 1,
    item_type: Literal["album", "gif", "photo_grid"] = "album",
    media_type_override: str | None = None,
) -> tuple[list[dict[str, Any]], bool]:
    from .timeline_search_providers import make_item_entry

    root_url = (base_url or descriptor.effective_base_url()).rstrip("/")
    tree = LexborHTMLParser(html or "")
    upgrade = descriptor.browse.get("thumbUpgrade")
    album_seg = str(descriptor.browse.get("albumPathSegment") or "").lower()
    tile_sel = str(descriptor.selectors.get("tile") or descriptor.selectors.get("cardSelector") or "")
    root_host = (urlsplit(root_url).hostname or "").lower().removeprefix("www.")
    ignore_paths = set(str(p).lower() for p in (descriptor.selectors.get("tagIgnorePaths") or ()))
    artist_prefixes = tuple(str(p).lower() for p in (descriptor.selectors.get("artistPrefixes") or ("/pornstars/", "/pornstar/", "/models/", "/model/", "/artists/", "/artist/")))
    channel_prefixes = tuple(str(p).lower() for p in (descriptor.selectors.get("channelPrefixes") or ("/channels/", "/channel/", "/studios/", "/studio/", "/creators/")))
    tag_seg = str(descriptor.browse.get("tagPathSegment") or "/tags/").lower()
    taxonomy_prefixes = tuple(
        dict.fromkeys([
            *artist_prefixes,
            *channel_prefixes,
            tag_seg,
            "/tag/",
            "/tags/",
            "/category/",
            "/categories/",
            "/page/",
            "/author/",
            "/authors/",
        ])
    )

    nodes = tree.css(tile_sel) if tile_sel else []
    # Expand container-level selectors (e.g. stale cardSelector="ul.container") to their item children
    if nodes and all((getattr(n, "tag", "") or "").lower() in ("ul", "ol") for n in nodes):
        expanded: list[Any] = []
        for n in nodes:
            expanded.extend(n.css("li"))
        if expanded:
            nodes = expanded
    elif len(nodes) == 1 and (getattr(nodes[0], "tag", "") or "").lower() not in ("a", "li"):
        li_children = nodes[0].css("li")
        if len(li_children) >= 2:
            nodes = li_children
    if not nodes:
        if album_seg:
            nodes = tree.css(f'a[href*="{album_seg}"]')
        else:
            nodes = tree.css("a[href]")

    items: list[dict[str, Any]] = []
    seen: set[str] = set()
    for node in nodes:
        if _is_inside_chrome_container(node) or _is_inside_related_container(node):
            continue
        a = node if node.tag == "a" else node.css_first("a[href]")
        if a is None:
            continue
        item_url = _abs_http_url(root_url, a.attributes.get("href"))
        if not item_url or item_url in seen:
            continue
        cand_parts = urlsplit(item_url)
        cand_host = (cand_parts.hostname or "").lower().removeprefix("www.")
        if cand_host and not descriptor.matches_host(cand_host) and root_host and cand_host != root_host and not cand_host.endswith("." + root_host):
            continue
        path_low = cand_parts.path.lower()
        if path_low.startswith(("/to/", "/out/")):
            continue
        if album_seg and album_seg not in path_low:
            continue
        if path_low in ignore_paths or "/search/" in path_low:
            continue
        img = a.css_first("img") or node.css_first("img")
        thumb = _pick_img_thumb(root_url, img.attributes) if img is not None else ""
        if not thumb:
            continue
        raw_alt = (
            (img.attributes.get("alt") if img is not None else "")
            or a.attributes.get("title")
            or a.text(strip=True)
            or ""
        ).strip()
        if _is_utility_or_legal_link(path_low, raw_alt):
            continue
        if not album_seg:
            if any(pref and pref in path_low for pref in taxonomy_prefixes):
                continue
            segs = [s for s in path_low.strip("/").split("/") if s]
            has_descriptive_title = bool(raw_alt and not raw_alt.isdigit() and len(raw_alt.split()) >= 2)
            if len(segs) == 1 and not any(ch in segs[0] for ch in "-_") and not has_descriptive_title:
                continue
        seen.add(item_url)
        title = _clean_catalog_title(raw_alt, item_url, descriptor.display_name)
        hd_thumb = _upgrade_thumb(thumb, upgrade)
        entry = make_item_entry(
            source_id=descriptor.id,
            item_id=f"{descriptor.id}_{hashlib.sha1(item_url.encode()).hexdigest()[:12]}",
            item_type="gif" if item_type == "gif" else "album",
            title=title,
            original_url=item_url,
            thumbnail=thumb,
            creator_name=descriptor.display_name,
            creator_handle=descriptor.id,
            source_page="",
            album_url=item_url,
            neutral_label=descriptor.display_name,
        )
        entry["previewHdUrl"] = hd_thumb
        entry["mediaType"] = media_type_override or ("gif" if item_type == "gif" else ("photo" if item_type == "photo_grid" else "album"))
        entry["needsEnrichment"] = True
        photo_count = _extract_card_photo_count(node)
        if photo_count is not None:
            entry["photoCount"] = photo_count
        published_at, pub_prec = _extract_card_published_at(node)
        if published_at:
            entry["publishedAt"] = published_at
            if pub_prec:
                entry["publicationDatePrecision"] = pub_prec
        items.append(entry)

    has_next = False
    for pg_a in tree.css('.pagination a[href], .pager a[href], .nav-links a[href], a[rel="next"]'):
        txt = pg_a.text(strip=True).lower()
        href_p = pg_a.attributes.get("href") or ""
        if "next" in txt or pg_a.attributes.get("rel") == "next":
            has_next = True
            break
        if txt.isdigit() and int(txt) > current_page:
            has_next = True
            break
        m_page = _PAGE_NUM_RE.search(urlsplit(href_p).path)
        if m_page and int(m_page.group(1)) > current_page:
            has_next = True
            break
    return items, has_next


def parse_catalog_categories(html: str, descriptor: CatalogDescriptor, *, page_url: str = "") -> list[dict[str, Any]]:
    base_url = page_url or descriptor.effective_base_url() + "/"
    tree = LexborHTMLParser(html or "")
    album_seg = str(descriptor.browse.get("albumPathSegment") or "/galleries/").lower()
    ignore_paths = set(str(p).lower() for p in (descriptor.selectors.get("tagIgnorePaths") or ("/",)))
    artist_prefixes = tuple(descriptor.selectors.get("artistPrefixes") or ("/pornstars/", "/models/", "/artists/"))
    channel_prefixes = tuple(descriptor.selectors.get("channelPrefixes") or ("/channels/", "/creators/"))

    entries: dict[str, dict[str, Any]] = {}
    for a in tree.css("a[href]"):
        if _is_inside_chrome_container(a):
            continue
        href = _abs_http_url(base_url, a.attributes.get("href"))
        if not href:
            continue
        parsed = urlsplit(href)
        base_host = (urlsplit(base_url).hostname or "").lower().removeprefix("www.")
        cand_host = (parsed.hostname or "").lower().removeprefix("www.")
        if cand_host and base_host and cand_host != base_host and not cand_host.endswith("." + base_host):
            continue
        path_low = parsed.path.lower()
        if (
            path_low in ignore_paths
            or path_low == "/"
            or album_seg in path_low
            or any(pref in path_low for pref in artist_prefixes + channel_prefixes)
            or any(bad in path_low for bad in ("/login", "/signup", "/search", "/member", "/upload", "/to/"))
        ):
            continue
        segs = [s for s in path_low.strip("/").split("/") if s]
        if len(segs) != 1:
            continue
        slug = segs[0]
        if slug.isdigit():
            continue
        img = a.css_first("img")
        thumb = directory_thumbnail(a, base_url)
        label = (a.attributes.get("title") or (img.attributes.get("alt") if img is not None else "") or a.text(strip=True) or "").strip()
        if _is_utility_or_legal_link(path_low, label):
            continue
        if not label and not thumb:
            continue
        label = re.sub(r"\s+(?:Porn\s*Pics|Pics|Galleries)$", "", label, flags=re.IGNORECASE).strip() or slug.replace("-", " ").title()
        if not label or label.isdigit():
            continue
        entry = entries.setdefault(slug, {
            "id": slug,
            "name": label,
            "url": href,
            "kind": "category",
            "avatar": thumb or None,
        })
        if thumb and not entry.get("avatar"):
            entry.update(name=label, avatar=thumb)
    return list(entries.values())


def _extract_directory_anchor_item(a_node: Any, base_url: str) -> tuple[str, int | None]:
    count_val: int | None = None
    # 1. Extract numeric count strictly from dedicated count badges / numeric-only spans
    count_texts: list[str] = []
    for cand in a_node.css(".g-count, .count, .num, small, em, span"):
        raw_txt = (cand.text(strip=True) or "").strip()
        if raw_txt and re.match(r"^\(?[\d,.\s]+\)?$", raw_txt):
            digits = re.sub(r"[^\d]", "", raw_txt)
            if digits.isdigit():
                count_val = int(digits)
                count_texts.append(raw_txt)
                break

    # 2. Prefer explicit name elements or title/alt attributes over concatenated text
    name = ""
    for sel in (".m-name", ".name", ".title", "h2", "h3", "h4", "strong"):
        n = a_node.css_first(sel)
        if n is not None:
            t = (n.text(strip=True) or "").strip()
            if t and not t.isdigit():
                name = t
                break
    if not name:
        title_attr = (a_node.attributes.get("title") or "").strip()
        img = a_node.css_first("img")
        alt_attr = (img.attributes.get("alt") or "").strip() if img is not None else ""
        if title_attr and not title_attr.isdigit():
            name = title_attr
        elif alt_attr and not alt_attr.isdigit():
            name = alt_attr

    if not name:
        full = (a_node.text(separator=" ", strip=True) or "").strip()
        for ct in count_texts:
            if ct in full:
                full = full.replace(ct, "").strip()
        m_cnt = re.match(r"^(.+?)\s*\(?(\d{1,3}(?:,\d{3})+|\d+)\)?\s*$", full)
        if m_cnt and not m_cnt.group(1).strip().isdigit():
            name = m_cnt.group(1).strip()
            if count_val is None:
                count_val = int(m_cnt.group(2).replace(",", ""))
        else:
            name = full

    name = re.sub(r"\s+", " ", name).strip()
    if name.isdigit():
        name = ""
    return name, count_val


def parse_catalog_directory(html: str, descriptor: CatalogDescriptor, kind: str, *, page_url: str = "") -> list[dict[str, Any]]:
    k = (kind or "categories").strip().lower()
    if k == "categories":
        return parse_catalog_categories(html, descriptor, page_url=page_url)

    base_url = page_url or descriptor.effective_base_url() + "/"
    tree = LexborHTMLParser(html or "")
    prefixes = (
        tuple(descriptor.selectors.get("artistPrefixes") or ("/pornstars/", "/models/", "/artists/"))
        if k == "artists"
        else tuple(descriptor.selectors.get("channelPrefixes") or ("/channels/", "/creators/"))
        if k == "channels"
        else (str(descriptor.browse.get("tagPathSegment") or "/tags/"),)
    )
    items: list[dict[str, Any]] = []
    seen: set[str] = set()
    for a in tree.css("a[href]"):
        if _is_inside_chrome_container(a):
            continue
        href = _abs_http_url(base_url, a.attributes.get("href"))
        if not href or href in seen or not descriptor.matches_host(urlsplit(href).hostname or ""):
            continue
        parsed = urlsplit(href)
        path_low = parsed.path.lower()
        if _LOCALE_PATH_RE.match(path_low) or _STATIC_DOC_EXT_RE.search(path_low):
            continue
        if not any(pref in path_low for pref in prefixes):
            continue
        if path_low.rstrip("/") in {p.rstrip("/") for p in prefixes}:
            continue
        segs = [s for s in path_low.strip("/").split("/") if s]
        # Skip numeric pagination links like /pornstars/6/ or /tags/2/ and utility index pages like /list/
        if not segs or segs[-1].isdigit() or segs[-1] in _UTILITY_SLUG_SET:
            continue
        avatar = directory_thumbnail(a, base_url)
        name, count = _extract_directory_anchor_item(a, base_url)
        if not name:
            name = humanize_slug_title(href)
        if not name or name.isdigit() or name.lower() in ("pornstars", "artists", "channels", "creators", "tags", "models", "next", "prev", "previous"):
            continue
        if _LEGAL_LABEL_RE.search(name):
            continue
        seen.add(href)
        items.append({
            "id": segs[-1] or hashlib.sha1(href.encode()).hexdigest()[:10],
            "name": name,
            "url": href,
            "kind": k.rstrip("s") if k in ("artists", "channels", "tags") else k,
            "count": count,
            "avatar": avatar or None,
        })
    return items


def extract_gallery_entity_metadata(
    html: str,
    page_url: str,
    descriptor: CatalogDescriptor,
    *,
    extra_meta_selectors: str = "",
) -> dict[str, Any]:
    tree = LexborHTMLParser(html or "")
    base_url = descriptor.effective_base_url() or page_url
    meta_sel = str(descriptor.selectors.get("galleryMeta") or ".gallery-info a[href], #gallery-info a[href], .info a[href], .details a[href]")
    if extra_meta_selectors:
        meta_sel = f"{meta_sel}, {extra_meta_selectors}"
    img_sel = str(descriptor.selectors.get("galleryImages") or "a[href]")
    artist_prefixes = tuple(descriptor.selectors.get("artistPrefixes") or ("/pornstars/", "/models/", "/artists/"))
    channel_prefixes = tuple(descriptor.selectors.get("channelPrefixes") or ("/channels/", "/creators/"))
    ignore_paths = set(str(p).lower() for p in (descriptor.selectors.get("tagIgnorePaths") or ("/",)))
    album_seg = str(descriptor.browse.get("albumPathSegment") or "").lower()

    artists: list[dict[str, str]] = []
    channels: list[dict[str, str]] = []
    tag_entities: list[dict[str, str]] = []
    seen_urls: set[str] = set()

    for node in tree.css(meta_sel):
        if _is_inside_chrome_container(node):
            continue
        href = _abs_http_url(base_url, node.attributes.get("href"))
        label = (node.text(strip=True) or "").strip()
        if not href or not label or href in seen_urls:
            continue
        path_low = urlsplit(href).path.lower()
        if path_low in ignore_paths or (album_seg and album_seg in path_low) or _is_utility_or_legal_link(path_low, label):
            continue
        seen_urls.add(href)
        if any(pref in path_low for pref in artist_prefixes):
            if path_low.rstrip("/") not in {p.rstrip("/") for p in artist_prefixes}:
                artists.append({"name": label, "url": href, "kind": "artist"})
        elif any(pref in path_low for pref in channel_prefixes):
            if path_low.rstrip("/") not in {p.rstrip("/") for p in channel_prefixes}:
                channels.append({"name": label, "url": href, "kind": "channel"})
        else:
            tag_entities.append({"name": label, "url": href, "kind": "tag"})

    # Extract full-size gallery images + thumbnails in DOM order (skip avatars/svg/chrome)
    upgrade = descriptor.browse.get("thumbUpgrade")
    photos: list[str] = []
    photo_items: list[dict[str, Any]] = []
    seen_img_urls: set[str] = set()
    for a in tree.css(img_sel):
        if _is_inside_chrome_container(a):
            continue
        href_u = _abs_http_url(page_url, a.attributes.get("href"))
        href_path = urlsplit(href_u).path.lower() if href_u else ""
        if href_u and (
            is_placeholder_media_url(href_u)
            or "/models/" in href_path
            or href_path.endswith(".svg")
            or not _IMAGE_URL_RE.search(href_path)
        ):
            href_u = ""
        img = a.css_first("img")
        thumb_u = _pick_img_thumb(page_url, img.attributes) if img is not None else ""
        thumb_path = urlsplit(thumb_u).path.lower() if thumb_u else ""
        if thumb_u and ("/models/" in thumb_path or thumb_path.endswith(".svg")):
            thumb_u = ""
        full_u = href_u or (_upgrade_thumb(thumb_u, upgrade) if thumb_u and _IMAGE_URL_RE.search(thumb_path) else "")
        if not full_u or full_u in seen_img_urls:
            continue
        seen_img_urls.add(full_u)
        photos.append(full_u)
        photo_items.append({
            "id": f"photo-{hashlib.sha256(full_u.encode()).hexdigest()[:16]}",
            "url": full_u,
            "thumbnailUrl": thumb_u or full_u,
            "pageUrl": page_url,
            "sourcePage": page_url,
            "isResolvedOriginal": True,
        })

    if not photos:
        content_img_sel = (
            ".gallery img, .wp-block-gallery img, .entry-content img, .post-content img, "
            ".gallery-content img, figure img, main img, article img"
        )
        for img in tree.css(content_img_sel):
            if _is_inside_chrome_container(img):
                continue
            attrs = img.attributes
            parent_a = img.parent if (img.parent is not None and img.parent.tag == "a") else None
            cand_raw = ""
            for attr in ("data-full-url", "data-orig-file", "data-large-file", "data-src", "data-original", "data-lazy-src"):
                val = (attrs.get(attr) or "").strip()
                if val and not is_placeholder_media_url(val):
                    cand_raw = val
                    break
            if not cand_raw:
                srcset = (attrs.get("data-srcset") or attrs.get("srcset") or "").strip()
                if srcset:
                    cand_raw = _pick_srcset_largest(page_url, srcset)
            if not cand_raw:
                val = (attrs.get("src") or "").strip()
                if val and not is_placeholder_media_url(val):
                    cand_raw = val
            thumb_u = _abs_http_url(page_url, cand_raw) if cand_raw else ""
            if thumb_u:
                t_path = urlsplit(thumb_u).path.lower()
                if is_placeholder_media_url(thumb_u) or "/models/" in t_path or "/avatar" in t_path or t_path.endswith(".svg"):
                    thumb_u = ""
            parent_u = ""
            if parent_a is not None:
                p_cand = _abs_http_url(page_url, parent_a.attributes.get("href"))
                p_path = urlsplit(p_cand).path.lower() if p_cand else ""
                if (
                    p_cand
                    and _IMAGE_URL_RE.search(p_path)
                    and not is_placeholder_media_url(p_cand)
                    and "/models/" not in p_path
                    and "/avatar" not in p_path
                    and not p_path.endswith(".svg")
                ):
                    parent_u = p_cand
            full_u = parent_u or (_strip_wp_resize_suffix(thumb_u) if thumb_u else "")
            if not full_u or not _IMAGE_URL_RE.search(urlsplit(full_u).path.lower()) or full_u in seen_img_urls:
                continue
            seen_img_urls.add(full_u)
            photos.append(full_u)
            photo_items.append({
                "id": f"photo-{hashlib.sha256(full_u.encode()).hexdigest()[:16]}",
                "url": full_u,
                "thumbnailUrl": thumb_u or full_u,
                "pageUrl": page_url,
                "sourcePage": page_url,
                "isResolvedOriginal": True,
            })

    h1 = tree.css_first("h1")
    title = (h1.text(strip=True) if h1 is not None else "") or humanize_slug_title(page_url, descriptor.display_name)
    primary = artists[0] if artists else (channels[0] if channels else None)
    return {
        "title": title,
        "author": primary["name"] if primary else descriptor.display_name,
        "authorUrl": primary["url"] if primary else "",
        "artists": artists,
        "channels": channels,
        "tags": [t["name"] for t in tag_entities],
        "tagEntities": tag_entities,
        "photoCount": len(photos) or None,
        "photos": photos,
        "photoItems": photo_items,
    }


async def enrich_catalog_items(client: httpx.AsyncClient, items: list[dict[str, str]]) -> dict[str, dict[str, Any]]:
    now = time.monotonic()
    out: dict[str, dict[str, Any]] = {}
    pending: list[tuple[str, CatalogDescriptor]] = []
    safety = get_content_safety_service()
    safe_locked = safety.is_enabled()

    for raw in items[:8]:
        url = str(raw.get("url") or "").strip()
        if not url:
            continue
        if safe_locked and safety.classify_url(url, source_id=str(raw.get("source") or ""), allow_safe_asset_rescue=True).is_nsfw:
            continue
        cache_key = f"{int(safe_locked)}:{safety.get_revision()}::{url}"
        cached = _ENRICH_CACHE.get(cache_key)
        if cached and cached[0] > now:
            _ENRICH_CACHE.move_to_end(cache_key)
            out[url] = cached[1]
            continue
        conn = find_connector_for_url(url)
        if isinstance(conn, CatalogDescriptor):
            if safe_locked and safety.classify_source(conn.id, domains=tuple(conn.domains)).is_nsfw:
                continue
            pending.append((url, conn))

    if not pending:
        return out

    sem = _get_enrich_semaphore()

    async def _fetch_one(target_url: str, desc: CatalogDescriptor) -> tuple[str, dict[str, Any] | None]:
        async with sem:
            try:
                headers = resolve_anti_hotlink_headers(target_url, referer=desc.effective_base_url())
                resp = await client.get(target_url, headers=headers)
                resp.raise_for_status()
                meta = extract_gallery_entity_metadata(resp.text or "", str(resp.url or target_url), desc)
                return target_url, meta
            except Exception:
                return target_url, None

    results = await asyncio.gather(*(_fetch_one(u, d) for u, d in pending))
    for target_url, meta in results:
        if meta is None:
            continue
        c_key = f"{int(safe_locked)}:{safety.get_revision()}::{target_url}"
        _ENRICH_CACHE[c_key] = (now + _ENRICH_CACHE_TTL_S, meta)
        _ENRICH_CACHE.move_to_end(c_key)
        while len(_ENRICH_CACHE) > _ENRICH_CACHE_MAX:
            _ENRICH_CACHE.popitem(last=False)
        out[target_url] = meta
    return out


async def list_catalog_directory(
    client: httpx.AsyncClient,
    descriptor: CatalogDescriptor,
    kind: str = "categories",
    *,
    page: int = 1,
    page_url: str = "",
    query: str = "",
) -> dict[str, Any]:
    get_content_safety_service().assert_source_allowed(descriptor.id, domains=tuple(descriptor.domains))
    base_url = descriptor.effective_base_url()
    dirs = descriptor.browse.get("directories") or {}
    config = dirs.get(kind)
    rule = config if isinstance(config, dict) else {}
    fallback = config if isinstance(config, str) else "/"
    template = str((rule.get("searchPathTemplate") if query else None) or rule.get("pathTemplate") or fallback)
    if page > 1 and not rule.get("pathTemplate") and not query:
        template = f"{template.rstrip('/')}/{{page}}/"
    origin = base_url + "/"
    target = (valid_directory_url(origin, page_url) if page_url else "") or valid_directory_url(
        origin, directory_path(template, page, zero_based=bool(rule.get("pageBaseZero")), query=query),
    )
    if not target:
        raise ValueError("Invalid directory address")
    headers = resolve_anti_hotlink_headers(target, referer=base_url)
    resp = await client.get(target, headers=headers)
    resp.raise_for_status()
    final_url = str(resp.url)
    entries = parse_catalog_directory(resp.text or "", descriptor, kind, page_url=final_url)
    next_url = directory_next_url(LexborHTMLParser(resp.text or ""), final_url, page, rule)
    return {
        "source": descriptor.id,
        "kind": kind,
        "page": page,
        "items": entries,
        "hasMore": bool(next_url),
        "nextPage": page + 1 if next_url else None,
        "nextPageUrl": next_url or None,
    }


async def browse_catalog(
    client: httpx.AsyncClient,
    descriptor: CatalogDescriptor,
    category: str,
    *,
    subfilter: str | None = None,
    cursor: str | None = None,
    limit: int = 24,
):
    from .timeline_browse_providers import BrowsePageResult
    from .timeline_search_providers import decode_search_cursor, encode_search_cursor

    get_content_safety_service().assert_source_allowed(descriptor.id, domains=tuple(descriptor.domains))
    base_url = descriptor.effective_base_url()
    cur = decode_search_cursor(cursor)
    offset = int(cur.get("offset") or 0)
    page_num = max(1, int(cur.get("page") or ((offset // 20) + 1)))
    cat = (category or descriptor.default_category).strip().lower()
    sub = (subfilter or "").strip().lower()
    headers = resolve_anti_hotlink_headers(base_url, referer=base_url)

    ranking_paths = tuple(str(x).lower() for x in (descriptor.browse.get("rankingSubpaths") or ()))
    api_list_path = str(descriptor.browse.get("apiListPath") or "")
    search_api_path = str(descriptor.browse.get("searchApiPath") or "")

    try:
        items: list[dict[str, Any]] = []
        has_more = False
        next_cursor: str | None = None

        if descriptor.root_mode == "category_first":
            item_type: Literal["album", "gif", "photo_grid"] = "photo_grid" if cat == "photos" else "album"
            media_override = "photo" if cat == "photos" else "album"
            slug = sub or str(descriptor.browse.get("defaultSubfilterFallback") or "")
            if sub == "latest":
                slug = str(descriptor.browse.get("defaultSubfilterFallback") or "")
            root_html_fallback = ""
            if not slug:
                # Fetch root page and pick the first valid category slug
                r_root = await client.get(f"{base_url}/", headers=headers)
                if r_root.status_code == 200:
                    cats = parse_catalog_categories(r_root.text or "", descriptor)
                    if cats:
                        slug = cats[0]["id"]
                    else:
                        root_html_fallback = r_root.text or ""
            if slug:
                target_url = f"{base_url}/{slug}/" if page_num == 1 else f"{base_url}/{slug}/{page_num}/"
                resp = await client.get(target_url, headers=headers)
                if resp.status_code == 404 and page_num > 1:
                    items, has_more = [], False
                else:
                    resp.raise_for_status()
                    items, has_next = parse_catalog_html_items(
                        resp.text or "",
                        descriptor,
                        current_page=page_num,
                        item_type=item_type,
                        media_type_override=media_override,
                    )
                    next_cursor = encode_search_cursor({"page": page_num + 1}) if (has_next and items) else None
                    has_more = bool(next_cursor)
            elif root_html_fallback and page_num == 1:
                items, has_next = parse_catalog_html_items(
                    root_html_fallback,
                    descriptor,
                    base_url=base_url,
                    current_page=1,
                    item_type=item_type,
                    media_type_override=media_override,
                )
                next_cursor = encode_search_cursor({"page": 2}) if (has_next and items) else None
                has_more = bool(next_cursor)
            elif page_num > 1:
                paged_tpl = str(descriptor.browse.get("pagedPathTemplate") or "")
                candidate_urls = (
                    [f"{base_url}{paged_tpl.format(page=page_num)}"]
                    if (paged_tpl and "{page}" in paged_tpl)
                    else [f"{base_url}/page/{page_num}/", f"{base_url}/{page_num}/"]
                )
                resp = None
                for cand in candidate_urls:
                    r_pg = await client.get(cand, headers=headers)
                    if r_pg.status_code == 404:
                        continue
                    resp = r_pg
                    break
                if resp is None:
                    items, has_more = [], False
                else:
                    resp.raise_for_status()
                    items, has_next = parse_catalog_html_items(
                        resp.text or "",
                        descriptor,
                        base_url=str(resp.url or base_url),
                        current_page=page_num,
                        item_type=item_type,
                        media_type_override=media_override,
                    )
                    next_cursor = encode_search_cursor({"page": page_num + 1}) if (has_next and items) else None
                    has_more = bool(next_cursor)

        elif cat == "gifs" and search_api_path:
            q = f"gif {sub}".strip() if sub and sub not in ranking_paths else "gif"
            qs = urlencode({"q": q, "lang": "en", "offset": offset, "limit": min(max(limit, 10), 40)})
            resp = await client.get(f"{base_url}{search_api_path}?{qs}", headers=headers)
            resp.raise_for_status()
            data = resp.json()
            items = parse_catalog_api_rows(
                data if isinstance(data, list) else [],
                descriptor,
                item_type="gif",
                extra_tags=("gif",),
            )
            next_cursor = encode_search_cursor({"offset": offset + len(items)}) if items else None
            has_more = bool(next_cursor)

        elif sub and sub in ranking_paths:
            rank_url = f"{base_url}/{sub}/" if page_num == 1 else f"{base_url}/{sub}/{page_num}/"
            resp = await client.get(rank_url, headers=headers)
            has_next = False
            if resp.status_code == 404 and page_num > 1:
                items = []
            else:
                resp.raise_for_status()
                items, has_next = parse_catalog_html_items(resp.text or "", descriptor, current_page=page_num)
            next_cursor = encode_search_cursor({"page": page_num + 1}) if (items and has_next) else None
            has_more = bool(next_cursor)

        elif sub and search_api_path:
            qs = urlencode({"q": sub, "lang": "en", "offset": offset, "limit": min(max(limit, 10), 40)})
            resp = await client.get(f"{base_url}{search_api_path}?{qs}", headers=headers)
            resp.raise_for_status()
            data = resp.json()
            items = parse_catalog_api_rows(data if isinstance(data, list) else [], descriptor, extra_tags=(sub,))
            next_cursor = encode_search_cursor({"offset": offset + len(items)}) if items else None
            has_more = bool(next_cursor)

        elif descriptor.root_mode == "latest_feed":
            item_type = "photo_grid" if cat == "photos" else "album"
            media_override = "photo" if cat == "photos" else "album"
            prefix = f"/{sub.strip('/')}" if (sub and sub != "latest") else ""
            if page_num == 1:
                candidate_urls = [f"{base_url}{prefix}/" if prefix else f"{base_url}/"]
            else:
                paged_tpl = str(descriptor.browse.get("pagedPathTemplate") or "")
                if paged_tpl and "{page}" in paged_tpl:
                    suffix = paged_tpl.format(page=page_num)
                    if not suffix.startswith("/"):
                        suffix = "/" + suffix
                    candidate_urls = [f"{base_url}{prefix}{suffix}"]
                else:
                    candidate_urls = [
                        f"{base_url}{prefix}/page/{page_num}/",
                        f"{base_url}{prefix}/{page_num}/",
                    ]
            resp = None
            for cand in candidate_urls:
                r_pg = await client.get(cand, headers=headers)
                if r_pg.status_code == 404 and page_num > 1:
                    continue
                resp = r_pg
                break
            if resp is None:
                items, has_more = [], False
            else:
                resp.raise_for_status()
                items, has_next = parse_catalog_html_items(
                    resp.text or "",
                    descriptor,
                    base_url=str(resp.url or candidate_urls[0]),
                    current_page=page_num,
                    item_type=item_type,
                    media_type_override=media_override,
                )
                next_cursor = encode_search_cursor({"page": page_num + 1}) if (has_next and items) else None
                has_more = bool(next_cursor)

        elif api_list_path:
            cat_id = (
                int(descriptor.browse.get("recentCatId") or 2587)
                if cat == "recent"
                else int(descriptor.browse.get("popularCatId") or 2586)
            )
            period = 0 if cat == "recent" else 3
            qs = urlencode({
                "category_id": cat_id,
                "lang": "en",
                "period": period,
                "orientation": "straight",
                "offset": offset,
                "limit": min(max(limit, 10), 40),
            })
            resp = await client.get(f"{base_url}{api_list_path}?{qs}", headers=headers)
            resp.raise_for_status()
            data = resp.json()
            items = parse_catalog_api_rows(data if isinstance(data, list) else [], descriptor)
            next_cursor = encode_search_cursor({"offset": offset + len(items)}) if items else None
            has_more = bool(next_cursor)

        return BrowsePageResult(
            source_id=descriptor.id,
            category=cat,
            subfilter=sub or None,
            items=items[:limit],
            next_cursor=next_cursor,
            has_more=has_more,
            resolved_origin=base_url,
        )
    except SafeModeBlockedError:
        raise
    except Exception as exc:
        return BrowsePageResult(
            source_id=descriptor.id,
            category=cat,
            subfilter=sub or None,
            resolved_origin=base_url,
            error=str(exc),
        )


async def search_catalog(
    client: httpx.AsyncClient,
    descriptor: CatalogDescriptor,
    query: str,
    category: str,
    *,
    cursor: str | None = None,
    options: dict[str, Any] | None = None,
):
    from .timeline_search_providers import SearchPageResult, decode_search_cursor, encode_search_cursor

    get_content_safety_service().assert_source_allowed(descriptor.id, domains=tuple(descriptor.domains))
    q = (query or "").strip()
    if not q:
        return SearchPageResult(descriptor.id, category)
    base_url = descriptor.effective_base_url()
    cur = decode_search_cursor(cursor)
    headers = resolve_anti_hotlink_headers(base_url, referer=base_url)
    opts = options or {}
    subfilter = str(opts.get("subfilter") or "").strip()
    ranking_subpaths = set(str(x).lower() for x in (descriptor.browse.get("rankingSubpaths") or ()))
    is_sort_subfilter = subfilter.lower() in ranking_subpaths
    tag_refinement = "" if is_sort_subfilter else subfilter
    effective_q = f"{q} {tag_refinement}".strip() if (tag_refinement and tag_refinement.lower() not in q.lower()) else q

    try:
        if category == "profiles":
            async def fetch_directory(kind: str, **params: Any) -> dict[str, Any]:
                return await list_catalog_directory(client, descriptor, kind, **params)

            return await search_directory_profiles(
                descriptor.id, q, descriptor.browse.get("directories") or {}, fetch_directory, cursor=cursor,
            )

        search_api_path = str(descriptor.browse.get("searchApiPath") or "")
        if search_api_path:
            offset = int(cur.get("offset") or 0)
            search_q = f"gif {effective_q}" if category == "gifs" else effective_q
            qs_params: dict[str, Any] = {"q": search_q, "lang": "en", "offset": offset, "limit": 24}
            qs = urlencode(qs_params)
            resp = await client.get(f"{base_url}{search_api_path}?{qs}", headers=headers)
            resp.raise_for_status()
            rows = resp.json()
            item_type: Literal["album", "gif"] = "gif" if category == "gifs" else "album"
            items = parse_catalog_api_rows(rows if isinstance(rows, list) else [], descriptor, item_type=item_type)
            next_cur = encode_search_cursor({"offset": offset + len(items)}) if items else None
            return SearchPageResult(descriptor.id, category, items=items, next_cursor=next_cur, has_more=bool(next_cur))

        page = int(cur.get("page") or 1)
        slug = re.sub(r"[^a-z0-9]+", "-", effective_q.lower()).strip("-") or quote_plus(effective_q)
        tpl = str(descriptor.browse.get("searchPathTemplate") or "/search/{slug}/")
        paged_tpl = str(descriptor.browse.get("searchPagedTemplate") or "/search/{slug}/{page}/")
        rel = tpl.format(slug=slug, page=page) if page == 1 else paged_tpl.format(slug=slug, page=page)
        resp = await client.get(f"{base_url}{rel}", headers=headers)
        resp.raise_for_status()
        items, has_next = parse_catalog_html_items(resp.text or "", descriptor, current_page=page)
        next_cur = encode_search_cursor({"page": page + 1}) if (has_next and items) else None
        return SearchPageResult(descriptor.id, category, items=items, next_cursor=next_cur, has_more=bool(next_cur))
    except SafeModeBlockedError:
        raise
    except Exception as exc:
        return SearchPageResult(descriptor.id, category, error=str(exc))


async def read_catalog_entity_profile(
    client: httpx.AsyncClient,
    descriptor: CatalogDescriptor,
    url: str,
    *,
    page: int = 1,
    name_hint: str = "",
    page_url: str | None = None,
) -> dict[str, Any]:
    safety = get_content_safety_service()
    safety.assert_source_allowed(descriptor.id, domains=tuple(descriptor.domains))
    safety.assert_url_allowed(url, source_id=descriptor.id, allow_safe_asset_rescue=True)
    parsed_in = urlsplit(url.strip())
    canonical_path = parsed_in.path.rstrip("/") + "/"
    canonical_url = urlunsplit((parsed_in.scheme, parsed_in.netloc, canonical_path, parsed_in.query, ""))
    if page_url:
        safety.assert_url_allowed(page_url, source_id=descriptor.id, allow_safe_asset_rescue=True)
    base_url = descriptor.effective_base_url()
    headers = resolve_anti_hotlink_headers(canonical_url, referer=base_url)

    def _build_records(raw_items: list[dict[str, Any]], entity_name: str, entity_url: str) -> tuple[list[dict[str, Any]], list[dict[str, Any]], str]:
        out_albums: list[dict[str, Any]] = []
        out_gifs: list[dict[str, Any]] = []
        first_thumb = ""
        for it in raw_items:
            if not first_thumb and it.get("thumbnail"):
                first_thumb = it["thumbnail"]
            rec = {
                "url": it["albumUrl"],
                "title": it["title"],
                "thumbnailUrl": it["thumbnail"],
                "previewHdUrl": it.get("previewHdUrl") or it["thumbnail"],
                "type": it["type"],
                "mediaType": it["mediaType"],
                "sourceSite": descriptor.id,
                "authorName": entity_name,
                "authorUrl": entity_url,
                "needsEnrichment": bool(it.get("needsEnrichment", True)),
            }
            if isinstance(it.get("photoCount"), int) and it["photoCount"] > 0:
                rec["photoCount"] = it["photoCount"]
            if it.get("publishedAt"):
                rec["publishedAt"] = it["publishedAt"]
                if it.get("publicationDatePrecision"):
                    rec["publicationDatePrecision"] = it["publicationDatePrecision"]
            if isinstance(it.get("photos"), list) and it["photos"]:
                rec["photos"] = it["photos"]
            if it["type"] == "gif":
                out_gifs.append(rec)
            else:
                out_albums.append(rec)
        return out_albums, out_gifs, first_thumb

    def _has_more_json(
        page_num: int,
        fetched_count: int,
        offset_val: int,
        page_sz: int,
        p_max_val: int | None,
        total_val: int | None,
    ) -> bool:
        if fetched_count <= 0:
            return False
        if p_max_val is not None:
            return page_num < p_max_val
        if total_val is not None:
            return (offset_val + fetched_count) < total_val
        return fetched_count >= page_sz

    async def _fetch_ajax_page(
        meta: dict[str, Any],
        page_num: int,
        entity_url: str,
        entity_name: str,
    ) -> dict[str, Any]:
        api_mode = str(meta.get("api_mode") or "html")
        page_size = int(meta.get("page_size") or 20)
        offset = (page_num - 1) * page_size
        p_max_val = meta.get("p_max")
        total_val = meta.get("total_albums")
        ajax_headers = {
            **resolve_anti_hotlink_headers(entity_url, referer=entity_url),
            "X-Requested-With": "XMLHttpRequest",
            "Accept": "application/json, */*",
        }
        if api_mode == "search_api":
            search_api_path = str(meta.get("search_api_path") or "/search/srch.php").strip()
            sp_api = urlsplit(search_api_path)
            if (
                not search_api_path.startswith("/")
                or search_api_path.startswith("//")
                or "@" in search_api_path
                or any(ch.isspace() for ch in search_api_path)
                or sp_api.scheme
                or sp_api.netloc
            ):
                raise ValueError("invalid_search_api_path")
            qs = urlencode({
                "q": str(meta.get("query") or ""),
                "lang": str(meta.get("lang") or "en"),
                "limit": page_size,
                "offset": offset,
            })
            req_url = f"{base_url}{search_api_path}?{qs}"
        else:
            ent_parts = urlsplit(entity_url)
            ent_qs = [(k, v) for k, v in parse_qsl(ent_parts.query, keep_blank_values=False) if k.lower() not in ("limit", "offset")]
            ent_qs.extend([("limit", str(page_size)), ("offset", str(offset))])
            req_path = ent_parts.path.rstrip("/") + "/"
            req_url = urlunsplit((ent_parts.scheme, ent_parts.netloc, req_path, urlencode(ent_qs), ""))

        safety.assert_url_allowed(req_url, source_id=descriptor.id, allow_safe_asset_rescue=True)
        api_resp = await client.get(req_url, headers=ajax_headers)
        api_resp.raise_for_status()
        rows = api_resp.json()
        if not isinstance(rows, list):
            raise ValueError("invalid_catalog_json")
        items_json = parse_catalog_api_rows(rows, descriptor)

        albums_j, gifs_j, _ = _build_records(items_json, entity_name, entity_url)
        has_more_j = _has_more_json(page_num, len(items_json), offset, page_size, p_max_val, total_val)
        result_j: dict[str, Any] = {
            "source": descriptor.id,
            "source_url": entity_url,
            "name": entity_name,
            "avatarUrl": "",
            "entityKind": detect_catalog_entity_kind(entity_url, descriptor),
            "albums": albums_j,
            "gifs": gifs_j,
            "relatedEntities": [],
            "page": page_num,
            "hasMore": has_more_j,
            "nextPage": page_num + 1 if has_more_j else None,
            "nextPageUrl": None,
        }
        if isinstance(total_val, int) and total_val > 0:
            result_j["totalAlbums"] = total_val
        return result_j

    # Stateless-safe AJAX/JSON pagination for page >= 2 (no nextPageUrl)
    if page > 1 and not page_url:
        cached_meta = _get_pagination_cache(canonical_url)
        if cached_meta is None:
            # Cache miss (e.g., server restart or stale connectors.local.json): inspect page 1 once
            try:
                p1_resp = await client.get(canonical_url, headers=headers)
                if p1_resp.status_code == 200 and p1_resp.text:
                    p1_final = str(p1_resp.url or canonical_url)
                    p1_tree = LexborHTMLParser(p1_resp.text)
                    p1_total = _extract_catalog_total_count(p1_resp.text, p1_tree)
                    p1_meta = _extract_catalog_ajax_meta(p1_resp.text, descriptor, total_albums=p1_total)
                    h1_p1 = p1_tree.css_first("h1") or p1_tree.css_first("title")
                    p1_name = (name_hint or (h1_p1.text(separator=" ", strip=True) if h1_p1 is not None else "") or humanize_slug_title(p1_final, descriptor.display_name)).strip()
                    p1_meta["name"] = p1_name
                    p1_meta["final_url"] = p1_final
                    _put_pagination_cache(canonical_url, p1_meta)
                    _put_pagination_cache(p1_final, p1_meta)
                    cached_meta = p1_meta
            except Exception:
                cached_meta = None
        if cached_meta and str(cached_meta.get("api_mode") or "html") in ("search_api", "offset_json"):
            ent_url = str(cached_meta.get("final_url") or canonical_url)
            ent_name = (name_hint or str(cached_meta.get("name") or "") or humanize_slug_title(ent_url, descriptor.display_name)).strip()
            return await _fetch_ajax_page(cached_meta, page, ent_url, ent_name)

    clean_path = canonical_path
    if page > 1 and not re.search(rf"/(?:page/)?{page}/?$", clean_path):
        paged_tpl = str(descriptor.browse.get("pagedPathTemplate") or "")
        if re.search(r"/page/\d+/?$", clean_path):
            clean_path = re.sub(r"/page/\d+/?$", f"/page/{page}/", clean_path)
        elif paged_tpl and "{page}" in paged_tpl:
            suffix = paged_tpl.format(page=page)
            if not suffix.startswith("/"):
                suffix = "/" + suffix
            clean_path = f"{clean_path.rstrip('/')}{suffix}"
        else:
            clean_path = f"{clean_path}{page}/"
    target_url = page_url or urlunsplit((parsed_in.scheme, parsed_in.netloc, clean_path, parsed_in.query, ""))
    safety.assert_url_allowed(target_url, source_id=descriptor.id, allow_safe_asset_rescue=True)
    resp = await client.get(target_url, headers=headers)
    resp.raise_for_status()
    final_url = str(resp.url or target_url)
    html = resp.text or ""
    tree = LexborHTMLParser(html)

    h1 = tree.css_first("h1") or tree.css_first("title")
    name = (name_hint or (h1.text(separator=" ", strip=True) if h1 is not None else "") or humanize_slug_title(final_url, descriptor.display_name)).strip()
    avatar_sel = str(descriptor.selectors.get("avatar") or ".model-info img, .channel-info img, .pornstar-info img, img.avatar")
    av_node = tree.css_first(avatar_sel)
    avatar_url = _pick_img_thumb(final_url, av_node.attributes) if av_node is not None else ""

    items, has_next = parse_catalog_html_items(html, descriptor, base_url=final_url, current_page=page)
    total_albums: int | None = None
    ajax_meta: dict[str, Any] = {"api_mode": "html"}
    if page == 1:
        total_albums = _extract_catalog_total_count(html, tree)
        ajax_meta = _extract_catalog_ajax_meta(html, descriptor, total_albums=total_albums)
        ajax_meta["name"] = name
        ajax_meta["final_url"] = final_url
        _put_pagination_cache(canonical_url, ajax_meta)
        _put_pagination_cache(final_url, ajax_meta)
        api_mode = str(ajax_meta.get("api_mode") or "html")
        if api_mode != "html":
            p_max_val = ajax_meta.get("p_max")
            page_size = int(ajax_meta.get("page_size") or 20)
            has_next = _has_more_json(page, len(items), 0, page_size, p_max_val, total_albums)
        else:
            # Classic HTML pagination: keep optional page-1 searchApiPath supplement (with unquoted query)
            search_api_path = str(ajax_meta.get("search_api_path") or "")
            raw_q = str(ajax_meta.get("query") or "").strip()
            if search_api_path and raw_q:
                try:
                    qs = urlencode({
                        "q": raw_q,
                        "lang": str(ajax_meta.get("lang") or "en"),
                        "offset": "0",
                        "limit": str(int(ajax_meta.get("page_size") or 24)),
                    })
                    srch_res = await client.get(f"{base_url}{search_api_path}?{qs}", headers=headers)
                    if srch_res.status_code == 200:
                        rows = srch_res.json()
                        extra = parse_catalog_api_rows(rows if isinstance(rows, list) else [], descriptor)
                        seen_u = {it["albumUrl"] for it in items}
                        for it in extra:
                            if it["albumUrl"] not in seen_u:
                                seen_u.add(it["albumUrl"])
                                items.append(it)
                except Exception:
                    pass

    albums, gifs, first_thumb = _build_records(items, name, final_url)
    if page == 1 and not avatar_url and first_thumb:
        avatar_url = first_thumb

    meta = extract_gallery_entity_metadata(
        html,
        final_url,
        descriptor,
        extra_meta_selectors=".model-info a[href], .channel-info a[href], .pornstar-info a[href], .artist-info a[href], .tags a[href], .related-tags a[href]",
    )
    related_entities = [
        ent for ent in (meta.get("artists", []) + meta.get("channels", []) + meta.get("tagEntities", []))
        if isinstance(ent, dict) and ent.get("url") and ent["url"].rstrip("/") != final_url.rstrip("/")
    ]
    entity_kind = detect_catalog_entity_kind(final_url, descriptor)

    next_page_url: str | None = None
    if str(ajax_meta.get("api_mode") or "html") == "html":
        for pg_a in tree.css(".pagination a[href], .pager a[href], .nav-links a[href], a[rel='next']"):
            txt = (pg_a.text(strip=True) or "").lower()
            cand_href = _abs_http_url(final_url, pg_a.attributes.get("href"))
            if not cand_href:
                continue
            if "next" in txt or pg_a.attributes.get("rel") == "next":
                next_page_url = cand_href
                has_next = True
                break
            if txt.isdigit() and int(txt) == page + 1 and not next_page_url:
                next_page_url = cand_href
                has_next = True
                continue
            m_pg = _PAGE_NUM_RE.search(urlsplit(cand_href).path)
            if m_pg and int(m_pg.group(1)) == page + 1 and not next_page_url:
                next_page_url = cand_href
                has_next = True

    out: dict[str, Any] = {
        "source": descriptor.id,
        "source_url": final_url,
        "name": name,
        "avatarUrl": avatar_url,
        "entityKind": entity_kind,
        "albums": albums,
        "gifs": gifs,
        "relatedEntities": related_entities[:24],
        "page": page,
        "hasMore": has_next,
        "nextPage": page + 1 if has_next else None,
        "nextPageUrl": next_page_url,
    }
    if isinstance(total_albums, int) and total_albums > 0:
        out["totalAlbums"] = total_albums
    return out


def clear_gallery_detail_cache() -> None:
    _GALLERY_DETAIL_CACHE.clear()
    _CATALOG_PAGINATION_CACHE.clear()


async def read_catalog_gallery_detail(
    client: httpx.AsyncClient,
    descriptor: CatalogDescriptor,
    gallery_url: str,
) -> dict[str, Any]:
    """Fetch a complete in-app gallery page: full-res photos, artists, channels, tags, and related galleries."""
    from .profile_hub_workers import parse_album_page_lexbor

    target = (gallery_url or "").strip()
    safety = get_content_safety_service()
    safety.assert_source_allowed(descriptor.id, domains=tuple(descriptor.domains))
    safety.assert_url_allowed(target, source_id=descriptor.id, allow_safe_asset_rescue=True)
    now = time.monotonic()
    cache_key = f"{int(safety.is_enabled())}:{safety.get_revision()}::{target}"
    cached = _GALLERY_DETAIL_CACHE.get(cache_key)
    if cached and cached[0] > now:
        _GALLERY_DETAIL_CACHE.move_to_end(cache_key)
        return cached[1]

    base_url = descriptor.effective_base_url()
    headers = resolve_anti_hotlink_headers(target, referer=base_url)
    resp = await client.get(target, headers=headers)
    resp.raise_for_status()
    final_url = str(resp.url or target)
    html = resp.text or ""

    album_parsed = parse_album_page_lexbor(html, final_url)
    photos = album_parsed.get("photos") or []
    meta = extract_gallery_entity_metadata(html, final_url, descriptor)
    if not photos and meta.get("photoItems"):
        photos = [
            {
                "id": item.get("id") or f"photo-{hashlib.sha256(str(item.get('url') or '').encode()).hexdigest()[:16]}",
                "title": "",
                "url": item.get("url") or "",
                "originalUrl": item.get("url") or "",
                "thumbnailUrl": item.get("thumbnailUrl") or item.get("url") or "",
                "pageUrl": item.get("pageUrl") or final_url,
                "sourcePage": item.get("sourcePage") or final_url,
                "type": "photo",
                "isResolvedOriginal": bool(item.get("isResolvedOriginal", True)),
            }
            for item in meta["photoItems"]
            if isinstance(item, dict) and item.get("url")
        ]
    elif photos:
        meta_full_by_stripped: dict[str, str] = {}
        for item in meta.get("photoItems") or []:
            if isinstance(item, dict) and item.get("url"):
                full_u = str(item["url"])
                meta_full_by_stripped[_strip_wp_resize_suffix(full_u)] = full_u
                if item.get("thumbnailUrl"):
                    meta_full_by_stripped[_strip_wp_resize_suffix(str(item["thumbnailUrl"]))] = full_u
        upgraded_photos: list[dict[str, Any]] = []
        for photo in photos:
            if not isinstance(photo, dict):
                upgraded_photos.append(photo)
                continue
            updated: dict[str, Any] | None = None
            for field in ("originalUrl", "url"):
                val = photo.get(field)
                if isinstance(val, str) and val:
                    stripped = _strip_wp_resize_suffix(val)
                    if stripped != val:
                        target_u = meta_full_by_stripped.get(stripped, stripped)
                        if updated is None:
                            updated = dict(photo)
                        updated[field] = target_u
            upgraded_photos.append(updated if updated is not None else photo)
        photos = upgraded_photos

    # Fetch related galleries via searchApiPath or primary artist/category page (generic, zero site literals)
    related_galleries: list[dict[str, Any]] = []
    norm_self = final_url.rstrip("/").lower()
    try:
        search_api_path = str(descriptor.browse.get("searchApiPath") or "")
        artists_list = meta.get("artists") or []
        tag_entities = meta.get("tagEntities") or []
        if search_api_path:
            seed_q = (artists_list[0]["name"] if artists_list else (tag_entities[0]["name"] if tag_entities else ""))
            if seed_q:
                qs = urlencode({"q": seed_q, "lang": "en", "offset": 0, "limit": 16})
                r_rel = await client.get(f"{base_url}{search_api_path}?{qs}", headers=headers)
                if r_rel.status_code == 200:
                    rows = r_rel.json()
                    for item in parse_catalog_api_rows(rows if isinstance(rows, list) else [], descriptor):
                        if (item.get("albumUrl") or "").rstrip("/").lower() == norm_self:
                            continue
                        related_galleries.append(item)
                        if len(related_galleries) >= 12:
                            break
        else:
            seed_url = (artists_list[0]["url"] if artists_list else (tag_entities[0]["url"] if tag_entities else ""))
            if seed_url:
                r_rel = await client.get(seed_url, headers=headers)
                if r_rel.status_code == 200:
                    rel_items, _ = parse_catalog_html_items(r_rel.text or "", descriptor, base_url=str(r_rel.url or seed_url))
                    for item in rel_items:
                        if (item.get("albumUrl") or "").rstrip("/").lower() == norm_self:
                            continue
                        related_galleries.append(item)
                        if len(related_galleries) >= 12:
                            break
    except Exception:
        related_galleries = []

    payload = {
        "ok": True,
        "source": descriptor.id,
        "sourceName": descriptor.display_name,
        "galleryUrl": final_url,
        "title": meta.get("title") or humanize_slug_title(final_url, descriptor.display_name),
        "author": meta.get("author") or descriptor.display_name,
        "authorUrl": meta.get("authorUrl") or "",
        "artists": meta.get("artists") or [],
        "channels": meta.get("channels") or [],
        "tags": meta.get("tags") or [],
        "tagEntities": meta.get("tagEntities") or [],
        "photos": photos,
        "count": len(photos),
        "relatedGalleries": related_galleries,
    }
    if photos:
        _GALLERY_DETAIL_CACHE[target] = (now + _GALLERY_DETAIL_CACHE_TTL_S, payload)
        _GALLERY_DETAIL_CACHE.move_to_end(target)
        while len(_GALLERY_DETAIL_CACHE) > _GALLERY_DETAIL_CACHE_MAX:
            _GALLERY_DETAIL_CACHE.popitem(last=False)
    return payload
