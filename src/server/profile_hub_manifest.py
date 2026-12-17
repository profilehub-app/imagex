"""Comprehensive and robust structural parsing for Profile Hub profiles and performers.

Uses native Selectolax/Lexbor extraction and supports pre-extracted worker pool
batches as well as direct HTML strings, Lexbor trees, and BeautifulSoup trees.
"""
from datetime import datetime, timezone
import hashlib
from urllib.parse import urljoin, urlsplit, urlunsplit
from src.server.connector_registry import native_adapter_url, native_adapter_matches
from bs4 import BeautifulSoup
from selectolax.lexbor import LexborHTMLParser

if __package__:
    from .connector_registry import CatalogDescriptor, VideoPortalDescriptor, find_connector_for_url
    from .video_portal_engine import (
        extract_portal_max_page,
        parse_portal_albums,
        parse_portal_playlists,
        parse_portal_profile_root,
        parse_portal_video_cards,
    )
    from .profile_hub_workers import (
        detect_structural_profile_platform,
        extract_portal_grid_albums_lexbor,
        extract_portal_grid_playlists_lexbor,
        extract_portal_grid_root_lexbor,
        extract_portal_grid_videos_lexbor,
        extract_generic_profile_lexbor,
        extract_portal_tube_albums_lexbor,
        extract_portal_tube_gifs_lexbor,
        extract_portal_tube_playlists_lexbor,
        extract_portal_tube_root_lexbor,
        extract_portal_tube_videos_lexbor,
        extract_youtube_albums_lexbor,
        extract_youtube_playlists_lexbor,
        extract_youtube_root_lexbor,
        extract_youtube_videos_lexbor,
        extract_portal_state_albums_lexbor,
        extract_portal_state_max_video_page,
        extract_portal_state_root_lexbor,
        extract_portal_state_shorts_lexbor,
        extract_portal_state_videos_lexbor,
        get_worker_pool,
        http_url as _http_url,
        image_url as _lexbor_image_url,
        is_portal_tube_host,
        is_portal_tube_profile_url,
        is_portal_state_host,
        is_portal_state_profile_url,
        is_youtube_channel_url,
        is_youtube_host,
        normalize_portal_tube_profile_base_url,
        normalize_portal_state_profile_base_url,
        worker_execute,
    )
else:
    from src.server.connector_registry import CatalogDescriptor, VideoPortalDescriptor, find_connector_for_url
    from src.server.video_portal_engine import (
        extract_portal_max_page,
        parse_portal_albums,
        parse_portal_playlists,
        parse_portal_profile_root,
        parse_portal_video_cards,
    )
    from src.server.profile_hub_workers import (
        detect_structural_profile_platform,
        extract_portal_grid_albums_lexbor,
        extract_portal_grid_playlists_lexbor,
        extract_portal_grid_root_lexbor,
        extract_portal_grid_videos_lexbor,
        extract_generic_profile_lexbor,
        extract_portal_tube_albums_lexbor,
        extract_portal_tube_gifs_lexbor,
        extract_portal_tube_playlists_lexbor,
        extract_portal_tube_root_lexbor,
        extract_portal_tube_videos_lexbor,
        extract_youtube_albums_lexbor,
        extract_youtube_playlists_lexbor,
        extract_youtube_root_lexbor,
        extract_youtube_videos_lexbor,
        extract_portal_state_albums_lexbor,
        extract_portal_state_max_video_page,
        extract_portal_state_root_lexbor,
        extract_portal_state_shorts_lexbor,
        extract_portal_state_videos_lexbor,
        get_worker_pool,
        http_url as _http_url,
        image_url as _lexbor_image_url,
        is_portal_tube_host,
        is_portal_tube_profile_url,
        is_portal_state_host,
        is_portal_state_profile_url,
        is_youtube_channel_url,
        is_youtube_host,
        normalize_portal_tube_profile_base_url,
        normalize_portal_state_profile_base_url,
        worker_execute,
    )


def _section(items):
    return {"status": "partial", "items": items, "loaded_count": len(items)}


def _image_url(base, img):
    """Prefer lazy-loaded source URLs and preserve the exact CDN filename."""
    attrs = img.attributes if hasattr(img, "attributes") else img
    return _lexbor_image_url(base, attrs)


def _to_lexbor_or_str(node):
    if isinstance(node, (str, LexborHTMLParser, dict, tuple)):
        return node
    if isinstance(node, BeautifulSoup):
        return LexborHTMLParser(str(node))
    return str(node)


