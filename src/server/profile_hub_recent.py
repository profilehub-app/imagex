"""Bounded recent-publications reads, separate from deep profile discovery.

Never follows catalog pagination, starts metadata prefetch, or writes storage.
An unordered profile showcase is not accepted as evidence of recent uploads.
"""
from __future__ import annotations

import asyncio
import json
import logging
from datetime import datetime, timezone
import re
from typing import Any
from urllib.parse import urljoin, urlsplit, urlunsplit, unquote, urlencode
from src.server.connector_registry import native_adapter_matches, native_adapter_for_url

import httpx
import httpcore
from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from selectolax.lexbor import LexborHTMLParser

from .connector_registry import (
    CatalogDescriptor,
    ForumDescriptor,
    VideoPortalDescriptor,
    find_connector_for_url,
)
from .forum_board_engine import _abs_board_url, parse_board_threads, parse_forum_thread_page
from .gallery_catalog_engine import detect_catalog_entity_kind, read_catalog_entity_profile
from .video_portal_engine import (
    allows_portal_profile_path,
    build_portal_entity_page_url,
    detect_portal_entity_kind,
    extract_portal_max_page,
    normalize_portal_entity_base_url,
    parse_portal_albums,
    parse_portal_playlists,
    parse_portal_profile_root,
    parse_portal_video_cards,
    parse_portal_video_json_items,
)
from .original_image_resolver import is_placeholder_media_url
from .profile_directory_manifest import ADAPTERS
from .profile_directory_transport import DEFAULT_TRANSPORT_HEADERS, MAX_REDIRECTS, REQUEST_TIMEOUT, DirectoryFetchError, _read_bounded_listing
from .profile_hub_execution import https_url
from .profile_hub_execution_runtime import PublicHTTPSHttpxTransport
from .profile_hub_manifest import parse_profile_page
from .profile_hub_pagination import (
    collect_cursor_stream,
    collect_youtube_continuation_stream,
    collect_paginated_section,
    discover_profile_section_urls,
)
from .profile_hub_workers import (is_youtube_channel_url, normalize_youtube_channel_base_url,
    extract_portal_grid_albums_lexbor, extract_portal_grid_playlists_lexbor, extract_portal_grid_videos_lexbor,
    extract_portal_tube_albums_lexbor, extract_portal_tube_gifs_lexbor, extract_portal_tube_playlists_lexbor,
    extract_portal_tube_max_video_page, extract_portal_tube_videos_lexbor,
    extract_portal_state_max_video_page, extract_portal_state_videos_lexbor,
    extract_youtube_albums_lexbor, extract_youtube_playlists_lexbor, extract_youtube_videos_lexbor,
    http_url as _lexbor_http_url, image_url as _lexbor_image_url, parse_album_page_lexbor,
    normalize_portal_tube_profile_base_url, normalize_portal_state_profile_base_url)
from .profile_hub_workers import _extract_window_initials, _extract_yt_initial_data
from .profile_hub_publication_dates import enrich_publication_dates, enrich_portal_tube_publication_dates
from .content_safety_service import SafeModeBlockedError, get_content_safety_service

logger = logging.getLogger(__name__)

router = APIRouter()
from .profile_hub_gifs import router as gif_router
router.include_router(gif_router)


class RecentProfileRequest(BaseModel):
    url: str
    expected_name: str | None = None
    known_video_urls: list[str] = Field(default_factory=list)
    known_media_urls: list[str] = Field(default_factory=list)
    page: int = 1
    sort: str | None = None


_PORTAL_GRID_HOSTS = frozenset({'portal-grid.example', 'www.portal-grid.example'})
_PORTAL_GRID_USER_PROFILE_PATH = re.compile(r'/(?:profile|channel)/[A-Za-z0-9_-]+/?\Z')
_PORTAL_TUBE_PROFILE_PATH = re.compile(
    r'/(?:pornstar|model|channels|users)/[A-Za-z0-9_-]+(?:/(?:videos|photos|playlists|gifs|about|stream))?/?\Z',
    re.I,
)


def _is_portal_grid_user_profile_url(url: str) -> bool:
    parts = urlsplit(url)
    host = (parts.hostname or '').lower()
    valid_host = native_adapter_matches("portal_grid", url) or host == 'portal-grid.example' or host.endswith('.portal-grid.example')
    return (
        parts.scheme == 'https'
        and valid_host
        and parts.port in (None, 443)
        and not parts.username
        and not parts.password
        and not parts.query
        and not parts.fragment
        and bool(_PORTAL_GRID_USER_PROFILE_PATH.fullmatch(parts.path))
    )


def _is_portal_tube_profile_route(url: str) -> bool:
    parts = urlsplit(url)
    host = (parts.hostname or '').lower()
    valid_host = native_adapter_matches("portal_tube", url) or host == 'portal-tube.example' or host.endswith('.portal-tube.example')
    return (
        parts.scheme == 'https'
        and valid_host
        and parts.port in (None, 443)
        and not parts.username
        and not parts.password
        and not parts.fragment
        and bool(_PORTAL_TUBE_PROFILE_PATH.fullmatch(parts.path))
    )


def _same_resource_url(left: str, right: str) -> bool:
    a, b = urlsplit(left), urlsplit(right)
    return (a.scheme, a.netloc, a.path.rstrip('/'), a.query) == (
        b.scheme, b.netloc, b.path.rstrip('/'), b.query
    )


def _detect_visual_entity_kind(url: str, conn: CatalogDescriptor | ForumDescriptor | VideoPortalDescriptor) -> str:
    path = (urlsplit(url).path or '/').lower()
    if isinstance(conn, VideoPortalDescriptor):
        return detect_portal_entity_kind(url, conn)
    if isinstance(conn, CatalogDescriptor):
        return detect_catalog_entity_kind(url, conn)
    if '/threads/' in path:
        return 'thread'
    if '/forums/' in path:
        return 'subforum'
    return 'creator'


class UnsupportedRecentSource(ValueError):
    pass


def recent_source(url):
    safe = https_url(url)
    if is_youtube_channel_url(safe):
        return 'youtube'
    if _is_portal_grid_user_profile_url(safe):
        return 'portal_grid'
    if _is_portal_tube_profile_route(safe):
        return 'portal_tube'
    adapter = native_adapter_for_url(safe)
    if adapter is not None and any(pattern.fullmatch(urlsplit(safe).path) for pattern in adapter.profile_paths):
        return adapter.id
    conn = find_connector_for_url(safe)
    if isinstance(conn, VideoPortalDescriptor):
        path = urlsplit(safe).path or '/'
        if allows_portal_profile_path(path, conn):
            return conn.id
    elif isinstance(conn, CatalogDescriptor):
        path = (urlsplit(safe).path or '/').lower()
        album_seg = str(conn.browse.get('albumPathSegment') or '').lower()
        if not any(path.startswith(bad) for bad in ('/search/', '/popular/', '/recent/', '/rating/', '/likes/', '/views/', '/page/')) and not (album_seg and album_seg in path):
            return conn.id
    elif isinstance(conn, ForumDescriptor):
        path = (urlsplit(safe).path or '/').lower()
        if any(seg in path for seg in ('/threads/', '/forums/', '/members/')):
            return conn.id
    try:
        from .profile_directory_manifest import recognize_profile_input
        adapter, kind = recognize_profile_input(safe)
        if kind == 'profile':
            return adapter.adapter_id
    except Exception:
        pass
    adapter = next((adapter for adapter in ADAPTERS if adapter.recognize(safe) == 'profile'), None)
    if adapter is None:
        raise UnsupportedRecentSource('Recent publication discovery is not installed for this source')
    return adapter.adapter_id


def recent_video_link(source_url, html, source):
    """Use source-declared links. Never execute onclick or guess sort queries."""
    if source == 'youtube':
        return normalize_youtube_channel_base_url(source_url)+'/videos'
    tree = LexborHTMLParser(html)
    base = urlsplit(source_url)
    base_path = base.path.rstrip('/').lower()
    prefix = base_path + '/'
    if source == 'portal_state':
        # This source publishes its sort links in window.initials, rather than
        # anchors. Follow the declared Newest destination within this profile;
        # never infer a sort URL from the slug or accept a global listing.
        def declared_latest(value):
            if isinstance(value, dict):
                if value.get('label') == 'Newest' and isinstance(value.get('url'), str):
                    yield value['url']
                for child in value.values():
                    yield from declared_latest(child)
            elif isinstance(value, list):
                for child in value:
                    yield from declared_latest(child)
        for href in declared_latest(_extract_window_initials(html)):
            target = urljoin(source_url, href)
            parts = urlsplit(target)
            cand_path = parts.path.rstrip('/').lower()
            if (parts.scheme == 'https' and parts.netloc.lower() == base.netloc.lower()
                    and (cand_path == base_path or cand_path.startswith(prefix))
                    and not parts.fragment and not parts.username and not parts.password):
                return target
    for anchor in tree.css('a[href]'):
        if not re.fullmatch(r'(?:\+\s*More\s+)?Most [Rr]ecent(?: Videos)?', anchor.text(separator=' ', strip=True)):
            continue
        href = anchor.attributes.get('href', '')
        if href == '#':
            # The PortalGrid source exposes the destination as a literal navigation
            # argument. Accept only that literal, not arbitrary JS expressions.
            match = re.fullmatch(r"\s*return EP\.page\.topBelNav\((['\"])(/[^'\"<>]*)\1\);?\s*", anchor.attributes.get('onclick', ''))
            href = match[2] if match else ''
        target = urljoin(source_url, href)
        parts = urlsplit(target)
        same_or_child = parts.path.rstrip('/').lower() == base_path or parts.path.rstrip('/').lower().startswith(prefix)
        if href and parts.scheme == 'https' and parts.netloc.lower() == base.netloc.lower() and same_or_child and not parts.fragment:
            return target
    return None


def profile_media_link(source_url, html, tab):
    """Read one literal child tab in this profile, never global media navigation."""
    base = urlsplit(source_url)
    child_path = base.path.rstrip('/')+'/'+tab
    for anchor in LexborHTMLParser(html).css('a[href]'):
        parts = urlsplit(urljoin(source_url, anchor.attributes['href']))
        if parts.scheme == 'https' and parts.netloc.lower() == base.netloc.lower() and parts.path.rstrip('/') == child_path and not parts.query:
            return urlunsplit(parts._replace(fragment=''))
    return None


def photo_source_identity(url, profile_url):
    """PortalGrid gallery/photo IDs are case-sensitive; slugs are presentation.

    Only recognize this adapter's paths on the already verified source host.
    Never apply trailing-slash/slug equivalence to arbitrary media URLs.
    """
    if not isinstance(url,str):
        return None
    parts, base = urlsplit(url), urlsplit(profile_url)
    if parts.scheme != 'https' or parts.netloc != base.netloc or parts.query or parts.fragment:
        return None
    match = re.fullmatch(r'/(gallery|photo)/([a-zA-Z0-9]+)(?:/[^?#]*)?',parts.path)
    return (match[1],match[2]) if match else None


async def read_recent_albums(root_url, root_html, source, client, known_media_urls=()):
    """Read only the source-declared first latest-photo page, without per-album IO.

    Listing order proves which page was selected, not an individual publication
    date. Gallery creation/last-update semantics remain unknown when absent.
    """
    if source != 'portal_grid':
        return None
    tab = profile_media_link(root_url, root_html, 'photos') or profile_media_link(root_url, root_html, 'uploaded-pics')
    if not tab:
        return None
    tab_url, tab_html = await fetch_recent_html(tab, source, client)
    latest = recent_video_link(tab_url, tab_html, source)
    if not latest:
        raise ValueError('Source recent-photo order is not verified')
    if _same_resource_url(latest, tab_url):
        selected, body = tab_url, tab_html
    else:
        selected, body = await fetch_recent_html(latest, source, client)
    # A successful arbitrary/empty HTML response must not become an empty
    # verified collection. The native photos grid is also present when empty.
    grid = LexborHTMLParser(body).css_first('.photosgrid')
    if grid is None:
        raise ValueError('Source latest-photo listing could not be verified')
    # The shared parser also supports standalone gallery cards elsewhere in a
    # document. Limit this read to the profile grid, excluding recommendations.
    parsed_cards, parsed_raw = extract_portal_grid_albums_lexbor(selected, grid.html)
    cards, raw, seen = [], [], set()
    aliases = {}
    for url in known_media_urls:
        identity = photo_source_identity(url,root_url)
        if identity:
            aliases.setdefault(identity,[]).append(url)
    for card, item in zip(parsed_cards, parsed_raw):
        if card['url'] in seen:
            continue
        seen.add(card['url'])
        card.update(sourcePage=selected, dateKind='unknown',
                    source_aliases=aliases.get(photo_source_identity(card['url'],root_url),[]))
        cards.append(card)
        raw.append(item)
    return {'page_url':selected, 'items':cards, 'raw_items':raw,
            'loaded_count':len(cards), 'page_complete':True, 'catalog_complete':False,
            'order':'source_latest', 'date_kind':'unknown'}


async def read_portal_tube_media(root_url, root_html, client):
    """Read declared profile collections, without claiming upload chronology.

    Public uploads and GIFs from this profile's videos have different source
    associations. Neither the global GIF menu nor search results belong here.
    Each declared collection is one bounded page, never a catalog crawl.
    """
    result = {'albums':[], 'gifs':[], 'raw_albums':[], 'raw_gifs':[], 'pages':{}, 'reported_totals':{}, 'errors':[]}
    for kind, tab_name, collections, selector, parser in (
        ('albums','photos',('public',),'.photosPage > ul#moreData.photosAlbumsListing',extract_portal_tube_albums_lexbor),
        ('gifs','gifs',('public','video'),'.gifsWrapperProfile > ul#moreData.gifs',extract_portal_tube_gifs_lexbor),
    ):
        tab = profile_media_link(root_url,root_html,tab_name)
        if not tab:
            continue
        seen = set()
        collection_reported_total = 0
        try:
            tab_url, tab_html = await fetch_recent_html(tab,'portal_tube',client)
        except (ValueError, httpx.HTTPError, httpcore.NetworkError, httpcore.ProtocolError,
                httpcore.TimeoutException, DirectoryFetchError, OSError, TimeoutError):
            result['errors'].append(kind)
            continue
        for collection in collections:
            target = profile_media_link(tab_url,tab_html,collection)
            if not target:
                continue
            try:
                selected, body = await fetch_recent_html(target,'portal_tube',client)
                parsed_body = LexborHTMLParser(body)
                scope = parsed_body.css_first(selector) or parsed_body.css_first('#profileContent ul#moreData')
                if scope is None:
                    raise ValueError('Source media collection could not be verified')
                for counter_node in parsed_body.css('.showingInfo, .showingCounter'):
                    m_cnt = re.search(
                        r'\b\d+\s*-\s*\d+\s*(?:of|de|von|sur|/)\s*([0-9][0-9,.\s]*)',
                        counter_node.text(separator=' ', strip=True),
                        re.I,
                    )
                    if m_cnt:
                        try:
                            collection_reported_total += int(re.sub(r'[^\d]', '', m_cnt.group(1)))
                            break
                        except ValueError:
                            pass
                cards, raw = parser(selected,scope.html)
                page_count = 0
                page_seen = set()
                for card, item in zip(cards,raw):
                    url = card.get('pageUrl') or card.get('url')
                    if not url or url in page_seen:
                        continue
                    page_seen.add(url)
                    page_count += 1
                    if url in seen:
                        continue
                    seen.add(url)
                    association = 'profile_videos' if collection == 'video' else 'profile_uploads'
                    card.update(sourcePage=selected,dateKind='unknown',sourceAssociation=association)
                    if kind == 'gifs':
                        # Stable source lookup survives cache reload and CDN expiry.
                        card['streamResolverUrl'] = '/api/profile-hub/gif-stream?'+urlencode({'url':url})
                    item['provenance']={'page_url':selected,'evidence':'declared profile collection',
                                        'ownership':'unverified','association':association}
                    result[kind].append(card)
                    result['raw_'+kind].append(item)
                result['pages'].setdefault(kind,[]).append({'page_url':selected,'loaded_count':page_count,
                    'page_complete':True,'catalog_complete':False,'order':'source_listing','date_kind':'unknown',
                    'association':'profile_videos' if collection == 'video' else 'profile_uploads'})
            except (ValueError, httpx.HTTPError, httpcore.NetworkError, httpcore.ProtocolError,
                    httpcore.TimeoutException, DirectoryFetchError, OSError, TimeoutError):
                if kind not in result['errors']:
                    result['errors'].append(kind)
        if collection_reported_total > 0:
            result['reported_totals'][kind] = max(collection_reported_total, len(result[kind]))
    return result


def performer_slug(name):
    return re.sub(r'[^\w]+', '-', (name or '').strip().casefold()).strip('-')


def portal_grid_canonical_alias(original, target, expected_name):
    """Only a source-issued root alias for the same explicitly named performer.

    PortalGrid has changed opaque suffixes on existing performer URLs. Generic
    same-host redirects, nested listings and different names remain rejected.
    The returned document must additionally prove its canonical URL/name below.
    """
    name = performer_slug(expected_name)
    if not name or original.netloc != target.netloc or original.query or target.query:
        return False
    prefix = '/pornstar/'+name+'-'
    bare = '/pornstar/'+name
    paths = (unquote(original.path).rstrip('/').casefold(), unquote(target.path).rstrip('/').casefold())
    return all(
        path == bare or (path.startswith(prefix) and re.fullmatch(r'[a-z0-9]+', path[len(prefix):]))
        for path in paths
    )


async def fetch_recent_html(url, source, client, *, expected_name=None):
    original = urlsplit(https_url(url))
    context = (original.netloc, original.path.rstrip('/'), original.query)
    for _ in range(MAX_REDIRECTS+1):
        # The root was recognized by an installed adapter; child links were
        # extracted within that profile. Redirects cannot change their origin.
        current = urlsplit(https_url(url))
        alias = source == 'portal_grid' and portal_grid_canonical_alias(original, current, expected_name)
        ctx_path_low = context[1].lower()
        cur_path_low = current.path.rstrip('/').lower()
        same_host = current.netloc.lower().removeprefix('www.') == context[0].lower().removeprefix('www.')
        same_case_insensitive_account = (
            _is_account_profile_url(url)
            and same_host
            and current.query == context[2]
            and (cur_path_low == ctx_path_low or cur_path_low == ctx_path_low + '/1')
        )
        if (current.netloc, current.path.rstrip('/'), current.query) != context and not alias and not same_case_insensitive_account:
            raise ValueError('Source redirect changed profile or selected listing; canonical URL must be resolved first')
        async with client.stream('GET', url) as response:
            if response.status_code in (301,302,303,307,308):
                location = response.headers.get('location')
                if not location:
                    raise ValueError('Missing source redirect')
                url = https_url(urljoin(url, location))
                continue
            response.raise_for_status()
            if response.headers.get('content-type','').split(';',1)[0].strip().lower() not in ('text/html','application/xhtml+xml'):
                raise ValueError('Source did not return HTML')
            html = await _read_bounded_listing(response)
            if alias:
                tree = LexborHTMLParser(html)
                canonical = tree.css_first('link[rel="canonical"]')
                declared = urlsplit(urljoin(url, canonical.attributes.get('href',''))) if canonical else None
                root = parse_profile_page(url, html)
                if (not declared or (declared.netloc,declared.path.rstrip('/'),declared.query) !=
                    (current.netloc,current.path.rstrip('/'),current.query) or
                    performer_slug(root.get('name')) != performer_slug(expected_name)):
                    raise ValueError('Source canonical profile alias could not be verified')
            return url, html
    raise ValueError('Source redirect limit reached')


_DEFAULT_FETCH_RECENT_HTML = fetch_recent_html


async def _fetch_portal_tube_watch_html(watch_url, source, client):
    if fetch_recent_html is _DEFAULT_FETCH_RECENT_HTML:
        from .profile_directory_transport import _fetch_public_httpx_listing
        from .profile_hub_comment_sources import html_comment_source
        watch_source = html_comment_source(watch_url)
        if watch_source is None:
            raise ValueError('Invalid watch source')
        return await _fetch_public_httpx_listing(watch_source, watch_url)
    return await fetch_recent_html(watch_url, source, client)


async def _fetch_declared_recent_target(source_url, html, source, client):
    target = recent_video_link(source_url, html, source)
    if not target:
        return None
    if _same_resource_url(target, source_url):
        return source_url, html
    return await fetch_recent_html(target, source, client)


async def _resolve_recent_videos_page(root_url, root_html, source, client):
    """Follow only source-declared profile tabs to the verified recent-videos page.

    Returns `(url, html)` — callers that need to know whether latest-sort was
    genuinely confirmed should inspect `_resolve_recent_videos_page_ex`.
    """
    target_url, target_html, _ = await _resolve_recent_videos_page_ex(root_url, root_html, source, client)
    return target_url, target_html


async def _resolve_recent_videos_page_ex(root_url, root_html, source, client):
    """Return `(url, html, sort_verified)` distinguishing verified-latest tabs from root fallback."""
    resolved = await _fetch_declared_recent_target(root_url, root_html, source, client)
    if resolved is not None:
        return resolved[0], resolved[1], True
    if source == 'portal_tube':
        videos_tab = profile_media_link(root_url, root_html, 'videos')
        if videos_tab:
            videos_url, videos_html = await fetch_recent_html(videos_tab, source, client)
            resolved = await _fetch_declared_recent_target(videos_url, videos_html, source, client)
            if resolved is not None:
                return resolved[0], resolved[1], True
            public_tab = profile_media_link(videos_url, videos_html, 'public')
            if public_tab:
                public_url, public_html = await fetch_recent_html(public_tab, source, client)
                resolved = await _fetch_declared_recent_target(public_url, public_html, source, client)
                if resolved is not None:
                    return resolved[0], resolved[1], True
    elif source == 'portal_grid':
        uploads_tab = profile_media_link(root_url, root_html, 'uploaded-videos')
        if uploads_tab:
            uploads_url, uploads_html = await fetch_recent_html(uploads_tab, source, client)
            resolved = await _fetch_declared_recent_target(uploads_url, uploads_html, source, client)
            if resolved is not None:
                return resolved[0], resolved[1], True

    # If root already renders recent/activity videos, preserve it instead of switching to a sub-tab.
    root_parsed = parse_profile_page(root_url, root_html)
    if root_parsed.get('canonical_videos'):
        return root_url, root_html, False

    # Generic fallback for profiles without a declared "Most recent" link
    # (e.g. user-account profiles with /videos/ tab or playlist-only profiles).
    section_urls = discover_profile_section_urls(root_url, root_html)
    video_tab_candidates = list(section_urls.get('videos', []))
    if not video_tab_candidates and _is_account_profile_url(root_url) and not section_urls.get('playlists'):
        video_tab_candidates = discover_profile_section_urls(
            root_url,
            root_html,
            fallback_suffixes={'videos': ('videos/',)},
        ).get('videos', [])
    for tab_url in video_tab_candidates:
        if _same_resource_url(tab_url, root_url):
            continue
        try:
            tab_final_url, tab_html = await fetch_recent_html(tab_url, source, client)
        except (ValueError, httpx.HTTPError, httpcore.NetworkError, httpcore.ProtocolError,
                httpcore.TimeoutException, DirectoryFetchError, OSError, TimeoutError):
            continue
        resolved = await _fetch_declared_recent_target(tab_final_url, tab_html, source, client)
        if resolved is not None:
            return resolved[0], resolved[1], True
        return tab_final_url, tab_html, False
    return root_url, root_html, False



_ACCOUNT_PROFILE_PREFIXES = ('/profile/', '/users/', '/user/', '/u/')


def _is_account_profile_url(url: str) -> bool:
    path = urlsplit(url).path.lower()
    return any(path.startswith(prefix) for prefix in _ACCOUNT_PROFILE_PREFIXES)


def _recent_fetch_adapter(source: str, client):
    async def _fetch(url: str) -> tuple[int, str, str]:
        try:
            final_url, body = await fetch_recent_html(url, source, client)
            return 200, final_url, body
        except httpx.HTTPStatusError as exc:
            status = getattr(exc.response, 'status_code', 0)
            if status == 404:
                return 404, url, ''
            raise
    return _fetch


_PLAYLIST_EXTRACTORS = {
    'portal_grid': lambda prof, page, html, av: extract_portal_grid_playlists_lexbor(prof, page, html, av)[:2],
    'portal_tube': lambda prof, _page, html, av: extract_portal_tube_playlists_lexbor(prof, html, av),
    'youtube': lambda prof, _page, html, av: extract_youtube_playlists_lexbor(prof, '', html, av)[:2],
}