def assemble_portal_grid_profile(
    source_url: str,
    root_info: dict,
    video_batches: list,
    albums_pair: tuple,
    playlist_batches: list,
    first_playlist_videos=None,
    gifs_pair=None,
    search_gifs_pair=None,
) -> dict:
    """Merge extracted worker DTO batches, deduplicate in order, and compute profile manifest."""
    canonical_videos = []
    raw_video_items = []
    seen_video_urls = set()

    for v_can, v_raw in [root_info["videos"]] + (video_batches or []):
        for card, raw in zip(v_can, v_raw):
            v_url = card["originalUrl"]
            if v_url in seen_video_urls:
                continue
            seen_video_urls.add(v_url)
            if not card["id"]:
                card = {**card, "id": f"v-vid_{len(canonical_videos)+1}"}
            else:
                card = dict(card)
            canonical_videos.append(card)
            raw_video_items.append(dict(raw))

    canonical_albums = []
    raw_album_items = []
    seen_album_urls = set()

    if albums_pair:
        for card, raw in zip(albums_pair[0], albums_pair[1]):
            alb_url = card["url"]
            if alb_url in seen_album_urls:
                continue
            seen_album_urls.add(alb_url)
            if not card["id"]:
                card = {**card, "id": f"alb-alb_{len(canonical_albums)+1}"}
            else:
                card = dict(card)
            canonical_albums.append(card)
            raw_album_items.append({
                **raw,
                "provenance": {"page_url": source_url, "evidence": "performer photos", "ownership": "unverified"},
            })

    canonical_playlists = []
    raw_playlist_items = []
    seen_pl_urls = set()
    avatar = root_info.get("avatar")

    for p_can, p_raw in playlist_batches or []:
        for card, raw in zip(p_can, p_raw):
            pl_url = card["url"]
            if pl_url in seen_pl_urls:
                continue
            seen_pl_urls.add(pl_url)
            card = dict(card)
            raw = dict(raw)
            if not card["id"]:
                card["id"] = f"pl-pl_{len(canonical_playlists)+1}"
            if not card.get("thumbnailUrl") and avatar:
                card["thumbnailUrl"] = avatar
                raw["cover_url"] = avatar
            raw["provenance"] = {"page_url": source_url, "evidence": "search-playlists", "ownership": "unverified"}
            canonical_playlists.append(card)
            raw_playlist_items.append(raw)

    canonical_gifs = []
    raw_gif_items = []
    seen_gif_urls = set()

    if gifs_pair and isinstance(gifs_pair, tuple) and len(gifs_pair) == 2:
        for card, raw in zip(gifs_pair[0], gifs_pair[1]):
            g_url = card.get("url") or card.get("originalUrl")
            if not g_url or g_url in seen_gif_urls:
                continue
            seen_gif_urls.add(g_url)
            canonical_gifs.append(dict(card))
            raw_gif_items.append(dict(raw))

    canonical_search_gifs = []
    raw_search_gif_items = []
    seen_search_gif_urls = set()
    search_gifs_total_reported = None

    if search_gifs_pair and isinstance(search_gifs_pair, tuple) and len(search_gifs_pair) >= 2:
        for card, raw in zip(search_gifs_pair[0], search_gifs_pair[1]):
            g_url = card.get("url") or card.get("originalUrl")
            if not g_url or g_url in seen_search_gif_urls or g_url in seen_gif_urls:
                continue
            seen_search_gif_urls.add(g_url)
            canonical_search_gifs.append(dict(card))
            raw_search_gif_items.append(dict(raw))
        if len(search_gifs_pair) >= 3 and isinstance(search_gifs_pair[2], int):
            search_gifs_total_reported = search_gifs_pair[2]

    if canonical_gifs and not any(a.get("id") == "alb-gifs" for a in canonical_albums):
        is_xh = is_portal_state_host(source_url)
        base_gif_url = (
            f"{normalize_portal_state_profile_base_url(source_url)}/shorts"
            if is_xh
            else (
                f"{normalize_portal_tube_profile_base_url(source_url)}/gifs"
                if is_portal_tube_host(source_url)
                else f"{source_url.rstrip('/')}/gifs"
            )
        )
        gif_thumb = (
            next((g.get("thumbnailUrl") for g in canonical_gifs if g.get("thumbnailUrl")), "")
            or (root_info.get("avatar") or "")
        )
        p_name = root_info.get("name") or "Perfil"
        prefix = "Shorts / Moments" if is_xh else "GIFs"
        album_title = f"{prefix} — Perfil Oficial ({p_name})" if canonical_search_gifs else f"{prefix} — {p_name}"
        latest_date = (
            canonical_videos[0].get("uploadedAt")
            if (canonical_videos and canonical_videos[0].get("uploadedAt"))
            else datetime.now(timezone.utc).strftime("%Y-%m-%d")
        )
        gif_album_card = {
            "id": "alb-gifs",
            "title": album_title,
            "photoCount": len(canonical_gifs),
            "loadedCount": len(canonical_gifs),
            "paginationComplete": True,
            "isComplete": True,
            "updatedAt": latest_date,
            "thumbnailUrl": gif_thumb,
            "category": "Shorts" if is_xh else "GIFs",
            "url": base_gif_url,
            "metadataStatus": "fetched",
        }
        canonical_albums.append(gif_album_card)
        raw_album_items.append({
            "key": base_gif_url,
            "source_url": base_gif_url,
            "title": gif_album_card["title"],
            "cover_url": gif_thumb,
            "provenance": {"page_url": source_url, "evidence": "performer shorts" if is_xh else "performer gifs", "ownership": "unverified"},
        })

    if canonical_search_gifs and not any(a.get("id") == "alb-gifs-search" for a in canonical_albums):
        from urllib.parse import quote_plus
        p_name = root_info.get("name") or "Comunidade"
        search_gif_url = native_adapter_url("portal_tube", f"https://portal-tube.example/gifs/search?search={quote_plus(p_name.strip().lower())}")
        search_thumb = (
            next((g.get("thumbnailUrl") for g in canonical_search_gifs if g.get("thumbnailUrl")), "")
            or (root_info.get("avatar") or "")
        )
        total_ph = search_gifs_total_reported or len(canonical_search_gifs)
        search_album_card = {
            "id": "alb-gifs-search",
            "title": f"GIFs — Busca Global ({p_name})",
            "photoCount": total_ph,
            "loadedCount": len(canonical_search_gifs),
            "paginationComplete": False,
            "isComplete": False,
            "updatedAt": "",
            "thumbnailUrl": search_thumb,
            "category": "GIFs",
            "url": search_gif_url,
            "metadataStatus": "fetched",
        }
        canonical_albums.append(search_album_card)
        raw_album_items.append({
            "key": search_gif_url,
            "source_url": search_gif_url,
            "title": search_album_card["title"],
            "cover_url": search_thumb,
            "provenance": {"page_url": source_url, "evidence": "global search gifs", "ownership": "unverified"},
        })

    playlist_videos_map = {}
    if canonical_playlists and first_playlist_videos is not None:
        first_pl = canonical_playlists[0]
        playlist_videos_map[first_pl["id"]] = first_playlist_videos

    canonical_highlights = []
    raw_highlights = []

    if canonical_videos:
        sub1 = " • ".join([x for x in (canonical_videos[0].get('duration'), canonical_videos[0].get('resolution'), canonical_videos[0].get('views')) if x])
        canonical_highlights.append({
            "id": "hl-v1",
            "title": canonical_videos[0]["title"],
            "subtitle": sub1 or canonical_videos[0].get('duration', ''),
            "tag": "video",
            "countLabel": canonical_videos[0]["duration"],
            "thumbnailUrl": canonical_videos[0]["thumbnailUrl"],
            "type": "video",
            "duration": canonical_videos[0]["duration"],
            "isHero": True,
        })
        raw_highlights.append({
            "kind": "video",
            "media_key": canonical_videos[0]["originalUrl"],
            "source_url": canonical_videos[0]["originalUrl"],
            "title": canonical_videos[0]["title"],
            "cover_url": canonical_videos[0]["thumbnailUrl"],
            "evidence": "top performer video",
        })

    if len(canonical_videos) > 1:
        sub2 = " • ".join([x for x in (canonical_videos[1].get('duration'), canonical_videos[1].get('resolution'), canonical_videos[1].get('views')) if x])
        canonical_highlights.append({
            "id": "hl-v2",
            "title": canonical_videos[1]["title"],
            "subtitle": sub2 or canonical_videos[1].get('duration', ''),
            "tag": "video",
            "countLabel": canonical_videos[1]["duration"],
            "thumbnailUrl": canonical_videos[1]["thumbnailUrl"],
            "type": "video",
            "duration": canonical_videos[1]["duration"],
        })
        raw_highlights.append({
            "kind": "video",
            "media_key": canonical_videos[1]["originalUrl"],
            "source_url": canonical_videos[1]["originalUrl"],
            "title": canonical_videos[1]["title"],
            "cover_url": canonical_videos[1]["thumbnailUrl"],
            "evidence": "popular performer video",
        })

    if canonical_albums:
        canonical_highlights.append({
            "id": "hl-a1",
            "title": canonical_albums[0]["title"],
            "subtitle": str(canonical_albums[0]["photoCount"]) if canonical_albums[0]["photoCount"] is not None else "",
            "tag": "album",
            "countLabel": str(canonical_albums[0]["photoCount"]) if canonical_albums[0]["photoCount"] is not None else "",
            "thumbnailUrl": canonical_albums[0]["thumbnailUrl"],
            "type": "album",
        })
        raw_highlights.append({
            "kind": "album",
            "collection_key": canonical_albums[0]["url"],
            "evidence": "featured performer album",
        })

    if len(canonical_albums) > 1:
        canonical_highlights.append({
            "id": "hl-a2",
            "title": canonical_albums[1]["title"],
            "subtitle": str(canonical_albums[1]["photoCount"]) if canonical_albums[1]["photoCount"] is not None else "",
            "tag": "album",
            "countLabel": str(canonical_albums[1]["photoCount"]) if canonical_albums[1]["photoCount"] is not None else "",
            "thumbnailUrl": canonical_albums[1]["thumbnailUrl"],
            "type": "album",
        })
        raw_highlights.append({
            "kind": "album",
            "collection_key": canonical_albums[1]["url"],
            "evidence": "featured performer album",
        })

    name = root_info["name"]
    tagline = root_info["tagline"]
    total_videos_reported = root_info.get("total_videos_reported")
    total_photos_reported = root_info.get("total_photos_reported")
    total_gifs_reported = root_info.get("total_gifs_reported")
    cover_backdrop = (
        root_info.get("banner")
        or (canonical_albums[0]["thumbnailUrl"] if canonical_albums else None)
        or (canonical_videos[0]["thumbnailUrl"] if canonical_videos else avatar)
        or ""
    )

    stats = {
        "videos": max(total_videos_reported or 0, len(canonical_videos)),
        "playlists": len(canonical_playlists),
        "albums": max(total_photos_reported or 0, len(canonical_albums)),
    }
    for stat_key in ("subscribers", "followers", "likes", "posts", "views"):
        stat_val = root_info.get(stat_key)
        if stat_val is not None and (not isinstance(stat_val, str) or stat_val.strip()):
            stats[stat_key] = stat_val.strip() if isinstance(stat_val, str) else stat_val
    if total_gifs_reported is not None or canonical_gifs:
        stats["gifs"] = max(total_gifs_reported or 0, len(canonical_gifs))

    profile_hero_data = {
        "id": source_url,
        "name": name,
        "handle": root_info.get("handle") or f"@{name.lower().replace(' ', '')}",
        "tagline": tagline,
        "avatarUrl": avatar or "",
        "coverUrl": cover_backdrop,
        "verified": bool(root_info.get("verified", False)),
        "following": False,
        "stats": stats,
        "destinationFolder": f"{name} (ImageX)",
        "availableFolders": [],
        "bio_details": root_info["structured_bio"],
        "social_links": root_info["social_links"],
    }

    return {
        "profile_key": source_url,
        "source_url": source_url,
        "name": name,
        "description": tagline,
        "cover_url": avatar,
        "profile_data": profile_hero_data,
        "canonical_highlights": canonical_highlights,
        "canonical_playlists": canonical_playlists,
        "canonical_albums": canonical_albums,
        "canonical_videos": canonical_videos,
        "canonical_gifs": canonical_gifs,
        "canonical_search_gifs": canonical_search_gifs,
        "playlist_videos_map": playlist_videos_map,
        "playlists": _section(raw_playlist_items),
        "albums": _section(raw_album_items),
        "highlights": _section(raw_highlights),
        "videos": _section(raw_video_items),
        "gifs": _section(raw_gif_items),
        "search_gifs": _section(raw_search_gif_items),
    }