async def read_recent_playlists(
    root_url: str,
    root_html: str,
    source: str,
    client,
    *,
    fallback_avatar: str = '',
    allow_fallback_tab: bool = False,
) -> dict:
    extractor = _PLAYLIST_EXTRACTORS.get(source)
    if extractor is None:
        return {'items': [], 'raw_items': [], 'loaded_count': 0, 'complete': True, 'had_source': False}

    can_items: list[dict] = []
    raw_items: list[dict] = []
    seen_keys: set[str] = set()

    def _merge(can_batch, raw_batch):
        for idx, c in enumerate(can_batch or []):
            key = c.get('url') or c.get('id') or ''
            if not key or key in seen_keys:
                continue
            seen_keys.add(key)
            can_items.append(c)
            if idx < len(raw_batch or []):
                raw_items.append(raw_batch[idx])

    root_can, root_raw = extractor(root_url, root_url, root_html, fallback_avatar)
    _merge(root_can, root_raw)

    section_urls = discover_profile_section_urls(root_url, root_html)
    tab_urls = [u for u in section_urls.get('playlists', []) if not _same_resource_url(u, root_url)]
    if not tab_urls and source == 'youtube':
        yt_pl_url = normalize_youtube_channel_base_url(root_url) + '/playlists'
        if not _same_resource_url(yt_pl_url, root_url):
            tab_urls = [yt_pl_url]
    if not tab_urls and allow_fallback_tab:
        fallback_sections = discover_profile_section_urls(
            root_url,
            root_html,
            fallback_suffixes={'playlists': ('playlists/',)},
        )
        tab_urls = [u for u in fallback_sections.get('playlists', []) if not _same_resource_url(u, root_url)]

    complete = True
    if tab_urls:
        batches, complete = await collect_paginated_section(
            client,
            tab_urls,
            extract_fn=lambda p_url, p_html: extractor(root_url, p_url, p_html, fallback_avatar),
            item_key_fn=lambda item: item.get('url') or item.get('id') or '',
            max_pages=15,
            fetch_fn=_recent_fetch_adapter(source, client),
        )
        for b_can, b_raw in batches:
            _merge(b_can, b_raw)
        if (not complete or not batches) and hasattr(client, 'get'):
            root_host = urlsplit(root_url).netloc.lower().removeprefix('www.')
            async def _safe_tab_fetch(url: str) -> tuple[int, str, str]:
                resp = await client.get(url, follow_redirects=True)
                final_u = str(resp.url)
                if urlsplit(final_u).netloc.lower().removeprefix('www.') != root_host:
                    return 404, url, ''
                return resp.status_code, final_u, resp.text if resp.status_code == 200 else ''
            fb_batches, fb_complete = await collect_paginated_section(
                client,
                tab_urls,
                extract_fn=lambda p_url, p_html: extractor(root_url, p_url, p_html, fallback_avatar),
                item_key_fn=lambda item: item.get('url') or item.get('id') or '',
                max_pages=15,
                fetch_fn=_safe_tab_fetch,
            )
            for b_can, b_raw in fb_batches:
                _merge(b_can, b_raw)
            if fb_batches:
                complete = fb_complete

    if source == 'portal_grid' and hasattr(client, 'get'):
        parts = urlsplit(root_url)
        slug_parts = [seg for seg in parts.path.strip('/').split('/') if seg]
        root_host = parts.netloc.lower().removeprefix('www.')
        extra_pl_targets: list[str] = []
        if len(can_items) <= len(root_can or []) and tab_urls:
            extra_pl_targets.extend(tab_urls)
        if len(slug_parts) >= 2 and slug_parts[0].lower() == 'profile':
            clean_slug = slug_parts[1].lower()
            extra_pl_targets.append(f"{parts.scheme}://{parts.netloc}/search-playlists/{clean_slug}/")
        if extra_pl_targets:
            if type(client) is httpx.AsyncClient:
                async with httpx.AsyncClient(timeout=20, follow_redirects=True, max_redirects=5, headers=DEFAULT_TRANSPORT_HEADERS) as pl_client:
                    async def _direct_pl_fetch(url: str) -> tuple[int, str, str]:
                        resp = await pl_client.get(url)
                        final_u = str(resp.url)
                        if urlsplit(final_u).netloc.lower().removeprefix('www.') != root_host:
                            return 404, url, ''
                        return resp.status_code, final_u, resp.text if resp.status_code == 200 else ''
                    sp_batches, sp_complete = await collect_paginated_section(
                        pl_client,
                        extra_pl_targets,
                        extract_fn=lambda p_url, p_html: extractor(root_url, p_url, p_html, fallback_avatar),
                        item_key_fn=lambda item: item.get('url') or item.get('id') or '',
                        max_pages=15,
                        fetch_fn=_direct_pl_fetch,
                    )
            else:
                async def _mock_pl_fetch(url: str) -> tuple[int, str, str]:
                    resp = await client.get(url, follow_redirects=True)
                    final_u = str(resp.url)
                    if urlsplit(final_u).netloc.lower().removeprefix('www.') != root_host:
                        return 404, url, ''
                    return resp.status_code, final_u, resp.text if resp.status_code == 200 else ''
                sp_batches, sp_complete = await collect_paginated_section(
                    client,
                    extra_pl_targets,
                    extract_fn=lambda p_url, p_html: extractor(root_url, p_url, p_html, fallback_avatar),
                    item_key_fn=lambda item: item.get('url') or item.get('id') or '',
                    max_pages=15,
                    fetch_fn=_mock_pl_fetch,
                )
            for b_can, b_raw in sp_batches:
                _merge(b_can, b_raw)
            if sp_batches:
                complete = sp_complete

    logger.info(
        'read_recent_playlists root=%s root_count=%d tab_urls=%s total=%d complete=%s',
        root_url,
        len(root_can or []),
        tab_urls,
        len(can_items),
        complete,
    )

    return {
        'items': can_items,
        'raw_items': raw_items,
        'loaded_count': len(can_items),
        'complete': complete,
        'had_source': bool(tab_urls or can_items),
    }


def _merge_root_identity(result: dict, root_url: str, root_html: str) -> dict:
    """Keep profile-root identity/hero metadata when recent videos live on a child tab."""
    root_result = parse_profile_page(root_url, root_html)
    for key in ('profile_key', 'source_url', 'name', 'description', 'cover_url'):
        if root_result.get(key):
            result[key] = root_result[key]
    root_pd = root_result.get('profile_data')
    if isinstance(root_pd, dict) and root_pd:
        target_pd = result.get('profile_data')
        merged_pd = dict(target_pd) if isinstance(target_pd, dict) else {}
        for key, value in root_pd.items():
            if value not in (None, '', {}, []):
                merged_pd[key] = value
        if (
            isinstance(root_pd.get('stats'), dict)
            and isinstance(target_pd, dict)
            and isinstance(target_pd.get('stats'), dict)
        ):
            stats = dict(target_pd['stats'])
            for stat_key, stat_val in root_pd['stats'].items():
                if isinstance(stat_val, int) and isinstance(stats.get(stat_key), int):
                    stats[stat_key] = max(stats[stat_key], stat_val)
                elif stat_val not in (None, '', 0) or stat_key not in stats:
                    stats[stat_key] = stat_val
            merged_pd['stats'] = stats
        result['profile_data'] = merged_pd
    return result


_PORTAL_MODERN_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)
_XV_PROF_CLICK_RE = re.compile(
    r"^/prof-video-click/[^/]+/[^/]+/([a-z0-9]+)/([^/?#]+)",
    re.IGNORECASE,
)
_XV_ENTITY_PREFIXES = ("/models/", "/pornstars/", "/profiles/", "/channels/", "/amateur-channels/")
_XV_RESERVED_SLUGS = frozenset({
    "new", "best", "verified", "tags", "tag", "categories", "category",
    "channels", "amateur-channels", "models", "pornstars", "profiles",
    "videos", "video", "search", "history", "favorites", "playlists",
    "account", "login", "signup", "embedframe", "prof-video-click",
    "lang", "about", "privacy", "terms", "contact", "c", "k",
})


def _is_pornhub_host(url: str, conn_id: str = "") -> bool:
    host = (urlsplit(url or "").hostname or "").lower()
    if host == "pornhub.com" or host.endswith(".pornhub.com"):
        return True
    return str(conn_id or "").lower().startswith("pornhub")


def _is_xvideos_host(url: str) -> bool:
    host = (urlsplit(url or "").hostname or "").lower()
    return host == "xvideos.com" or host.endswith(".xvideos.com")


def _build_pornhub_chronological_urls(final_base: str, final_clean_path: str) -> list[str]:
    base = final_base.rstrip("/")
    path_low = (final_clean_path or "").lower().rstrip("/")
    if path_low.startswith("/channels/"):
        return [f"{base}/videos?o=da", f"{base}/?o=da"]
    if path_low.startswith(("/model/", "/pornstar/", "/users/")):
        return [f"{base}/videos?o=cm", f"{base}/?o=cm"]
    return []


def _build_xvideos_json_candidates(
    entity_url: str,
    *,
    sort_mode: str = "new",
    page: int = 1,
) -> list[str]:
    if not _is_xvideos_host(entity_url):
        return []
    parts = urlsplit(entity_url.strip())
    if parts.scheme not in ("http", "https") or not parts.netloc:
        return []
    origin = urlunsplit((parts.scheme, parts.netloc, "", "", ""))
    clean_path = re.sub(
        r"/(?:videos|shorts|photos|galleries|playlists|about|newest|best)(?:/[^/?#]+){0,2}/?$",
        "",
        (parts.path or "").rstrip("/"),
        flags=re.I,
    )
    clean_path = re.sub(r"/\d+/?$", "", clean_path).rstrip("/")
    if not clean_path or clean_path == "/":
        return []
    xv_sort = "new" if sort_mode in ("new", "latest", "newest") else "best"
    page_zero = max(0, int(page) - 1)
    base = f"{origin}{clean_path}"
    low_path = clean_path.lower()
    if any(low_path.startswith(pref) for pref in _XV_ENTITY_PREFIXES):
        return [f"{base}/videos/{xv_sort}/{page_zero}"]
    segs = [s for s in clean_path.split("/") if s]
    if len(segs) == 1 and segs[0].lower() not in _XV_RESERVED_SLUGS:
        slug = segs[0]
        return [
            f"{base}/videos/{xv_sort}/{page_zero}",
            f"{origin}/channels/{slug}/videos/{xv_sort}/{page_zero}",
            f"{origin}/amateur-channels/{slug}/videos/{xv_sort}/{page_zero}",
        ]
    return []


def _normalize_xvideos_json_payload(payload: Any) -> dict[str, Any] | None:
    if not isinstance(payload, dict) or "videos" not in payload:
        return None
    raw_videos = payload.get("videos")
    rows: list[Any]
    if isinstance(raw_videos, list):
        rows = raw_videos
    elif isinstance(raw_videos, dict):
        keys = list(raw_videos.keys())
        if all(str(k).isdigit() for k in keys):
            rows = [raw_videos[k] for k in sorted(keys, key=lambda item: int(str(item)))]
        else:
            rows = list(raw_videos.values())
    else:
        return None

    normalized_rows: list[dict[str, Any]] = []
    for entry in rows:
        if not isinstance(entry, dict):
            continue
        item = dict(entry)
        raw_u = str(item.get("u") or "").strip()
        if raw_u:
            m_click = _XV_PROF_CLICK_RE.match(raw_u)
            if m_click:
                eid, slug = m_click.group(1), m_click.group(2)
                if not item.get("eid"):
                    item["eid"] = eid
                item["u"] = f"/video.{eid}/{slug}"
        normalized_rows.append(item)

    result = dict(payload)
    result["videos"] = normalized_rows
    return result


def _append_page_query_param(url: str, page_num: int) -> str:
    parts = urlsplit(url)
    from urllib.parse import parse_qsl
    params = [(k, v) for k, v in parse_qsl(parts.query, keep_blank_values=True) if k.lower() != "page"]
    params.append(("page", str(page_num)))
    return urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(params), ""))


async def _read_recent_video_portal(
    safe: str,
    conn: VideoPortalDescriptor,
    expected_name: str | None = None,
    *,
    page: int = 1,
    sort: str | None = None,
    skip_playlists: bool = False,
    on_profile=None,
) -> dict:
    """Fetch bounded recent videos, shorts, albums, playlists, and rich structured portal metadata."""
    page_num = max(1, int(page))
    if page_num == 1:
        _path_page_m = re.search(r"/(?:videos/)?(\d+)/?$", urlsplit(safe).path or "", re.I)
        if _path_page_m:
            _parsed_p = int(_path_page_m.group(1))
            if _parsed_p > 1:
                page_num = _parsed_p
    entity_base = normalize_portal_entity_base_url(safe, conn) or safe
    is_ph_conn = _is_pornhub_host(entity_base, conn.id)
    conn_hdrs = dict(conn.default_headers(entity_base))
    if is_ph_conn:
        conn_hdrs.pop("Origin", None)
        conn_hdrs.pop("Referer", None)
    headers = {
        **DEFAULT_TRANSPORT_HEADERS,
        "User-Agent": _PORTAL_MODERN_UA,
        **conn_hdrs,
    }
    sort_mode = (sort or "best").strip().lower()
    if sort_mode not in ("best", "new", "latest", "newest", "rating", "views", "length"):
        sort_mode = "best"
    elif sort_mode in ("latest", "newest"):
        sort_mode = "new"
    videos: list[dict] = []
    shorts: list[dict] = []
    albums: list[dict] = []
    playlists: list[dict] = []
    has_more = False
    next_page: int | None = None
    next_page_url: str | None = None
    total_videos_reported: int | None = None
    root_initials: dict = {}
    root_counters: dict = {}

    def _enrich_state_videos(items: list[dict], c_name: str, c_url: str, c_avatar: str) -> list[dict]:
        enriched: list[dict] = []
        for item in items:
            if not isinstance(item, dict):
                continue
            orig_u = item.get("originalUrl") or ""
            if not orig_u:
                continue
            entry = dict(item)
            entry.setdefault("streamUrl", "")
            entry.setdefault("creatorName", c_name)
            entry.setdefault("creatorUrl", c_url)
            entry.setdefault("creatorAvatar", c_avatar)
            enriched.append(entry)
        return enriched

    async def _fetch_portal_html(active_client: httpx.AsyncClient, target_url: str) -> httpx.Response:
        resp = await active_client.get(target_url)
        if is_ph_conn and resp.status_code == 200 and len(resp.text or "") < 4096:
            retry_hdrs = {
                "User-Agent": _PORTAL_MODERN_UA,
                "Accept": DEFAULT_TRANSPORT_HEADERS["Accept"],
                "Accept-Language": DEFAULT_TRANSPORT_HEADERS["Accept-Language"],
            }
            try:
                async with httpx.AsyncClient(
                    timeout=REQUEST_TIMEOUT,
                    follow_redirects=True,
                    headers=retry_hdrs,
                    transport=PublicHTTPSHttpxTransport(),
                ) as retry_client:
                    retry_resp = await retry_client.get(target_url)
                    if len(retry_resp.text or "") > len(resp.text or ""):
                        return retry_resp
            except Exception:
                pass
        return resp

    async with httpx.AsyncClient(
        timeout=REQUEST_TIMEOUT,
        follow_redirects=True,
        headers=headers,
        transport=PublicHTTPSHttpxTransport(),
    ) as client:
        root_resp = await _fetch_portal_html(client, entity_base)
        root_resp.raise_for_status()
        final_url = str(root_resp.url)
        root_html = root_resp.text or ""
        root_meta = parse_portal_profile_root(root_html, final_url, conn)
        root_initials = _extract_window_initials(root_html) or {}
        if isinstance(root_initials.get("counters"), dict):
            root_counters = root_initials["counters"]

        final_parsed = urlsplit(final_url)
        final_clean_path = re.sub(
            r"/(?:videos|shorts|photos|galleries|playlists|about|newest|best)(?:/\d+)?/?$",
            "",
            final_parsed.path.rstrip("/"),
            flags=re.I,
        )
        final_clean_path = re.sub(r"/\d+/?$", "", final_clean_path).rstrip("/") or "/"
        final_base = urlunsplit((final_parsed.scheme, final_parsed.netloc, final_clean_path, "", ""))

        disp_user = root_initials.get("displayUserModel") if isinstance(root_initials.get("displayUserModel"), dict) else {}
        ps_section = root_initials.get("pornstarSectionComponent") if isinstance(root_initials.get("pornstarSectionComponent"), dict) else {}
        pornstar_obj = ps_section.get("pornstar") if isinstance(ps_section.get("pornstar"), dict) else {}
        entity_kind = root_meta.get("entityKind") or detect_portal_entity_kind(entity_base, conn)
        ajax_base = root_meta.get("ajaxBaseUrl") or entity_base
        name = root_meta.get("name") or disp_user.get("name") or pornstar_obj.get("name") or expected_name or conn.display_name

        def _valid_avatar(raw_url: Any) -> str:
            u = str(raw_url or "").strip()
            if not u or "/images/gift/" in u.lower():
                return ""
            return u

        avatar_url = (
            _valid_avatar(disp_user.get("thumbURL"))
            or _valid_avatar(pornstar_obj.get("logoThumbUrl"))
            or _valid_avatar(pornstar_obj.get("imageThumbUrl"))
            or _valid_avatar(root_meta.get("avatarUrl"))
        )
        banner_url = _valid_avatar(root_meta.get("bannerUrl"))
        if not banner_url:
            _ps_img = _valid_avatar(pornstar_obj.get("imageThumbUrl"))
            if _ps_img and _ps_img != avatar_url:
                banner_url = _ps_img
        bio = root_meta.get("bio") or ""
        portal_info = dict(root_meta.get("portalInfo") or {})
        featured_performers = list(root_meta.get("featuredPerformers") or [])
        affiliated_channels = list(root_meta.get("affiliatedChannels") or [])
        interests = list(root_meta.get("interests") or [])
        if not interests:
            raw_interests_wrap = root_initials.get("interests") if isinstance(root_initials.get("interests"), dict) else {}
            raw_interests_list = raw_interests_wrap.get("interestsList") if isinstance(raw_interests_wrap.get("interestsList"), list) else []
            for item_i in raw_interests_list:
                if isinstance(item_i, dict) and item_i.get("name"):
                    interests.append({
                        "name": str(item_i["name"]).strip(),
                        "url": str(item_i.get("url") or "").strip(),
                        "kind": "tag",
                    })
        if not portal_info.get("website"):
            ws_comp = root_initials.get("websiteLinkComponent") if isinstance(root_initials.get("websiteLinkComponent"), dict) else {}
            ws_text = str(ws_comp.get("text") or "").strip()
            if ws_text.startswith(("http://", "https://")):
                portal_info["website"] = ws_text
        related_entities = list(root_meta.get("relatedEntities") or [])
        prof_cfg = conn.profile or {}

        if isinstance(root_counters.get("videos"), int) and root_counters["videos"] >= 0:
            total_videos_reported = max(total_videos_reported or 0, int(root_counters["videos"]))
        if isinstance(root_counters.get("moments"), int) and root_counters["moments"] > 0:
            portal_info.setdefault("totalShorts", int(root_counters["moments"]))
            portal_info.setdefault("hasShorts", True)

        json_loaded = False
        sort_verified = False
        shorts_sort_used = sort_mode
        if entity_kind in ("creator", "channel") and prof_cfg.get("videosJsonPathTemplate"):
            v_url = build_portal_entity_page_url(ajax_base, conn, sort=sort_mode, page=page_num, section="videos")
            try:
                v_resp = await client.get(v_url)
                if v_resp.status_code == 200:
                    v_data = v_resp.json()
                    if isinstance(v_data, dict):
                        videos = parse_portal_video_json_items(
                            v_data,
                            ajax_base,
                            conn,
                            creator_name=name,
                            creator_url=entity_base,
                            creator_avatar=avatar_url,
                        )
                        json_loaded = True
                        sort_verified = sort_mode == "new"
                        nb_tot = v_data.get(prof_cfg.get("totalVideosKey", "nb_videos"))
                        nb_per = v_data.get(prof_cfg.get("perPageKey", "nb_per_page")) or len(videos) or 36
                        if isinstance(nb_tot, (int, float)) and nb_tot >= 0:
                            total_videos_reported = int(nb_tot)
                            has_more = (page_num * int(nb_per)) < total_videos_reported
                        else:
                            has_more = bool(videos) and len(videos) >= int(nb_per)
            except Exception:
                json_loaded = False

        if not json_loaded and _is_xvideos_host(final_base or entity_base):
            xv_candidates = _build_xvideos_json_candidates(
                final_base or entity_base,
                sort_mode=sort_mode,
                page=page_num,
            )
            for xv_url in xv_candidates:
                try:
                    xv_resp = await client.get(xv_url, headers={"Accept": "application/json"})
                    if xv_resp.status_code == 200 and xv_resp.text.lstrip().startswith("{"):
                        norm_payload = _normalize_xvideos_json_payload(xv_resp.json())
                        if norm_payload is not None:
                            parsed_xv = parse_portal_video_json_items(
                                norm_payload,
                                final_base or ajax_base,
                                conn,
                                creator_name=name,
                                creator_url=entity_base,
                                creator_avatar=avatar_url,
                            )
                            if parsed_xv:
                                videos = parsed_xv
                                json_loaded = True
                                sort_verified = sort_mode == "new"
                                nb_tot = norm_payload.get(prof_cfg.get("totalVideosKey", "nb_videos"))
                                nb_per = norm_payload.get(prof_cfg.get("perPageKey", "nb_per_page")) or len(videos) or 36
                                if isinstance(nb_tot, (int, float)) and nb_tot >= 0:
                                    total_videos_reported = int(nb_tot)
                                    has_more = (page_num * int(nb_per)) < total_videos_reported
                                else:
                                    has_more = bool(videos) and len(videos) >= int(nb_per)
                                break
                except Exception:
                    continue

        if not json_loaded:
            uses_videos_subpath = False
            listing_base = final_base
            root_pag = root_initials.get("paginationComponent") if isinstance(root_initials.get("paginationComponent"), dict) else {}
            root_tpl = root_pag.get("pageLinkTemplate") if isinstance(root_pag.get("pageLinkTemplate"), str) else ""
            newest_sec = root_initials.get("newestVideoSectionComponent") if isinstance(root_initials.get("newestVideoSectionComponent"), dict) else {}
            newest_more_url = newest_sec.get("moreUrl") if isinstance(newest_sec.get("moreUrl"), str) and newest_sec.get("moreUrl").startswith(("http://", "https://")) else ""
            is_users_profile = bool(re.search(r"/users/[^/]+/?$", final_clean_path, re.I))
            is_ph = _is_pornhub_host(final_base or entity_base, conn.id)

            if page_num == 1:
                page_html = root_html
                page_final_url = final_url
                videos = parse_portal_video_cards(page_html, page_final_url, conn)
                if sort_mode == "new" and newest_more_url:
                    try:
                        n_resp = await client.get(newest_more_url)
                        if n_resp.status_code == 200 and n_resp.text:
                            page_html = n_resp.text
                            page_final_url = str(n_resp.url)
                            listing_base = newest_more_url.rstrip("/")
                            videos = parse_portal_video_cards(page_html, page_final_url, conn)
                            sort_verified = True
                    except Exception:
                        pass
                elif sort_mode == "new" and is_ph:
                    for ph_tab_url in _build_pornhub_chronological_urls(final_base, final_clean_path):
                        try:
                            ph_resp = await _fetch_portal_html(client, ph_tab_url)
                            if ph_resp.status_code == 200 and ph_resp.text:
                                ph_videos = parse_portal_video_cards(ph_resp.text, str(ph_resp.url), conn)
                                if ph_videos:
                                    page_html = ph_resp.text
                                    page_final_url = str(ph_resp.url)
                                    listing_base = ph_tab_url
                                    uses_videos_subpath = "/videos" in urlsplit(ph_tab_url).path.lower()
                                    videos = ph_videos
                                    sort_verified = True
                                    break
                        except Exception:
                            continue
                elif sort_mode == "new" and root_initials and not newest_more_url:
                    xh_fallback_url = ""
                    low_final_path = final_parsed.path.rstrip("/").lower()
                    if is_users_profile and not low_final_path.endswith("/videos"):
                        xh_fallback_url = f"{final_base.rstrip('/')}/videos"
                    elif re.search(r"/(?:pornstars|channels|creators)/[^/]+/?$", final_clean_path, re.I) and not low_final_path.endswith("/newest"):
                        xh_fallback_url = f"{final_base.rstrip('/')}/newest"
                    if xh_fallback_url:
                        try:
                            n_resp = await client.get(xh_fallback_url)
                            if n_resp.status_code == 200 and n_resp.text:
                                n_final_url = str(n_resp.url)
                                n_cards = parse_portal_video_cards(n_resp.text, n_final_url, conn)
                                n_state, _ = extract_portal_state_videos_lexbor(n_final_url, n_resp.text)
                                if n_cards or n_state:
                                    page_html = n_resp.text
                                    page_final_url = n_final_url
                                    listing_base = xh_fallback_url.rstrip("/")
                                    uses_videos_subpath = xh_fallback_url.rstrip("/").lower().endswith("/videos")
                                    videos = n_cards
                                    sort_verified = True
                        except Exception:
                            pass
                    elif low_final_path.endswith("/newest"):
                        n_state, _ = extract_portal_state_videos_lexbor(page_final_url, page_html)
                        if videos or n_state:
                            listing_base = page_final_url.rstrip("/")
                            sort_verified = True
                elif root_initials and (not videos or is_users_profile) and not final_parsed.path.rstrip("/").lower().endswith("/videos"):
                    v_tab_url = f"{final_base.rstrip('/')}/videos"
                    try:
                        v_tab_resp = await client.get(v_tab_url)
                        if v_tab_resp.status_code == 200 and v_tab_resp.text:
                            page_html = v_tab_resp.text
                            page_final_url = str(v_tab_resp.url)
                            uses_videos_subpath = True
                            listing_base = page_final_url.rstrip("/")
                            videos = parse_portal_video_cards(page_html, page_final_url, conn)
                    except Exception:
                        pass
            else:
                candidate_urls: list[str] = []
                if sort_mode == "new" and newest_more_url:
                    candidate_urls.append(f"{newest_more_url.rstrip('/')}/{page_num}")
                if is_users_profile:
                    candidate_urls.append(f"{final_base.rstrip('/')}/videos/{page_num}")
                if "{#}" in root_tpl:
                    candidate_urls.append(root_tpl.replace("{#}", str(page_num)))
                candidate_urls.append(
                    build_portal_entity_page_url(final_base, conn, sort=sort_mode, page=page_num, section="html_grid")
                )
                if not is_users_profile:
                    candidate_urls.append(f"{final_base.rstrip('/')}/videos/{page_num}")
                seen_cands: set[str] = set()
                g_resp = None
                chosen_url = ""
                for cand in candidate_urls:
                    if not cand or cand in seen_cands:
                        continue
                    seen_cands.add(cand)
                    try:
                        resp_try = await client.get(cand)
                        if resp_try.status_code == 200 and resp_try.text:
                            g_resp = resp_try
                            chosen_url = cand
                            break
                    except Exception:
                        continue
                if g_resp is None:
                    g_url = build_portal_entity_page_url(final_base, conn, sort=sort_mode, page=page_num, section="html_grid")
                    g_resp = await client.get(g_url)
                    g_resp.raise_for_status()
                    chosen_url = g_url
                page_html = g_resp.text or ""
                page_final_url = str(g_resp.url)
                if "/videos/" in chosen_url.lower() or "/videos/" in urlsplit(page_final_url).path.lower():
                    uses_videos_subpath = True
                    listing_base = re.sub(r"/\d+/?$", "", page_final_url.rstrip("/"))
                videos = parse_portal_video_cards(page_html, page_final_url, conn)

            page_initials = _extract_window_initials(page_html) or {}
            if page_initials:
                state_canon, _ = extract_portal_state_videos_lexbor(page_final_url, page_html)
                if state_canon:
                    state_enriched = _enrich_state_videos(state_canon, name, entity_base, avatar_url)
                    if not videos or len(state_enriched) >= len(videos):
                        seen_orig = {v.get("originalUrl") for v in state_enriched if v.get("originalUrl")}
                        for card_v in videos:
                            cu = card_v.get("originalUrl")
                            if cu and cu not in seen_orig:
                                seen_orig.add(cu)
                                state_enriched.append(card_v)
                        videos = state_enriched
                    else:
                        seen_orig = {v.get("originalUrl") for v in videos if v.get("originalUrl")}
                        for sv in state_enriched:
                            su = sv.get("originalUrl")
                            if su and su not in seen_orig:
                                seen_orig.add(su)
                                videos.append(sv)

            max_page = extract_portal_max_page(page_html, conn)
            has_next_hint = False
            if page_initials:
                max_page = max(max_page, extract_portal_state_max_video_page(page_html, total_videos=total_videos_reported))
                pag = page_initials.get("paginationComponent")
                if isinstance(pag, dict):
                    for pk in ("lastPageNumber", "maxPage", "pagesCount"):
                        pval = pag.get(pk)
                        if isinstance(pval, int) and pval >= 1:
                            max_page = max(max_page, pval)
                    if pag.get("next"):
                        has_next_hint = True
                    tpl_page = pag.get("pageLinkTemplate")
                    if isinstance(tpl_page, str) and "{#}" in tpl_page:
                        root_tpl = tpl_page
            has_more = bool(videos) and ((page_num < max_page) or has_next_hint)

            if has_more:
                next_page = page_num + 1
                if uses_videos_subpath:
                    if "?" in listing_base:
                        next_page_url = _append_page_query_param(listing_base, next_page)
                    else:
                        next_page_url = f"{listing_base.rstrip('/')}/{next_page}"
                elif sort_mode == "new" and newest_more_url:
                    next_page_url = f"{newest_more_url.rstrip('/')}/{next_page}"
                elif "{#}" in root_tpl:
                    next_page_url = root_tpl.replace("{#}", str(next_page))
                else:
                    next_page_url = build_portal_entity_page_url(final_base, conn, sort=sort_mode, page=next_page, section="html_grid")
        elif has_more:
            next_page = page_num + 1
            next_page_url = build_portal_entity_page_url(entity_base, conn, sort=sort_mode, page=next_page, section="html_grid")

        if page_num == 1 and entity_kind in ("creator", "channel"):
            if prof_cfg.get("shortsJsonPathTemplate") and portal_info.get("hasShorts", True):
                try:
                    sr = await client.get(build_portal_entity_page_url(ajax_base, conn, sort=sort_mode, page=1, section="shorts"))
                    if sr.status_code == 200 and sr.text.lstrip().startswith("{"):
                        shorts = parse_portal_video_json_items(sr.json(), ajax_base, conn, creator_name=name, creator_url=entity_base, creator_avatar=avatar_url)
                except Exception:
                    pass
            ap = str(prof_cfg.get("albumsPath") or "").strip()
            if ap:
                try:
                    ar = await client.get(ajax_base.rstrip("/") + ap)
                    if ar.status_code == 200:
                        albums = parse_portal_albums(ar.text, str(ar.url), conn)
                        for a in albums:
                            a.setdefault("url", a.get("originalUrl"))
                except Exception:
                    pass
            pp = str(prof_cfg.get("playlistsPath") or "").strip()
            if pp and not skip_playlists:
                try:
                    pr = await client.get(ajax_base.rstrip("/") + pp)
                    if pr.status_code == 200:
                        playlists = parse_portal_playlists(pr.text, str(pr.url), conn, fallback_avatar=avatar_url)
                        for pl in playlists:
                            pl.setdefault("url", pl.get("originalUrl"))
                except Exception:
                    pass

    handle = "@" + re.sub(r"[^a-zA-Z0-9_.-]+", "", urlsplit(entity_base).path.strip("/").split("/")[-1] or name.lower())
    reported_videos = max(
        int(total_videos_reported or 0),
        int(portal_info.get("totalFreeVideos") or 0),
        int(root_meta.get("topicTotalResults") or 0),
        len(videos),
    )
    stats: dict[str, Any] = {
        "videos": reported_videos,
        "albums": len(albums),
        "playlists": len(playlists),
    }
    if shorts or portal_info.get("totalShorts"):
        stats["shorts"] = max(int(portal_info.get("totalShorts") or 0), len(shorts))
        stats["gifs"] = stats["shorts"]
    _sub_count = root_meta.get("subscribersCount")
    _ps_sub_model = pornstar_obj.get("subscriptionModel") if isinstance(pornstar_obj.get("subscriptionModel"), dict) else {}
    if _sub_count is None:
        for _sub_cand in (pornstar_obj.get("subscribers"), _ps_sub_model.get("subscribers")):
            if isinstance(_sub_cand, int) and not isinstance(_sub_cand, bool) and _sub_cand >= 0:
                _sub_count = _sub_cand
                break
    if _sub_count is not None:
        stats["subscribers"] = _sub_count
    _views_count = root_meta.get("totalViewsCount")
    if _views_count is None and isinstance(pornstar_obj.get("viewsCount"), int) and pornstar_obj["viewsCount"] >= 0:
        _views_count = pornstar_obj["viewsCount"]
    if _views_count is not None:
        stats["views"] = _views_count
    if portal_info.get("ratingPercent"):
        stats["rating"] = portal_info["ratingPercent"]

    _about_me_obj = root_initials.get("profileEditableAboutMe") if isinstance(root_initials.get("profileEditableAboutMe"), dict) else {}
    _is_verified = bool(
        root_meta.get("verified", False)
        or pornstar_obj.get("verified", False)
        or pornstar_obj.get("isVerified", False)
        or _about_me_obj.get("mailVerified", False)
    )

    profile_data = {
        "name": name,
        "handle": handle,
        "url": entity_base,
        "profileUrl": entity_base,
        "site": conn.id,
        "source": conn.id,
        "entityKind": entity_kind,
        "verified": _is_verified,
        "avatarUrl": avatar_url,
        "bannerUrl": banner_url,
        "coverUrl": banner_url or avatar_url or (videos[0].get("thumbnailUrl") if videos else ""),
        "bio": bio,
        "bio_details": {"bio": bio, **portal_info} if (bio or portal_info) else {},
        "portalInfo": portal_info,
        "featuredPerformers": featured_performers,
        "affiliatedChannels": affiliated_channels,
        "interests": interests,
        "relatedEntities": related_entities,
        "stats": stats,
        "supportsSort": ["best", "latest"] if entity_kind in ("creator", "channel") else [],
        "activeSort": sort_mode if entity_kind in ("creator", "channel") else "default",
        "sortVerified": bool(sort_verified),
        "shortsSort": shorts_sort_used,
    }
    res_obj = {
        "success": True,
        "source": conn.id,
        "source_url": entity_base,
        "entityKind": entity_kind,
        "portalInfo": portal_info,
        "featuredPerformers": featured_performers,
        "affiliatedChannels": affiliated_channels,
        "interests": interests,
        "relatedEntities": related_entities,
        "page": page_num,
        "hasMore": has_more,
        "nextPage": next_page,
        "nextPageUrl": next_page_url,
        "profile_key": f"{conn.id}:{urlsplit(entity_base).path.strip('/')}",
        "name": name,
        "description": bio,
        "profile_data": profile_data,
        "supportsSort": profile_data["supportsSort"],
        "activeSort": profile_data["activeSort"],
        "sortVerified": bool(sort_verified),
        "shortsSort": shorts_sort_used,
        "canonical_videos": videos,
        "videos": {"status": "complete", "items": videos, "loaded_count": len(videos)},
        "canonical_shorts": shorts,
        "shorts": {"status": "complete", "items": shorts, "loaded_count": len(shorts)},
        "canonical_albums": albums,
        "albums": {"status": "complete", "items": albums, "loaded_count": len(albums)},
        "canonical_gifs": shorts,
        "gifs": {"status": "complete", "items": shorts, "loaded_count": len(shorts)},
        "canonical_playlists": playlists,
        "playlists": {"status": "complete", "items": playlists, "loaded_count": len(playlists)},
        "recent_capabilities": {
            "videos": "source_latest" if sort_verified else "source_listing",
            "shorts": "source_latest" if (shorts_sort_used == "new" and json_loaded) else "source_listing",
            "playlists": "source_listing",
            "albums": "source_listing",
        },
        "source_checked_at": datetime.now(timezone.utc).isoformat(),
        "discovery_errors": [],
        "partial_reason": None,
        "discovery_pending": False,
    }
    if on_profile is not None:
        await on_profile(dict(res_obj))
    return res_obj