def assemble_video_portal_profile(
    source_url: str,
    desc: VideoPortalDescriptor | CatalogDescriptor,
    root_meta: dict,
    *,
    videos: list[dict] | None = None,
    shorts: list[dict] | None = None,
    albums: list[dict] | None = None,
    playlists: list[dict] | None = None,
    total_videos_reported: int | None = None,
    playlist_videos_map: dict | None = None,
) -> dict:
    """Assemble standardized Profile Hub manifest from generic VideoPortalDescriptor parses."""
    def _section(items):
        return {
            "status": "complete",
            "loaded_count": len(items),
            "items": items,
        }

    def _dedup(items, key="originalUrl"):
        out = []
        seen = set()
        for item in items or []:
            k = item.get(key) or item.get("url") or item.get("id")
            if not k or k in seen:
                continue
            seen.add(k)
            out.append(item)
        return out

    canon_videos = _dedup(videos or [], "originalUrl")
    canon_shorts = _dedup(shorts or [], "originalUrl")
    canon_albums = _dedup(albums or [], "originalUrl")
    canon_playlists = _dedup(playlists or [], "originalUrl")

    # Normalize URL key alongside originalUrl for frontend cards expecting item.url
    for item in (*canon_albums, *canon_playlists):
        if item.get("originalUrl") and not item.get("url"):
            item["url"] = item["originalUrl"]

    slug_tail = urlsplit(source_url).path.strip("/").rsplit("/", 1)[-1] or desc.id
    name = (root_meta.get("name") or slug_tail).strip()
    avatar = root_meta.get("avatarUrl") or ""
    banner = root_meta.get("bannerUrl") or ""
    bio = (root_meta.get("bio") or "").strip()
    entity_kind = root_meta.get("entityKind") or "creator"
    portal_info = dict(root_meta.get("portalInfo") or {})
    featured_performers = list(root_meta.get("featuredPerformers") or [])
    affiliated_channels = list(root_meta.get("affiliatedChannels") or [])
    interests = list(root_meta.get("interests") or [])
    related_entities = list(root_meta.get("relatedEntities") or [])

    topic_total = root_meta.get("topicTotalResults")
    reported_vid_num = max(
        int(total_videos_reported or 0),
        int(portal_info.get("totalFreeVideos") or 0),
        int(topic_total or 0),
        len(canon_videos),
    )
    stats: dict[str, Any] = {
        "videos": reported_vid_num,
        "playlists": len(canon_playlists),
        "albums": len(canon_albums),
    }
    if canon_shorts or portal_info.get("totalShorts"):
        stats["shorts"] = max(int(portal_info.get("totalShorts") or 0), len(canon_shorts))
        stats["gifs"] = stats["shorts"]
    if root_meta.get("subscribersCount") is not None:
        stats["subscribers"] = root_meta["subscribersCount"]
    if root_meta.get("totalViewsCount") is not None:
        stats["views"] = root_meta["totalViewsCount"]
    if portal_info.get("ratingPercent"):
        stats["rating"] = portal_info["ratingPercent"]

    highlights = []
    for item in canon_videos[:2]:
        highlights.append({
            "id": f"hl-v-{item.get('id')}",
            "title": item.get("title") or "Video",
            "subtitle": item.get("duration") or "",
            "thumbnailUrl": item.get("thumbnailUrl") or "",
            "type": "video",
            "collection_key": item.get("originalUrl") or "",
        })

    handle_clean = slug_tail.replace(" ", "")
    profile_hero_data = {
        "id": source_url,
        "name": name,
        "handle": f"@{handle_clean}",
        "source": desc.id,
        "entityKind": entity_kind,
        "tagline": bio or desc.display_name,
        "avatarUrl": avatar,
        "coverUrl": banner or avatar,
        "bannerUrl": banner,
        "verified": bool(root_meta.get("verified", False)),
        "following": False,
        "stats": stats,
        "destinationFolder": f"{name} (ImageX)",
        "availableFolders": [],
        "bio_details": {"bio": bio, **portal_info} if (bio or portal_info) else {},
        "portalInfo": portal_info,
        "featuredPerformers": featured_performers,
        "affiliatedChannels": affiliated_channels,
        "interests": interests,
        "social_links": [],
        "relatedEntities": related_entities,
    }

    return {
        "success": True,
        "profile_key": source_url,
        "source_url": source_url,
        "source": desc.id,
        "entityKind": entity_kind,
        "portalInfo": portal_info,
        "featuredPerformers": featured_performers,
        "affiliatedChannels": affiliated_channels,
        "interests": interests,
        "relatedEntities": related_entities,
        "name": name,
        "description": bio,
        "cover_url": avatar,
        "profile_data": profile_hero_data,
        "canonical_highlights": highlights,
        "canonical_playlists": canon_playlists,
        "canonical_albums": canon_albums,
        "canonical_videos": canon_videos,
        "canonical_shorts": canon_shorts,
        "canonical_gifs": canon_shorts,
        "canonical_search_gifs": [],
        "playlist_videos_map": playlist_videos_map or {},
        "playlists": _section(canon_playlists),
        "albums": _section(canon_albums),
        "highlights": _section(highlights),
        "videos": _section(canon_videos),
        "shorts": _section(canon_shorts),
        "gifs": _section(canon_shorts),
        "search_gifs": _section([]),
    }


def assemble_catalog_profile(
    descriptor: CatalogDescriptor, profile: dict, collections: list[dict], *, pending: bool, incomplete: bool = False,
) -> dict:
    albums = []
    for entry in collections:
        url = entry["url"]
        albums.append({
            **entry,
            "id": f"album-{hashlib.sha256(url.encode()).hexdigest()[:24]}",
            "updatedAt": entry.get("updatedAt") or "",
            "photoCount": entry.get("photoCount"),
        })
    manifest = assemble_video_portal_profile(profile["source_url"], descriptor, profile, albums=albums)
    manifest["discovery_pending"] = pending
    manifest["discovery_errors"] = ["albums"] if incomplete else []
    manifest["canonical_highlights"] = [
        {"id": album["id"], "title": album["title"], "thumbnailUrl": album["thumbnailUrl"], "type": "album"}
        for album in albums[:2]
    ]
    return manifest


def parse_profile_page(
    source_url,
    html,
    extra_video_soups=None,
    photos_html=None,
    playlists_html=None,
    first_playlist_videos=None,
    gifs_html=None,
    search_gifs_html=None,
):
    """Parses profile root page with platform-specific auto-detection."""
    if isinstance(html, dict) and "videos" in html and "structured_bio" in html:
        root_info = html
        is_youtube = root_info.get("platform") == "youtube"
        is_portal_tube = root_info.get("platform") == "portal_tube"
        is_portal_state = root_info.get("platform") == "portal_state"
        is_portal_grid = not is_youtube and not is_portal_tube and not is_portal_state
        root_tree = None
    else:
        converted = _to_lexbor_or_str(html)
        root_tree = converted if isinstance(converted, LexborHTMLParser) else LexborHTMLParser(converted if isinstance(converted, str) else "")
        html_str = html if isinstance(html, str) else (root_tree.html or "")
        netloc = urlsplit(source_url).netloc.lower()
        is_youtube = is_youtube_channel_url(source_url) or (
            is_youtube_host(source_url) and "ytInitialData" in html_str
        )
        is_portal_tube = not is_youtube and (
            is_portal_tube_profile_url(source_url)
            or is_portal_tube_host(source_url)
        )
        is_portal_state = not is_youtube and not is_portal_tube and (
            is_portal_state_profile_url(source_url)
            or is_portal_state_host(source_url)
        )
        is_portal_grid = not is_youtube and not is_portal_tube and not is_portal_state and (
            native_adapter_matches("portal_grid", source_url)
            or "portal_grid" in netloc
        )
        if not (is_youtube or is_portal_tube or is_portal_state or is_portal_grid):
            vp_probe = find_connector_for_url(source_url)
            if not isinstance(vp_probe, VideoPortalDescriptor) or not (vp_probe.profile or {}):
                structural = detect_structural_profile_platform(html_str, root_tree)
                if structural == "portal_state":
                    is_portal_state = True
                elif structural == "portal_tube":
                    is_portal_tube = True
                elif structural == "portal_grid":
                    is_portal_grid = True
        root_info = None

    if not is_youtube and not is_portal_tube and not is_portal_state and not is_portal_grid:
        vp_conn = find_connector_for_url(source_url)
        if isinstance(vp_conn, VideoPortalDescriptor):
            html_str = html if isinstance(html, str) else (root_tree.html if root_tree is not None else "")
            if isinstance(html, dict) and "metadata" in html:
                vp_root = html["metadata"]
                vp_videos = list(html.get("videos") or [])
            else:
                vp_root = parse_portal_profile_root(html_str, source_url, vp_conn)
                vp_videos = parse_portal_video_cards(html_str, source_url, vp_conn)
            for item in extra_video_soups or []:
                if isinstance(item, list):
                    vp_videos.extend(item)
                elif isinstance(item, tuple) and item:
                    vp_videos.extend(item[0])
                elif isinstance(item, str):
                    vp_videos.extend(parse_portal_video_cards(item, source_url, vp_conn))
            vp_albums = []
            if isinstance(photos_html, list):
                vp_albums = photos_html
            elif isinstance(photos_html, str):
                vp_albums = parse_portal_albums(photos_html, source_url, vp_conn)
            vp_playlists = []
            if isinstance(playlists_html, list):
                for entry in playlists_html:
                    if isinstance(entry, dict):
                        vp_playlists.append(entry)
                    elif isinstance(entry, str):
                        vp_playlists.extend(parse_portal_playlists(entry, source_url, vp_conn, vp_root.get("avatarUrl", "")))
            vp_shorts = list(gifs_html) if isinstance(gifs_html, list) else []
            return assemble_video_portal_profile(
                source_url,
                vp_conn,
                vp_root,
                videos=vp_videos,
                shorts=vp_shorts,
                albums=vp_albums,
                playlists=vp_playlists,
            )

    if is_youtube:
        if root_info is None:
            root_info = extract_youtube_root_lexbor(source_url, html if isinstance(html, str) else root_tree)

        video_batches = []
        for item in extra_video_soups or []:
            if isinstance(item, tuple) and len(item) == 2:
                video_batches.append(item)
            else:
                video_batches.append(extract_youtube_videos_lexbor(source_url, _to_lexbor_or_str(item)))

        if photos_html is not None:
            if isinstance(photos_html, tuple) and len(photos_html) == 2:
                albums_pair = photos_html
            else:
                albums_pair = extract_youtube_albums_lexbor(source_url, _to_lexbor_or_str(photos_html))
        else:
            albums_pair = extract_youtube_albums_lexbor(source_url, html if isinstance(html, str) else root_tree)

        playlist_batches = []
        pl_items = playlists_html if isinstance(playlists_html, list) else ([playlists_html] if playlists_html else [])
        avatar = root_info.get("avatar") or ""
        for ph in pl_items:
            if not ph:
                continue
            if isinstance(ph, tuple) and len(ph) >= 2:
                playlist_batches.append((ph[0], ph[1]))
            else:
                c_pl, r_pl, _ = extract_youtube_playlists_lexbor(
                    source_url, root_info.get("name", ""), _to_lexbor_or_str(ph), avatar
                )
                playlist_batches.append((c_pl, r_pl))

        return assemble_portal_grid_profile(
            source_url,
            root_info,
            video_batches,
            albums_pair,
            playlist_batches,
            first_playlist_videos=first_playlist_videos,
        )

    if is_portal_tube:
        if root_info is None:
            root_info = extract_portal_tube_root_lexbor(source_url, html if isinstance(html, str) else root_tree)

        video_batches = []
        for item in extra_video_soups or []:
            if isinstance(item, tuple) and len(item) == 2:
                video_batches.append(item)
            else:
                video_batches.append(extract_portal_tube_videos_lexbor(source_url, _to_lexbor_or_str(item)))

        if photos_html is not None:
            if isinstance(photos_html, tuple) and len(photos_html) == 2:
                albums_pair = photos_html
            else:
                albums_pair = extract_portal_tube_albums_lexbor(source_url, _to_lexbor_or_str(photos_html))
        else:
            albums_pair = ([], [])

        playlist_batches = []
        pl_items = playlists_html if isinstance(playlists_html, list) else ([playlists_html] if playlists_html else [])
        avatar = root_info.get("avatar") or ""
        for ph in pl_items:
            if not ph:
                continue
            if isinstance(ph, tuple) and len(ph) >= 2:
                playlist_batches.append((ph[0], ph[1]))
            else:
                c_pl, r_pl = extract_portal_tube_playlists_lexbor(source_url, _to_lexbor_or_str(ph), avatar)
                playlist_batches.append((c_pl, r_pl))

        gifs_pair = None
        if gifs_html is not None:
            if isinstance(gifs_html, tuple) and len(gifs_html) >= 2:
                gifs_pair = gifs_html
            else:
                gifs_pair = extract_portal_tube_gifs_lexbor(source_url, _to_lexbor_or_str(gifs_html))

        search_gifs_pair = None
        if search_gifs_html is not None:
            if isinstance(search_gifs_html, tuple) and len(search_gifs_html) >= 2:
                search_gifs_pair = search_gifs_html
            else:
                search_gifs_pair = extract_portal_tube_gifs_lexbor(source_url, _to_lexbor_or_str(search_gifs_html))

        return assemble_portal_grid_profile(
            source_url,
            root_info,
            video_batches,
            albums_pair,
            playlist_batches,
            first_playlist_videos=first_playlist_videos,
            gifs_pair=gifs_pair,
            search_gifs_pair=search_gifs_pair,
        )

    if is_portal_state:
        if root_info is None:
            root_info = extract_portal_state_root_lexbor(source_url, html if isinstance(html, str) else root_tree)

        video_batches = []
        for item in extra_video_soups or []:
            if isinstance(item, tuple) and len(item) == 2:
                video_batches.append(item)
            else:
                video_batches.append(extract_portal_state_videos_lexbor(source_url, _to_lexbor_or_str(item)))

        if photos_html is not None:
            if isinstance(photos_html, tuple) and len(photos_html) == 2:
                albums_pair = photos_html
            else:
                albums_pair = extract_portal_state_albums_lexbor(source_url, _to_lexbor_or_str(photos_html))
        else:
            albums_pair = root_info.get("albums") or ([], [])

        playlist_batches = []
        pl_items = playlists_html if isinstance(playlists_html, list) else ([playlists_html] if playlists_html else [])
        for ph in pl_items:
            if not ph:
                continue
            if isinstance(ph, tuple) and len(ph) >= 2:
                playlist_batches.append((ph[0], ph[1]))
            elif isinstance(ph, list):
                playlist_batches.append((ph, []))

        gifs_pair = None
        if gifs_html is not None:
            if isinstance(gifs_html, tuple) and len(gifs_html) == 2:
                gifs_pair = gifs_html
            elif isinstance(gifs_html, list):
                gifs_pair = (gifs_html, [])
            else:
                shorts_res = extract_portal_state_shorts_lexbor(source_url, _to_lexbor_or_str(gifs_html))
                if isinstance(shorts_res, tuple) and len(shorts_res) == 2:
                    gifs_pair = shorts_res
                else:
                    gifs_pair = (shorts_res, [])

        return assemble_portal_grid_profile(
            source_url,
            root_info,
            video_batches,
            albums_pair,
            playlist_batches,
            first_playlist_videos=first_playlist_videos,
            gifs_pair=gifs_pair,
        )

    if is_portal_grid:
        if root_info is None:
            root_info = extract_portal_grid_root_lexbor(source_url, root_tree)

        video_batches = []
        for item in extra_video_soups or []:
            if isinstance(item, tuple) and len(item) == 2:
                video_batches.append(item)
            else:
                video_batches.append(extract_portal_grid_videos_lexbor(source_url, _to_lexbor_or_str(item)))

        if photos_html is not None:
            if isinstance(photos_html, tuple) and len(photos_html) == 2:
                albums_pair = photos_html
            else:
                albums_pair = extract_portal_grid_albums_lexbor(source_url, _to_lexbor_or_str(photos_html))
        else:
            albums_pair = extract_portal_grid_albums_lexbor(source_url, root_tree) if root_tree is not None else ([], [])

        playlist_batches = []
        pl_items = playlists_html if isinstance(playlists_html, list) else ([playlists_html] if playlists_html else [])
        avatar = root_info.get("avatar") or ""
        for ph in pl_items:
            if not ph:
                continue
            if isinstance(ph, tuple) and len(ph) >= 2:
                playlist_batches.append((ph[0], ph[1]))
            else:
                c_pl, r_pl, _ = extract_portal_grid_playlists_lexbor(source_url, "", _to_lexbor_or_str(ph), avatar)
                playlist_batches.append((c_pl, r_pl))

        return assemble_portal_grid_profile(
            source_url,
            root_info,
            video_batches,
            albums_pair,
            playlist_batches,
            first_playlist_videos=first_playlist_videos,
        )

    return extract_generic_profile_lexbor(source_url, root_tree)