async def _read_recent_visual_profile(
    safe: str,
    conn: CatalogDescriptor | ForumDescriptor | VideoPortalDescriptor,
    expected_name: str | None = None,
    *,
    page: int = 1,
    sort: str | None = None,
    skip_playlists: bool = False,
    on_profile=None,
) -> dict:
    """Fetch bounded recent galleries/threads/videos for configured connectors."""
    if isinstance(conn, VideoPortalDescriptor):
        return await _read_recent_video_portal(
            safe,
            conn,
            expected_name=expected_name,
            page=page,
            sort=sort,
            skip_playlists=skip_playlists,
            on_profile=on_profile,
        )
    source = conn.id
    entity_kind = _detect_visual_entity_kind(safe, conn)
    albums: list[dict] = []
    gifs: list[dict] = []
    related_entities: list[dict] = []
    seen_urls: set[str] = set()
    discovery_errors: list[str] = []
    partial_reason: str | None = None
    avatar_url = ''
    name = expected_name or ''
    bio = ''
    has_more = False
    next_page: int | None = None
    next_page_url: str | None = None
    total_albums: int | None = None

    def _add_album(entry: dict) -> None:
        u = entry.get('url') or ''
        if not u or u in seen_urls:
            return
        seen_urls.add(u)
        if entry.get('mediaType') == 'gif' or entry.get('type') == 'gif':
            gifs.append(entry)
        else:
            albums.append(entry)

    async with httpx.AsyncClient(
        timeout=REQUEST_TIMEOUT,
        follow_redirects=True,
        headers=DEFAULT_TRANSPORT_HEADERS,
        transport=PublicHTTPSHttpxTransport(),
    ) as client:
        if isinstance(conn, CatalogDescriptor):
            cat_prof = await read_catalog_entity_profile(
                client,
                conn,
                safe,
                page=max(1, page),
                name_hint=name,
            )
            name = cat_prof.get('name') or name or conn.display_name
            avatar_url = cat_prof.get('avatarUrl') or ''
            entity_kind = cat_prof.get('entityKind') or entity_kind
            related_entities = cat_prof.get('relatedEntities') or []
            has_more = bool(cat_prof.get('hasMore'))
            next_page = cat_prof.get('nextPage')
            next_page_url = cat_prof.get('nextPageUrl')
            raw_total = cat_prof.get('totalAlbums')
            if isinstance(raw_total, int) and raw_total > 0:
                total_albums = raw_total
            safe = cat_prof.get('source_url') or safe
            for a in cat_prof.get('albums') or []:
                _add_album(a)
            for g in cat_prof.get('gifs') or []:
                _add_album(g)
        else:
            target_url = safe
            if entity_kind == 'thread' and page > 1 and not re.search(r'/page\d+$', urlsplit(safe).path, re.I):
                base_path = re.sub(r'/page\d+$', '', urlsplit(safe).path.rstrip('/'))
                p_sp = urlsplit(safe)
                target_url = urlunsplit((p_sp.scheme, p_sp.netloc, f"{base_path}/page{page}", '', ''))
            resp = await client.get(target_url)
            resp.raise_for_status()
            final_url = str(resp.url)
            html = resp.text or ''
            tree = LexborHTMLParser(html)

            if not name:
                h1 = tree.css_first('h1, span.threadtitle, .forumhead h1, title')
                if h1 is not None:
                    name = h1.text(separator=' ', strip=True)
            if not name:
                slug = urlsplit(final_url).path.strip('/').split('/')[-1]
                name = re.sub(r'[-_]+', ' ', slug).strip().title() or conn.display_name

            av_node = tree.css_first('.avatarcontainer img, .userinfo img, img.avatar')
            if av_node is not None:
                avatar_url = _abs_board_url(final_url, av_node.attributes.get('src') or av_node.attributes.get('data-src') or '') or ''

            if entity_kind == 'thread':
                parsed = parse_forum_thread_page(html, final_url, conn)
                total_pages = int(parsed.get('totalPages') or 1)
                target_thread_url = final_url
                if page == 1 and total_pages > 1 and int(parsed.get('currentPage') or 1) < total_pages:
                    p_split = urlsplit(final_url)
                    base_path = re.sub(r'/page\d+$', '', p_split.path.rstrip('/'))
                    latest_url = urlunsplit((p_split.scheme, p_split.netloc, f"{base_path}/page{total_pages}", '', ''))
                    try:
                        latest_resp = await client.get(latest_url)
                        if latest_resp.status_code == 200 and latest_resp.text:
                            latest_parsed = parse_forum_thread_page(latest_resp.text, str(latest_resp.url), conn)
                            if latest_parsed.get('photos'):
                                parsed = latest_parsed
                                target_thread_url = str(latest_resp.url)
                    except Exception:
                        pass
                photos = parsed.get('photos') or []
                previews = [p.get('thumbnailUrl') or p.get('originalUrl') for p in photos[:4] if p.get('thumbnailUrl') or p.get('originalUrl')]
                _add_album({
                    'url': target_thread_url,
                    'title': name,
                    'thumbnailUrl': previews[0] if previews else avatar_url,
                    'previewImages': previews,
                    'photoCount': len(photos),
                    'totalPages': parsed.get('totalPages', total_pages),
                    'threadKind': parsed.get('threadKind'),
                    'releaseSpecs': parsed.get('releaseSpecs') or [],
                    'type': 'album',
                    'mediaType': 'video_release' if parsed.get('threadKind') == 'video_release' else 'album',
                    'sourceSite': source,
                    'authorName': parsed.get('author') or name,
                    'authorUrl': final_url,
                })
            elif entity_kind == 'subforum':
                if page > 1 and '/page' not in urlsplit(final_url).path.lower():
                    p_sp = urlsplit(final_url)
                    paged_forum_url = urlunsplit((p_sp.scheme, p_sp.netloc, f"{p_sp.path.rstrip('/')}/page{page}", '', ''))
                    pg_resp = await client.get(paged_forum_url)
                    if pg_resp.status_code == 200 and pg_resp.text:
                        html = pg_resp.text
                        final_url = str(pg_resp.url)
                threads, next_board_url, _ = parse_board_threads(html, conn, current_page=page)
                for th in threads:
                    _add_album({
                        'url': th['albumUrl'],
                        'title': th['title'],
                        'thumbnailUrl': th.get('thumbnail') or '',
                        'type': th.get('type') or 'album',
                        'mediaType': th.get('mediaType') or 'album',
                        'threadKind': th.get('threadKind'),
                        'releaseSpecs': th.get('releaseSpecs') or [],
                        'sourceSite': source,
                        'authorName': th.get('creatorName') or name,
                        'authorUrl': th.get('sourcePage') or final_url,
                    })
                has_more = bool(next_board_url and albums)
                next_page = (page + 1) if has_more else None
                next_page_url = next_board_url if has_more else None
            else:
                m_uid = re.search(r'/members/(\d+)', urlsplit(final_url).path)
                if m_uid:
                    board_origin = f"{urlsplit(final_url).scheme}://{urlsplit(final_url).netloc}"
                    try:
                        search_u = f"{board_origin}/search.php?do=finduser&userid={m_uid.group(1)}&contenttype=vBForum_Thread"
                        s_resp = await client.get(search_u)
                        s_text = s_resp.text or ''
                        if any(tok in s_text.lower() for tok in ('log in', 'must login', 'permission', 'not logged in')):
                            partial_reason = 'guest_profile_restricted'
                        else:
                            threads, _, _ = parse_board_threads(s_text, conn)
                            for th in threads:
                                _add_album({
                                    'url': th['albumUrl'],
                                    'title': th['title'],
                                    'thumbnailUrl': '',
                                    'type': 'album',
                                    'mediaType': th.get('mediaType') or 'album',
                                    'threadKind': th.get('threadKind'),
                                    'sourceSite': source,
                                    'authorName': name,
                                    'authorUrl': final_url,
                                })
                    except Exception:
                        partial_reason = 'guest_profile_restricted'

    if not avatar_url and albums:
        avatar_url = albums[0].get('thumbnailUrl') or ''

    handle = '@' + re.sub(r'[^a-zA-Z0-9_.-]+', '', urlsplit(safe).path.strip('/').split('/')[-1] or name.lower())
    stats: dict[str, int] = {
        'gifs': len(gifs),
        'videos': 0,
        'playlists': 0,
    }
    if isinstance(total_albums, int) and total_albums > 0:
        stats['albums'] = total_albums
    elif page == 1:
        stats['albums'] = len(albums)
    profile_data = {
        'name': name,
        'handle': handle,
        'url': safe,
        'profileUrl': safe,
        'site': source,
        'entityKind': entity_kind,
        'avatarUrl': avatar_url,
        'bio': bio,
        'relatedEntities': related_entities,
        'stats': stats,
    }
    res_obj = {
        'success': True,
        'source': source,
        'source_url': safe,
        'entityKind': entity_kind,
        'relatedEntities': related_entities,
        'page': page,
        'hasMore': has_more,
        'nextPage': next_page,
        'nextPageUrl': next_page_url,
        'profile_key': f'{source}:{urlsplit(safe).path.strip("/")}',
        'name': name,
        'profile_data': profile_data,
        'canonical_videos': [],
        'videos': {'status': 'complete', 'items': [], 'loaded_count': 0},
        'canonical_albums': albums,
        'albums': {'status': 'complete', 'items': albums, 'loaded_count': len(albums)},
        'canonical_gifs': gifs,
        'gifs': {'status': 'complete', 'items': gifs, 'loaded_count': len(gifs)},
        'canonical_playlists': [],
        'playlists': {'status': 'complete', 'items': [], 'loaded_count': 0},
        'recent_capabilities': {'albums': 'source_listing', 'photos': 'source_listing', 'gifs': 'source_listing'},
        'source_checked_at': datetime.now(timezone.utc).isoformat(),
        'discovery_errors': discovery_errors,
        'partial_reason': partial_reason,
        'discovery_pending': False,
    }
    if on_profile is not None:
        await on_profile(dict(res_obj))
    return res_obj