def _pinterest_pin_to_media_card(pin: dict, *, source_page: str, idx: int) -> dict:
    """Converte um item de Pin do pinterest_service em MediaItemCard do Profile Hub."""
    from urllib.parse import quote as _quote
    from .pinterest_service import upgrade_pinimg_to_original

    pin_id = str(pin.get("id") or pin.get("pin_id") or idx)
    pin_url = str(pin.get("pin_url") or pin.get("url") or f"https://www.pinterest.com/pin/{pin_id}/")
    title = (pin.get("title") or pin.get("description") or f"Pin {pin_id}").strip()[:140]
    raw_thumb = pin.get("thumbnail_url") or pin.get("poster_url") or pin.get("image_url") or pin.get("original_url") or ""
    thumb_orig = upgrade_pinimg_to_original(raw_thumb) if raw_thumb else ""
    media_kind = (pin.get("media_type") or pin.get("type") or "photo").lower()
    is_video = media_kind == "video" or bool(pin.get("is_video"))
    is_gif = (not is_video) and (
        media_kind == "gif"
        or bool(pin.get("is_gif"))
        or (pin.get("original_url") or "").lower().split("?")[0].endswith(".gif")
    )

    if is_video:
        video_direct = pin.get("video_mp4_url") or pin.get("video_stream_url") or pin.get("video_url") or pin.get("video_hls_url") or ""
        stream_target = video_direct or pin_url
        stream_url = (
            f"/api/proxy-video-stream?url={_quote(stream_target, safe='')}&referer={_quote(pin_url, safe='')}"
            if stream_target
            else ""
        )
        dur_s = float(pin.get("duration_seconds") or 0.0)
        dur_str = f"{int(dur_s)//60}:{int(dur_s)%60:02d}" if dur_s > 0 else ""
        w = int(pin.get("width") or 0) or None
        h = int(pin.get("height") or 0) or None
        return {
            "id": f"v-pin-{pin_id}",
            "title": title,
            "thumbnailUrl": thumb_orig,
            "duration": dur_str,
            "resolution": f"{w}x{h}" if (w and h) else "",
            "metadataStatus": "fetched",
            "uploadedAt": str(pin.get("created_at") or ""),
            "timeAgo": str(pin.get("created_at") or ""),
            "type": "video",
            "streamUrl": stream_url,
            "originalUrl": pin_url,
            "pageUrl": pin_url,
            "sourcePage": source_page,
            "isResolvedOriginal": True,
            "format": pin.get("format") or "mp4",
            "width": w,
            "height": h,
            "uploader": pin.get("author") or "",
        }

    orig_img = upgrade_pinimg_to_original(pin.get("original_url") or pin.get("image_url") or raw_thumb)
    fmt = "gif" if is_gif else (pin.get("format") or ("png" if orig_img.lower().endswith(".png") else "jpg"))
    stream_url = (
        f"/api/proxy-image?url={_quote(orig_img, safe='')}&referer={_quote(pin_url, safe='')}"
        if orig_img
        else ""
    )
    return {
        "id": f"{'gif' if is_gif else 'ph'}-pin-{pin_id}",
        "title": title,
        "thumbnailUrl": thumb_orig or orig_img,
        "metadataStatus": "fetched",
        "uploadedAt": str(pin.get("created_at") or ""),
        "timeAgo": str(pin.get("created_at") or ""),
        "type": "gif" if is_gif else "photo",
        "streamUrl": stream_url,
        "originalUrl": orig_img or pin_url,
        "pageUrl": pin_url,
        "sourcePage": source_page,
        "isResolvedOriginal": True,
        "format": fmt,
        "width": int(pin.get("width") or 0) or None,
        "height": int(pin.get("height") or 0) or None,
        "uploader": pin.get("author") or "",
    }


def assemble_pinterest_profile(
    source_url: str,
    profile_payload: dict,
    *,
    discovery_errors: list[str] | None = None,
    discovery_pending: bool = False,
) -> dict:
    """Monta o manifest padronizado do Profile Hub para um perfil Pinterest."""
    from .pinterest_service import upgrade_pinimg_to_original

    username = (profile_payload.get("username") or "").strip().lstrip("@")
    canonical_url = (profile_payload.get("url") or source_url).rstrip("/")
    name = (profile_payload.get("full_name") or profile_payload.get("name") or username or "Pinterest").strip()
    handle = f"@{username}" if username else f"@{name.lower().replace(' ', '')}"
    bio = (profile_payload.get("bio") or profile_payload.get("about") or "").strip()
    avatar = upgrade_pinimg_to_original(profile_payload.get("avatar_url") or "")
    banner = upgrade_pinimg_to_original(profile_payload.get("banner_url") or "")

    canonical_videos: list[dict] = []
    raw_videos: list[dict] = []
    canonical_gifs: list[dict] = []
    raw_gifs: list[dict] = []
    photo_pins: list[dict] = []
    seen_pin_ids: set[str] = set()

    for idx, pin in enumerate(profile_payload.get("pins") or [], start=1):
        pid = str(pin.get("id") or pin.get("pin_id") or pin.get("url") or idx)
        if pid in seen_pin_ids:
            continue
        seen_pin_ids.add(pid)
        card = _pinterest_pin_to_media_card(pin, source_page=canonical_url, idx=idx)
        if card["type"] == "video":
            canonical_videos.append(card)
            raw_videos.append({
                "key": card["originalUrl"],
                "source_url": card["originalUrl"],
                "title": card["title"],
                "cover_url": card["thumbnailUrl"],
            })
        elif card["type"] == "gif":
            canonical_gifs.append(card)
            raw_gifs.append({
                "key": card["originalUrl"],
                "source_url": card["pageUrl"] or card["originalUrl"],
                "title": card["title"],
                "cover_url": card["thumbnailUrl"],
            })
        else:
            photo_pins.append(card)

    canonical_albums: list[dict] = []
    raw_albums: list[dict] = []
    seen_boards: set[str] = set()

    for idx, board in enumerate(profile_payload.get("boards") or [], start=1):
        board_url = (board.get("url") or "").strip()
        if not board_url or board_url in seen_boards:
            continue
        seen_boards.add(board_url)
        board_id = str(board.get("id") or idx)
        board_thumb = upgrade_pinimg_to_original(board.get("cover_url") or "") or avatar
        pin_count = board.get("pin_count")
        card = {
            "id": f"alb-pin-board-{board_id}",
            "title": (board.get("name") or board.get("title") or f"Board {idx}").strip(),
            "photoCount": int(pin_count) if isinstance(pin_count, int) else None,
            "loadedCount": 0,
            "paginationComplete": False,
            "isComplete": False,
            "updatedAt": str(board.get("updated_at") or ""),
            "thumbnailUrl": board_thumb,
            "category": "Board",
            "url": board_url,
            "metadataStatus": "fetched",
        }
        canonical_albums.append(card)
        raw_albums.append({
            "key": board_url,
            "source_url": board_url,
            "title": card["title"],
            "cover_url": board_thumb,
            "provenance": {"page_url": canonical_url, "evidence": "pinterest board", "ownership": "verified"},
        })

    total_pins_reported = profile_payload.get("pin_count")
    all_pins_loaded = len(photo_pins) + len(canonical_gifs) + len(canonical_videos)
    if all_pins_loaded > 0 or (isinstance(total_pins_reported, int) and total_pins_reported > 0):
        all_pins_url = f"{canonical_url}/_pins/"
        all_pins_thumb = (
            (photo_pins[0]["thumbnailUrl"] if photo_pins else "")
            or (canonical_videos[0]["thumbnailUrl"] if canonical_videos else "")
            or (canonical_gifs[0]["thumbnailUrl"] if canonical_gifs else "")
            or avatar
        )
        all_card = {
            "id": "alb-pin-all",
            "title": f"Todos os Pins — {name}",
            "photoCount": max(int(total_pins_reported or 0), all_pins_loaded),
            "loadedCount": all_pins_loaded,
            "paginationComplete": False,
            "isComplete": False,
            "updatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
            "thumbnailUrl": all_pins_thumb,
            "category": "Pins",
            "url": all_pins_url,
            "metadataStatus": "fetched",
        }
        canonical_albums.insert(0, all_card)
        raw_albums.insert(0, {
            "key": all_pins_url,
            "source_url": all_pins_url,
            "title": all_card["title"],
            "cover_url": all_pins_thumb,
            "provenance": {"page_url": canonical_url, "evidence": "pinterest all pins", "ownership": "verified"},
        })

    if canonical_gifs:
        gifs_url = f"{canonical_url}/_gifs/"
        gif_thumb = canonical_gifs[0].get("thumbnailUrl") or avatar
        gif_card = {
            "id": "alb-gifs",
            "title": f"GIFs — {name}",
            "photoCount": len(canonical_gifs),
            "loadedCount": len(canonical_gifs),
            "paginationComplete": True,
            "isComplete": True,
            "updatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
            "thumbnailUrl": gif_thumb,
            "category": "GIFs",
            "url": gifs_url,
            "metadataStatus": "fetched",
        }
        canonical_albums.append(gif_card)
        raw_albums.append({
            "key": gifs_url,
            "source_url": gifs_url,
            "title": gif_card["title"],
            "cover_url": gif_thumb,
            "provenance": {"page_url": canonical_url, "evidence": "pinterest gifs", "ownership": "verified"},
        })

    canonical_highlights: list[dict] = []
    raw_highlights: list[dict] = []
    for idx, v in enumerate(canonical_videos[:2]):
        canonical_highlights.append({
            "id": f"hl-pin-v{idx + 1}",
            "title": v["title"],
            "subtitle": v.get("duration") or "Video Pin",
            "tag": "video",
            "countLabel": v.get("duration") or "",
            "thumbnailUrl": v["thumbnailUrl"],
            "type": "video",
            "duration": v.get("duration") or "",
            "isHero": idx == 0,
        })
        raw_highlights.append({
            "kind": "video",
            "media_key": v["originalUrl"],
            "source_url": v["originalUrl"],
            "title": v["title"],
            "cover_url": v["thumbnailUrl"],
            "evidence": "pinterest video pin",
        })
    for idx, a in enumerate(canonical_albums[:2]):
        canonical_highlights.append({
            "id": f"hl-pin-a{idx + 1}",
            "title": a["title"],
            "subtitle": str(a["photoCount"]) if a["photoCount"] is not None else "",
            "tag": "album",
            "countLabel": str(a["photoCount"]) if a["photoCount"] is not None else "",
            "thumbnailUrl": a["thumbnailUrl"],
            "type": "album",
            "isHero": not canonical_highlights and idx == 0,
        })
        raw_highlights.append({
            "kind": "album",
            "collection_key": a["url"],
            "evidence": "pinterest board",
        })

    cover_backdrop = (
        banner
        or (canonical_albums[0]["thumbnailUrl"] if canonical_albums else "")
        or (canonical_videos[0]["thumbnailUrl"] if canonical_videos else "")
        or avatar
    )
    stats = {
        "videos": len(canonical_videos),
        "playlists": 0,
        "albums": len(canonical_albums),
    }
    if canonical_gifs:
        stats["gifs"] = len(canonical_gifs)
    if profile_payload.get("follower_count") is not None:
        stats["followers"] = profile_payload["follower_count"]
    if total_pins_reported is not None:
        stats["posts"] = total_pins_reported

    social_links = {}
    if profile_payload.get("website_url"):
        social_links["website"] = profile_payload["website_url"]

    profile_hero_data = {
        "id": canonical_url,
        "name": name,
        "handle": handle,
        "tagline": bio,
        "avatarUrl": avatar,
        "coverUrl": cover_backdrop,
        "site": "pinterest",
        "verified": bool(profile_payload.get("verified", False)),
        "following": False,
        "stats": stats,
        "destinationFolder": f"{name} (Pinterest)",
        "availableFolders": [],
        "bio_details": {},
        "social_links": social_links,
    }

    return {
        "profile_key": canonical_url,
        "source_url": canonical_url,
        "name": name,
        "description": bio,
        "cover_url": avatar,
        "profile_data": profile_hero_data,
        "canonical_highlights": canonical_highlights,
        "canonical_playlists": [],
        "canonical_albums": canonical_albums,
        "canonical_videos": canonical_videos,
        "canonical_gifs": canonical_gifs,
        "playlist_videos_map": {},
        "playlists": _section([]),
        "albums": _section(raw_albums),
        "highlights": _section(raw_highlights),
        "videos": _section(raw_videos),
        "gifs": _section(raw_gifs),
        "discovery_errors": list(discovery_errors or []),
        "discovery_pending": discovery_pending,
    }