async def read_recent_profile(url, expected_name=None, known_video_urls=(), known_media_urls=(), *, page: int = 1, sort: str | None = None, skip_playlists: bool = False, on_profile=None):
    safe = https_url(url.strip())
    conn = find_connector_for_url(safe)
    if conn is not None:
        return await _read_recent_visual_profile(safe, conn, expected_name=expected_name, page=page, sort=sort, skip_playlists=skip_playlists, on_profile=on_profile)
    source = recent_source(safe)
    sort_verified = False
    async with httpx.AsyncClient(transport=PublicHTTPSHttpxTransport(), timeout=REQUEST_TIMEOUT,
                                follow_redirects=False, headers=DEFAULT_TRANSPORT_HEADERS) as client:
        if source == 'youtube':
            target = normalize_youtube_channel_base_url(safe)+'/videos'
            target, html = await fetch_recent_html(target, source, client)
            root_url, root_html = target, html
            sort_verified = True
        else:
            root_url, root_html = await fetch_recent_html(safe, source, client, expected_name=expected_name)
            target, html, sort_verified = await _resolve_recent_videos_page_ex(root_url, root_html, source, client)
        result = parse_profile_page(target, html)
        if source != 'youtube' and not _same_resource_url(target, root_url):
            _merge_root_identity(result, root_url, root_html)
        early_playlists_res = None
        early_yt_albums = None
        if source in ('portal_grid', 'youtube') and not skip_playlists:
            fallback_avatar_early = ''
            if isinstance(result.get('profile_data'), dict):
                fallback_avatar_early = result['profile_data'].get('avatarUrl') or ''
            if not fallback_avatar_early:
                fallback_avatar_early = result.get('cover_url') or ''
            try:
                early_playlists_res = await read_recent_playlists(
                    root_url,
                    root_html,
                    source,
                    client,
                    fallback_avatar=fallback_avatar_early,
                    allow_fallback_tab=_is_account_profile_url(root_url) and not result.get('canonical_videos'),
                )
            except (ValueError, httpx.HTTPError, httpcore.NetworkError, httpcore.ProtocolError,
                    httpcore.TimeoutException, DirectoryFetchError, OSError, TimeoutError):
                early_playlists_res = None
            if source == 'youtube' and type(client) is httpx.AsyncClient:
                base_yt = normalize_youtube_channel_base_url(root_url)
                existing_yt_urls = {v.get('originalUrl') for v in result.get('canonical_videos', []) if v.get('originalUrl')}
                try:
                    shorts_url = f"{base_yt}/shorts"
                    _, shorts_html = await fetch_recent_html(shorts_url, source, client)
                    s_can, s_raw = extract_youtube_videos_lexbor(shorts_url, shorts_html)
                    for idx, sc in enumerate(s_can):
                        u = sc.get('originalUrl')
                        if not u or u in existing_yt_urls:
                            continue
                        existing_yt_urls.add(u)
                        result.setdefault('canonical_videos', []).append(sc)
                        if isinstance(result.get('videos'), dict) and isinstance(result['videos'].get('items'), list):
                            if idx < len(s_raw):
                                result['videos']['items'].append(s_raw[idx])
                            result['videos']['loaded_count'] = len(result['canonical_videos'])
                except (ValueError, httpx.HTTPError, httpcore.NetworkError, httpcore.ProtocolError,
                        httpcore.TimeoutException, DirectoryFetchError, OSError, TimeoutError):
                    pass
                try:
                    posts_url = f"{base_yt}/posts"
                    _, posts_html = await fetch_recent_html(posts_url, source, client)
                    a_can, a_raw = extract_youtube_albums_lexbor(posts_url, posts_html, fallback_avatar=fallback_avatar_early)
                    if a_can:
                        early_yt_albums = (a_can, a_raw)
                except (ValueError, httpx.HTTPError, httpcore.NetworkError, httpcore.ProtocolError,
                        httpcore.TimeoutException, DirectoryFetchError, OSError, TimeoutError):
                    pass
        is_streaming = on_profile is not None
        if is_streaming:
            snap = dict(result)
            snap['canonical_videos'] = list(result.get('canonical_videos', []))
            if early_yt_albums is not None:
                snap['canonical_albums'] = list(early_yt_albums[0])
                snap['albums'] = {'status': 'partial', 'items': list(early_yt_albums[1]), 'loaded_count': len(early_yt_albums[0])}
            if early_playlists_res is not None:
                snap['canonical_playlists'] = list(early_playlists_res['items'])
                snap['playlists'] = {
                    'status': 'complete' if early_playlists_res['complete'] else 'partial',
                    'items': list(early_playlists_res['raw_items']),
                    'loaded_count': early_playlists_res['loaded_count'],
                }
            snap['discovery_pending'] = True
            await on_profile(snap)

        if is_streaming and source == 'portal_grid' and hasattr(client, 'post'):
            existing_v_urls = {v.get('originalUrl') for v in result.get('canonical_videos', []) if v.get('originalUrl')}

            async def _emit_recent_progress():
                if not is_streaming:
                    return
                if isinstance(result.get('profile_data'), dict) and result.get('canonical_videos'):
                    pd_stats = result['profile_data'].setdefault('stats', {})
                    pd_stats['videos'] = max(pd_stats.get('videos') or 0, len(result['canonical_videos']))
                snap = dict(result)
                snap['canonical_videos'] = list(result.get('canonical_videos', []))
                if early_playlists_res is not None:
                    snap['canonical_playlists'] = list(early_playlists_res['items'])
                    snap['playlists'] = {
                        'status': 'complete' if early_playlists_res['complete'] else 'partial',
                        'items': list(early_playlists_res['raw_items']),
                        'loaded_count': early_playlists_res['loaded_count'],
                    }
                snap['discovery_pending'] = True
                await on_profile(snap)

            async def _append_dedup_videos(b_can, b_raw):
                added = False
                for idx, c in enumerate(b_can):
                    u = c.get('originalUrl')
                    if not u or u in existing_v_urls:
                        continue
                    existing_v_urls.add(u)
                    result.setdefault('canonical_videos', []).append(c)
                    if isinstance(result.get('videos'), dict) and isinstance(result['videos'].get('items'), list):
                        if idx < len(b_raw):
                            result['videos']['items'].append(b_raw[idx])
                        result['videos']['loaded_count'] = len(result['canonical_videos'])
                    added = True
                if added:
                    await _emit_recent_progress()

            await collect_cursor_stream(
                client,
                target,
                html,
                extract_fn=lambda p_url, p_html: extract_portal_grid_videos_lexbor(p_url, p_html),
                item_key_fn=lambda item: item.get('originalUrl') or '',
                initial_seen_keys=existing_v_urls,
                stop_on_keys=(),
                max_batches=None if is_streaming else 40,
                max_duration_seconds=None if is_streaming else 15.0,
                on_batch=_append_dedup_videos if is_streaming else None,
                delay_seconds=0.35 if is_streaming else 0.2,
            ) if is_streaming else await _append_dedup_videos(*(lambda batches: ([c for b_c, _ in batches for c in b_c], [r for _, b_r in batches for r in b_r]))((await collect_cursor_stream(
                client,
                target,
                html,
                extract_fn=lambda p_url, p_html: extract_portal_grid_videos_lexbor(p_url, p_html),
                item_key_fn=lambda item: item.get('originalUrl') or '',
                initial_seen_keys=existing_v_urls,
                stop_on_keys=(),
                max_batches=40,
                max_duration_seconds=15.0,
            ))[0]))

            if hasattr(client, 'get'):
                extra_sec = discover_profile_section_urls(root_url, root_html)
                hyphen_video_tabs = [
                    u for u in extra_sec.get('videos', [])
                    if '-videos' in urlsplit(u).path.lower() and not _same_resource_url(u, target)
                ]
                if hyphen_video_tabs:
                    root_host = urlsplit(root_url).netloc.lower().removeprefix('www.')
                    async def _safe_vtab_fetch(url: str) -> tuple[int, str, str]:
                        resp = await client.get(url, follow_redirects=True)
                        final_u = str(resp.url)
                        if urlsplit(final_u).netloc.lower().removeprefix('www.') != root_host:
                            return 404, url, ''
                        return resp.status_code, final_u, resp.text if resp.status_code == 200 else ''
                    if is_streaming:
                        await collect_paginated_section(
                            client,
                            hyphen_video_tabs,
                            extract_fn=lambda p_url, p_html: extract_portal_grid_videos_lexbor(p_url, p_html),
                            item_key_fn=lambda item: item.get('originalUrl') or '',
                            max_pages=None,
                            concurrency=2,
                            fetch_fn=_safe_vtab_fetch,
                            on_batch=_append_dedup_videos,
                            delay_seconds=0.35,
                        )
                    else:
                        vtab_batches, _ = await collect_paginated_section(
                            client,
                            hyphen_video_tabs,
                            extract_fn=lambda p_url, p_html: extract_portal_grid_videos_lexbor(p_url, p_html),
                            item_key_fn=lambda item: item.get('originalUrl') or '',
                            max_pages=15,
                            concurrency=6,
                            fetch_fn=_safe_vtab_fetch,
                        )
                        for b_can, b_raw in vtab_batches:
                            await _append_dedup_videos(b_can, b_raw)
            if isinstance(result.get('profile_data'), dict) and result.get('canonical_videos'):
                pd_stats = result['profile_data'].setdefault('stats', {})
                pd_stats['videos'] = max(pd_stats.get('videos') or 0, len(result['canonical_videos']))

        elif is_streaming and source in ('youtube', 'portal_state', 'portal_tube'):
            existing_v_urls = {v.get('originalUrl') for v in result.get('canonical_videos', []) if v.get('originalUrl')}

            async def _emit_other_progress():
                if isinstance(result.get('profile_data'), dict) and result.get('canonical_videos'):
                    pd_stats = result['profile_data'].setdefault('stats', {})
                    pd_stats['videos'] = max(pd_stats.get('videos') or 0, len(result['canonical_videos']))
                snap = dict(result)
                snap['canonical_videos'] = list(result.get('canonical_videos', []))
                snap['discovery_pending'] = True
                await on_profile(snap)

            async def _append_other_videos(b_can, b_raw):
                added = False
                for idx, c in enumerate(b_can):
                    u = c.get('originalUrl')
                    if not u or u in existing_v_urls:
                        continue
                    existing_v_urls.add(u)
                    result.setdefault('canonical_videos', []).append(c)
                    if isinstance(result.get('videos'), dict) and isinstance(result['videos'].get('items'), list):
                        if idx < len(b_raw):
                            result['videos']['items'].append(b_raw[idx])
                        result['videos']['loaded_count'] = len(result['canonical_videos'])
                    added = True
                if added:
                    await _emit_other_progress()
                return added

            if source == 'youtube' and hasattr(client, 'post'):
                yt_init = _extract_yt_initial_data(html)
                await collect_youtube_continuation_stream(
                    client,
                    target,
                    html,
                    yt_init,
                    extract_fn=lambda p_url, p_data: extract_youtube_videos_lexbor(p_url, p_data),
                    item_key_fn=lambda item: item.get('originalUrl') or '',
                    initial_seen_keys=existing_v_urls,
                    max_batches=None,
                    delay_seconds=0.45,
                    on_batch=_append_other_videos,
                )
            elif source == 'portal_state' and hasattr(client, 'get'):
                base_xh = normalize_portal_state_profile_base_url(root_url)
                max_xh_page = extract_portal_state_max_video_page(
                    html, total_videos=result.get('profile_data', {}).get('stats', {}).get('videos')
                )
                root_host = urlsplit(root_url).netloc.lower().removeprefix('www.')
                p_num = 2
                while max_xh_page >= 2 and p_num <= max_xh_page:
                    p_url = f"{base_xh}/videos/{p_num}" if "/users/" in base_xh else f"{base_xh}/{p_num}"
                    try:
                        resp = await client.get(p_url, follow_redirects=True)
                        if resp.status_code in (429, 503):
                            await asyncio.sleep(2.5)
                            resp = await client.get(p_url, follow_redirects=True)
                        if resp.status_code != 200 or urlsplit(str(resp.url)).netloc.lower().removeprefix('www.') != root_host:
                            break
                        b_can, b_raw = extract_portal_state_videos_lexbor(root_url, resp.text)
                        if not b_can or not await _append_other_videos(b_can, b_raw):
                            break
                    except Exception:
                        break
                    p_num += 1
                    await asyncio.sleep(0.45)
            elif source == 'portal_tube' and hasattr(client, 'get'):
                base_ph = normalize_portal_tube_profile_base_url(root_url)
                videos_base = f"{base_ph}/videos"
                max_ph_page = extract_portal_tube_max_video_page(html)
                root_host = urlsplit(root_url).netloc.lower().removeprefix('www.')
                p_num = 2
                while max_ph_page >= 2 and p_num <= max_ph_page:
                    p_url = f"{videos_base}?page={p_num}"
                    try:
                        resp = await client.get(p_url, follow_redirects=True)
                        if resp.status_code in (429, 503):
                            await asyncio.sleep(2.5)
                            resp = await client.get(p_url, follow_redirects=True)
                        if resp.status_code != 200 or "leastFactor" in resp.text or urlsplit(str(resp.url)).netloc.lower().removeprefix('www.') != root_host:
                            break
                        b_can, b_raw = extract_portal_tube_videos_lexbor(root_url, resp.text)
                        if not b_can or not await _append_other_videos(b_can, b_raw):
                            break
                    except Exception:
                        break
                    p_num += 1
                    await asyncio.sleep(0.5)

        result['canonical_albums'] = []
        result['canonical_gifs'] = []
        result['gifs'] = {'status':'partial', 'items':[], 'loaded_count':0}
        result['albums'] = {'status':'partial', 'items':[], 'loaded_count':0}
        result['recent_capabilities'] = {
            'videos': 'source_latest' if sort_verified else 'source_listing',
            'photos': 'unverified',
            'albums': 'unverified',
            'gifs': 'unverified',
        }
        result['sortVerified'] = bool(sort_verified)
        if isinstance(result.get('profile_data'), dict):
            result['profile_data']['sortVerified'] = bool(sort_verified)
        errors = []
        if source == 'portal_grid':
            await enrich_publication_dates(result, client, known_video_urls)
            try:
                albums = await read_recent_albums(root_url, root_html, source, client, known_media_urls)
                if albums is not None:
                    result['canonical_albums'] = albums.pop('items')
                    result['albums'] = {'status':'partial', 'items':albums.pop('raw_items'), 'loaded_count':albums['loaded_count']}
                    result['recent_media_pages'] = {'albums':albums}
                    result['recent_capabilities'].update(photos='source_latest', albums='source_latest')
                    if isinstance(result.get('profile_data'), dict):
                        stats = result['profile_data'].setdefault('stats', {})
                        stats['albums'] = max(stats.get('albums') or 0, albums.get('loaded_count') or 0, len(result['canonical_albums']))
            except (ValueError, httpx.HTTPError, httpcore.NetworkError, httpcore.ProtocolError,
                    httpcore.TimeoutException, DirectoryFetchError, OSError, TimeoutError):
                # Optional collection failure must not discard valid videos.
                errors.append('albums')
                if isinstance(result.get('profile_data'), dict):
                    stats = result['profile_data'].setdefault('stats', {})
                    if not stats.get('albums'):
                        stats['albums'] = None
        elif source == 'portal_tube':
            await enrich_portal_tube_publication_dates(result, client, _fetch_portal_tube_watch_html, known_video_urls)
            media = await read_portal_tube_media(root_url,root_html,client)
            errors.extend(media['errors'])
            reported_totals = media.get('reported_totals') or {}
            stats = result['profile_data'].setdefault('stats', {}) if isinstance(result.get('profile_data'), dict) else None
            for kind in ('albums','gifs'):
                result['canonical_'+kind] = media[kind]
                result[kind] = {'status':'partial','items':media['raw_'+kind],'loaded_count':len(media[kind])}
                if kind in media['pages']:
                    result.setdefault('recent_media_pages',{})[kind] = {'pages':media['pages'][kind],
                        'loaded_count':len(media[kind]),'catalog_complete':False,'date_kind':'unknown'}
                    result['recent_capabilities'][kind] = 'source_listing'
                    if kind == 'albums':
                        result['recent_capabilities']['photos'] = 'source_listing'
                if stats is not None:
                    rep = reported_totals.get(kind)
                    if kind == 'albums':
                        if media[kind] or rep is not None or stats.get('albums'):
                            stats['albums'] = max(stats.get('albums') or 0, rep or 0, len(media[kind]))
                        elif kind in media['errors']:
                            stats['albums'] = None
                    elif rep is not None or media[kind] or stats.get('gifs') is not None:
                        stats['gifs'] = max(stats.get('gifs') or 0, rep or 0, len(media[kind]))
        elif source == 'youtube' and early_yt_albums is not None:
            a_can, a_raw = early_yt_albums
            result['canonical_albums'] = a_can
            result['albums'] = {'status': 'partial', 'items': a_raw, 'loaded_count': len(a_can)}
            result['recent_capabilities'].update(photos='source_latest', albums='source_latest')
            if isinstance(result.get('profile_data'), dict):
                stats = result['profile_data'].setdefault('stats', {})
                stats['albums'] = max(stats.get('albums') or 0, len(a_can))
    fallback_avatar = ''
    if isinstance(result.get('profile_data'), dict):
        fallback_avatar = result['profile_data'].get('avatarUrl') or ''
    if not fallback_avatar:
        fallback_avatar = result.get('cover_url') or ''

    playlists_res = {'items': [], 'raw_items': [], 'loaded_count': 0, 'complete': True, 'had_source': False}
    if skip_playlists:
        pass
    elif early_playlists_res is not None:
        playlists_res = early_playlists_res
    else:
        try:
            playlists_res = await read_recent_playlists(
                root_url,
                root_html,
                source,
                client,
                fallback_avatar=fallback_avatar,
                allow_fallback_tab=_is_account_profile_url(root_url) and not result.get('canonical_videos'),
            )
        except (ValueError, httpx.HTTPError, httpcore.NetworkError, httpcore.ProtocolError,
                httpcore.TimeoutException, DirectoryFetchError, OSError, TimeoutError):
            errors.append('playlists')

    result['canonical_playlists'] = playlists_res['items']
    result['playlists'] = {
        'status': 'complete' if playlists_res['complete'] else 'partial',
        'items': playlists_res['raw_items'],
        'loaded_count': playlists_res['loaded_count'],
    }
    if playlists_res['had_source']:
        result['recent_capabilities']['playlists'] = 'source_listing'
        if isinstance(result.get('profile_data'), dict) and playlists_res['loaded_count'] > 0:
            stats = result['profile_data'].setdefault('stats', {})
            stats['playlists'] = max(stats.get('playlists') or 0, playlists_res['loaded_count'])
    else:
        result['recent_capabilities']['playlists'] = 'unverified'

    if not result.get('canonical_videos'):
        has_any_media = bool(result.get('canonical_albums') or result.get('canonical_gifs') or result.get('canonical_playlists'))
        has_valid_identity = bool(result.get('profile_key') and result.get('name'))
        if not has_any_media and not has_valid_identity:
            raise ValueError('Source latest-video listing could not be verified')
        result['recent_capabilities']['videos'] = 'unverified'
    # Never fill unverified media from unrelated/root showcases.
    for key in ('canonical_search_gifs','canonical_highlights'):
        result[key] = []
    for key in ('search_gifs','highlights'):
        result[key] = {'status':'partial', 'items':[], 'loaded_count':0}
    for video in result.get('canonical_videos', []):
        # Existing catalog parsers carry default quality labels; a recent-page
        # read does not resolve actual available streams/quality.
        video.pop('resolution', None)
    result['source_checked_at'] = datetime.now(timezone.utc).isoformat()
    pub_dates = result.get('publication_dates') or {}
    video_dates_incomplete = (
        pub_dates.get('source') == 'official_api'
        and pub_dates.get('status') == 'partial'
        and (pub_dates.get('observed_count') or 0) == 0
        and (pub_dates.get('skipped_client_known') or 0) == 0
    )
    result['discovery_errors'] = errors+(['videos'] if video_dates_incomplete else [])
    result['discovery_pending'] = False
    return result


async def _read_timeline_recent(request: RecentProfileRequest, *, on_profile=None):
    from pathlib import Path as _PinRecentPath
    from .integrated_sources_service import discover_saved_favorite_source
    from .pinterest_service import (
        is_pinterest_url as _is_pin_recent_url,
        async_extract_profile as _async_extract_pin_recent,
        get_pinterest_session_manager as _get_pin_recent_mgr,
    )
    from .profile_hub_manifest import assemble_pinterest_profile as _assemble_pin_recent

    if _is_pin_recent_url(request.url):
        data_dir = _PinRecentPath(__file__).resolve().parent.parent.parent / "data"
        session_mgr = _get_pin_recent_mgr(data_dir)
        prof_payload = await _async_extract_pin_recent(
            request.url,
            max_pins=40,
            max_boards=20,
            session_mgr=session_mgr,
        )
        manifest = _assemble_pin_recent(
            request.url,
            prof_payload,
            discovery_errors=["pinterest_login_required"] if prof_payload.get("auth_required") else [],
            discovery_pending=False,
        )
        manifest["source_checked_at"] = datetime.now(timezone.utc).isoformat()
        if on_profile is not None:
            await on_profile(manifest)
        return manifest

    async def read():
        return await read_recent_profile(
            request.url, request.expected_name, request.known_video_urls, request.known_media_urls,
            page=request.page, sort=request.sort, on_profile=on_profile,
        )

    try:
        return await read()
    except UnsupportedRecentSource:
        if not await discover_saved_favorite_source(request.url):
            raise
    result = await read()
    return {**result, "timeline_source_discovered": True}


@router.post('/recent')
async def recent_profile(request: RecentProfileRequest):
    get_content_safety_service().assert_url_allowed(request.url, allow_safe_asset_rescue=True)
    try:
        return await _read_timeline_recent(request)
    except SafeModeBlockedError:
        raise
    except ValueError as error:
        raise HTTPException(422, detail=str(error)) from error
    except (httpx.HTTPError, httpcore.NetworkError, httpcore.ProtocolError, httpcore.TimeoutException,
            DirectoryFetchError, OSError, TimeoutError) as error:
        # The pinned transport can surface httpcore errors directly. Preserve
        # loaded data through a controlled error, not an unhandled ASGI failure.
        raise HTTPException(502, detail={'code':'recent_source_unavailable'}) from error


class HydrateDatesRequest(BaseModel):
    urls: list[str] = Field(default_factory=list, max_length=16)


@router.post('/hydrate-dates')
async def hydrate_dates(request: HydrateDatesRequest):
    """Layer-3 bounded background publication-date hydrator strictly routed via HostPriorityGate.low()."""
    from .media_dates_cache import get_media_dates_cache
    from .profile_directory_transport import host_priority_gate
    from .profile_hub_publication_dates import extract_generic_item_publication_date

    safety = get_content_safety_service()
    safe_urls: list[str] = []
    for raw in request.urls[:8]:
        if not isinstance(raw, str):
            continue
        cleaned = raw.strip()
        if not cleaned:
            continue
        try:
            checked = https_url(cleaned)
            safety.assert_url_allowed(checked, allow_safe_asset_rescue=True)
            safe_urls.append(checked)
        except Exception:
            continue

    if not safe_urls:
        return {'dates': {}}

    cache = get_media_dates_cache()
    cached = await asyncio.to_thread(cache.get_cached_dates, safe_urls)
    out: dict[str, dict] = {}
    misses: list[str] = []
    for u in safe_urls:
        row = cached.get(u)
        if row is not None:
            if row.get('status') == 'ok' and row.get('published_at'):
                c_prec = row.get('date_precision') or 'day'
                c_pub = str(row['published_at'])
                if c_prec == 'day' and 'T' in c_pub:
                    c_pub = c_pub.split('T', 1)[0]
                out[u] = {
                    'publishedAt': c_pub,
                    'precision': c_prec,
                    'source': row.get('date_source') or 'cache',
                }
        else:
            misses.append(u)

    if misses:
        async with httpx.AsyncClient(
            transport=PublicHTTPSHttpxTransport(),
            timeout=httpx.Timeout(connect=5.0, read=6.0, write=5.0, pool=4.0),
            follow_redirects=True,
            max_redirects=3,
            headers=DEFAULT_TRANSPORT_HEADERS,
        ) as client:
            for u in misses[:6]:
                host = (urlsplit(u).hostname or 'unknown').lower()
                async with host_priority_gate.low(u, max_wait=4.0) as acquired:
                    if not acquired:
                        continue
                    try:
                        resp = await client.get(u)
                    except Exception:
                        await asyncio.to_thread(
                            cache.upsert_media_date,
                            url=u, provider=host, published_at=None,
                            date_precision='unknown', date_source='none', status='transient_err',
                        )
                        continue
                    if resp.status_code in (404, 410):
                        await asyncio.to_thread(
                            cache.upsert_media_date,
                            url=u, provider=host, published_at=None,
                            date_precision='unknown', date_source='none', status='not_found',
                        )
                        continue
                    if resp.status_code in (403, 503):
                        await asyncio.to_thread(
                            cache.upsert_media_date,
                            url=u, provider=host, published_at=None,
                            date_precision='unknown', date_source='none', status='challenge_err',
                        )
                        continue
                    if resp.status_code != 200:
                        continue
                    parsed = extract_generic_item_publication_date(resp.text[:1_500_000])
                    if parsed is not None:
                        prec = 'day' if parsed.get('precision') == 'day' else 'exact'
                        pub_val = str(parsed['value'])
                        if prec == 'day' and 'T' in pub_val:
                            pub_val = pub_val.split('T', 1)[0]
                        await asyncio.to_thread(
                            cache.upsert_media_date,
                            url=u, provider=host, published_at=pub_val,
                            date_precision=prec, date_source='json_ld', status='ok',
                        )
                        out[u] = {
                            'publishedAt': pub_val,
                            'precision': prec,
                            'source': 'json_ld',
                        }
                    else:
                        await asyncio.to_thread(
                            cache.upsert_media_date,
                            url=u, provider=host, published_at=None,
                            date_precision='unknown', date_source='none', status='not_found',
                        )
    return {'dates': out}


@router.post('/recent-stream')
async def recent_profile_stream(request: RecentProfileRequest):
    """Stream recent profile root immediately and emit incremental batches in the background."""
    get_content_safety_service().assert_url_allowed(request.url, allow_safe_asset_rescue=True)
    async def events():
        queue = asyncio.Queue(maxsize=32)

        async def emit(profile):
            await queue.put({'type': 'profile', 'profile': profile})

        async def run():
            try:
                profile = await _read_timeline_recent(request, on_profile=emit)
                await queue.put({'type': 'complete', 'profile': profile})
            except ValueError as error:
                await queue.put({'type': 'error', 'detail': str(error)})
            except (httpx.HTTPError, httpcore.NetworkError, httpcore.ProtocolError, httpcore.TimeoutException,
                    DirectoryFetchError, OSError, TimeoutError):
                await queue.put({'type': 'error', 'detail': 'recent_source_unavailable'})
            except Exception:
                await queue.put({'type': 'error', 'detail': 'Could not complete recent profile discovery'})

        task = asyncio.create_task(run())
        try:
            while True:
                event = await queue.get()
                yield json.dumps(event) + '\n'
                if event['type'] in ('complete', 'error'):
                    break
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    return StreamingResponse(
        events(),
        media_type='application/x-ndjson',
        headers={'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no'},
    )
