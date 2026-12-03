"""Public Spotify playlist/album link normalizer and full public reader (Phase 6 / F2).

Zero OAuth/API keys, zero new external dependencies (uses httpx + stdlib + bundled Playwright).
Honest completeness guarantees (Plano 2 §8 I1):
- Private/login-walled lists raise SpotifySourceNotPublicError (HTTP 403 `source_not_public`).
- Public playlists >100 tracks are paginated completely via Spotify's public web page GraphQL
  (`fetchPlaylist` / `getAlbum`) so 100% of tracks, cover art, description, and track covers
  are extracted in exact sequential order.
- Falls back gracefully to the `/embed/` HTML reader when Playwright is unavailable or when a
  custom `client_factory` is injected (unit tests).
"""
from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
import html as html_lib
import ipaddress
import json
import os
import re
import socket
from typing import Any, Callable
from urllib.parse import urljoin, urlsplit

import httpx

_SPOTIFY_HOSTS = frozenset({"open.spotify.com", "play.spotify.com"})
_SPOTIFY_SHORT_HOSTS = frozenset({"spotify.link", "spoti.fi"})
_SPOTIFY_ID_RE = re.compile(r"^[A-Za-z0-9]{22}$")
_NEXT_DATA_RE = re.compile(
    r'<script[^>]+id=["\']__NEXT_DATA__["\'][^>]*>(.*?)</script>',
    re.IGNORECASE | re.DOTALL,
)
_HTML_TAG_RE = re.compile(r"<[^>]+>")
_MAX_HTML_BYTES = 2 * 1024 * 1024  # 2 MiB
_MAX_REDIRECT_HOPS = 5
_MAX_PUBLIC_TRACKS = 2000
_BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)


class SpotifyLinkError(ValueError):
    pass


class SpotifySourceNotPublicError(PermissionError):
    pass


class SpotifyFetchError(RuntimeError):
    pass


def _is_forbidden_ip(ip_str: str) -> bool:
    try:
        ip = ipaddress.ip_address(ip_str.strip("[]"))
    except ValueError:
        return True
    return (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    )


def _assert_safe_https_host(url: str, allowed_hosts: frozenset[str]) -> str:
    parts = urlsplit((url or "").strip())
    if (
        parts.scheme != "https"
        or not parts.hostname
        or parts.username is not None
        or parts.password is not None
        or parts.port not in (None, 443)
    ):
        raise SpotifyLinkError("invalid_spotify_link")
    host = parts.hostname.lower()
    if host not in allowed_hosts:
        raise SpotifyLinkError("invalid_spotify_host")
    try:
        infos = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    except OSError as exc:
        raise SpotifyFetchError("spotify_dns_failed") from exc
    for info in infos:
        if info[4] and _is_forbidden_ip(str(info[4][0])):
            raise SpotifyLinkError("spotify_ssrf_blocked")
    return parts.geturl()


def parse_spotify_link(raw_url: str) -> tuple[str, str]:
    """Extract (entity_kind, spotify_id) from a normalized open.spotify.com URL.

    Returns ('playlist' | 'album', id_22_chars).
    """
    parts = urlsplit((raw_url or "").strip())
    if (
        parts.scheme != "https"
        or not parts.hostname
        or parts.hostname.lower() not in _SPOTIFY_HOSTS
        or parts.username is not None
        or parts.password is not None
        or parts.port not in (None, 443)
    ):
        raise SpotifyLinkError("invalid_spotify_link")
    segs = [s for s in parts.path.split("/") if s]
    # Strip optional locale prefix (e.g. /intl-pt/playlist/...) or /embed/
    while segs and (segs[0].startswith("intl-") or segs[0] == "embed"):
        segs.pop(0)
    if len(segs) >= 2 and segs[0] in ("playlist", "album") and _SPOTIFY_ID_RE.fullmatch(segs[1]):
        return segs[0], segs[1]
    raise SpotifyLinkError("invalid_spotify_link")


def is_spotify_short_link(raw_url: str) -> bool:
    try:
        parts = urlsplit((raw_url or "").strip())
        return parts.scheme == "https" and (parts.hostname or "").lower() in _SPOTIFY_SHORT_HOSTS
    except ValueError:
        return False


def resolve_spotify_short_link(
    raw_url: str,
    *,
    client_factory: Callable[[], httpx.Client] | None = None,
) -> tuple[str, str]:
    """Safely resolve a spotify.link / spoti.fi short URL with per-hop HTTPS + anti-SSRF checks."""
    current = raw_url.strip()
    allowed = _SPOTIFY_SHORT_HOSTS | _SPOTIFY_HOSTS
    factory = client_factory or (lambda: httpx.Client(timeout=6.0, follow_redirects=False, trust_env=False))
    with factory() as client:
        for _ in range(_MAX_REDIRECT_HOPS + 1):
            parts = urlsplit(current)
            if (parts.hostname or "").lower() in _SPOTIFY_HOSTS:
                return parse_spotify_link(current)
            safe_url = _assert_safe_https_host(current, allowed)
            try:
                res = client.get(safe_url, headers={"User-Agent": "Mozilla/5.0"})
            except httpx.HTTPError as exc:
                raise SpotifyFetchError("spotify_short_link_unavailable") from exc
            if res.status_code in (301, 302, 303, 307, 308):
                loc = res.headers.get("location")
                if not loc:
                    raise SpotifyLinkError("invalid_spotify_redirect")
                current = urljoin(safe_url, loc)
                continue
            break
    return parse_spotify_link(current)


def _split_version_tag(raw_title: str) -> tuple[str, str | None]:
    clean = (raw_title or "").strip()
    m = re.match(r"^(.*?)\s*\(([^()]{2,64})\)\s*$", clean)
    if not m:
        return clean, None
    tag = m.group(2).strip()
    if any(
        k in tag.lower()
        for k in ("original", "demo", "remix", "remaster", "live", "acoustic", "version", "edit", "mix", "slowed", "sped")
    ):
        return m.group(1).strip(), tag
    return clean, None


def _clean_description(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    text = html_lib.unescape(_HTML_TAG_RE.sub("", raw)).strip()
    return text[:500]


def _pick_best_image_url(sources: Any) -> str | None:
    if not isinstance(sources, list):
        return None
    best_url: str | None = None
    best_score = -1
    for src in sources:
        if not isinstance(src, dict):
            continue
        url = str(src.get("url") or "").strip()
        if not url.startswith("https://"):
            continue
        w = src.get("width") or src.get("maxWidth") or 300
        try:
            score = int(w)
        except Exception:
            score = 300
        # Prefer crisp 300-640px covers
        if score > best_score:
            best_score = score
            best_url = url
    return best_url


def extract_spotify_embed_data(html: str, *, entity_kind: str, entity_id: str) -> dict[str, Any]:
    """Parse Spotify embed HTML `__NEXT_DATA__` into normalized import rows."""
    m = _NEXT_DATA_RE.search(html or "")
    if not m:
        raise SpotifySourceNotPublicError("source_not_public")
    try:
        blob = json.loads(m.group(1))
    except json.JSONDecodeError as exc:
        raise SpotifyFetchError("spotify_embed_invalid_json") from exc

    entity = (
        blob.get("props", {})
        .get("pageProps", {})
        .get("state", {})
        .get("data", {})
        .get("entity")
    )
    if not isinstance(entity, dict):
        raise SpotifySourceNotPublicError("source_not_public")

    title = str(entity.get("name") or entity.get("title") or entity_id).strip()[:300]
    description = _clean_description(entity.get("description"))
    cover_url = (
        _pick_best_image_url((entity.get("visualIdentity") or {}).get("image"))
        or _pick_best_image_url((entity.get("coverArt") or {}).get("sources"))
    )
    track_list = entity.get("trackList")
    if not isinstance(track_list, list):
        raise SpotifySourceNotPublicError("source_not_public")

    raw_total = entity.get("trackCount") or entity.get("totalTracks")
    total_hint = int(raw_total) if isinstance(raw_total, int) and raw_total >= len(track_list) else None

    rows: list[dict[str, Any]] = []
    for idx, item in enumerate(track_list, start=1):
        if not isinstance(item, dict):
            continue
        raw_title = str(item.get("title") or "").strip()[:300]
        base_title, version_tag = _split_version_tag(raw_title)
        subtitle = str(item.get("subtitle") or "").strip()
        artists = [a.strip() for a in subtitle.split(",") if a.strip()] if subtitle else []
        uri = str(item.get("uri") or "").strip()
        is_episode = uri.startswith("spotify:episode:") or item.get("entityType") == "episode"
        is_playable = item.get("isPlayable", True) is not False
        dur = item.get("duration")
        duration_ms = int(dur) if isinstance(dur, (int, float)) and dur > 0 else None
        rows.append({
            "origin_entry_id": uri or f"sp_{entity_id}_{idx}",
            "position": idx,
            "kind": "episode" if is_episode else ("song" if is_playable and raw_title else "unavailable"),
            "title": base_title or raw_title,
            "raw_title": raw_title,
            "version_tag": version_tag,
            "artists": artists,
            "featuring": [],
            "album": str(item.get("albumName") or "").strip() or None,
            "isrc": str(item.get("isrc") or "").strip() or None,
            "duration_ms": duration_ms,
            "cover_url": None,
        })

    # Honest completeness check: if total_hint > len(rows), embed window is partial!
    is_partial = total_hint is not None and len(rows) < total_hint
    access = "partial" if is_partial else ("public" if rows else "unavailable")

    return {
        "provider": "spotify",
        "entity_kind": entity_kind,
        "entity_id": entity_id,
        "title": title,
        "description": description,
        "cover_url": cover_url,
        "total_hint": total_hint if total_hint is not None else len(rows),
        "items": rows,
        "access": access,
        "enumeration_complete": not is_partial and len(rows) > 0,
    }


def _parse_pathfinder_playlist_items(raw_items: list[dict[str, Any]], entity_id: str) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for idx, wrapper in enumerate(raw_items, start=1):
        if not isinstance(wrapper, dict):
            continue
        item_v2 = wrapper.get("itemV2") or {}
        data = item_v2.get("data") if isinstance(item_v2, dict) else None
        if not isinstance(data, dict):
            rows.append({
                "origin_entry_id": f"sp_{entity_id}_{idx}",
                "position": idx,
                "kind": "unavailable",
                "title": "Unavailable track",
                "raw_title": "",
                "version_tag": None,
                "artists": [],
                "featuring": [],
                "album": None,
                "isrc": None,
                "duration_ms": None,
                "cover_url": None,
            })
            continue

        typename = str(data.get("__typename") or "")
        uri = str(data.get("uri") or "").strip()
        is_episode = "Episode" in typename or uri.startswith("spotify:episode:")
        raw_title = str(data.get("name") or "").strip()[:300]
        base_title, version_tag = _split_version_tag(raw_title)

        artists_block = data.get("artists") or {}
        artist_items = artists_block.get("items") if isinstance(artists_block, dict) else []
        artists: list[str] = []
        for a in artist_items or []:
            if isinstance(a, dict):
                name = str(((a.get("profile") or {}).get("name")) or a.get("name") or "").strip()
                if name:
                    artists.append(name)

        album_block = data.get("albumOfTrack") or {}
        album_name = str(album_block.get("name") or "").strip() or None if isinstance(album_block, dict) else None
        cover_sources = ((album_block.get("coverArt") or {}).get("sources")) if isinstance(album_block, dict) else None
        track_cover = _pick_best_image_url(cover_sources)

        dur_block = data.get("trackDuration") or data.get("duration") or {}
        dur_ms_raw = dur_block.get("totalMilliseconds") if isinstance(dur_block, dict) else None
        duration_ms = int(dur_ms_raw) if isinstance(dur_ms_raw, (int, float)) and dur_ms_raw > 0 else None

        playability = data.get("playability") or {}
        is_playable = True if not isinstance(playability, dict) else (playability.get("playable", True) is not False)

        rows.append({
            "origin_entry_id": uri or f"sp_{entity_id}_{idx}",
            "position": idx,
            "kind": "episode" if is_episode else ("song" if raw_title and is_playable else ("song" if raw_title else "unavailable")),
            "title": base_title or raw_title,
            "raw_title": raw_title,
            "version_tag": version_tag,
            "artists": artists,
            "featuring": [],
            "album": album_name,
            "isrc": None,
            "duration_ms": duration_ms,
            "cover_url": track_cover,
        })
    return rows


async def _fetch_spotify_public_full_async(entity_kind: str, entity_id: str) -> dict[str, Any] | None:
    """Load public Spotify web page in headless Chromium & paginate 100% of playlist/album tracks."""
    from playwright.async_api import async_playwright

    target_url = f"https://open.spotify.com/{entity_kind}/{entity_id}"
    pf_req: dict[str, dict[str, Any]] = {}
    captured_entity: dict[str, Any] = {}
    not_found_flag = False

    async with async_playwright() as p:
        browser = await p.chromium.launch(headless=True)
        try:
            context = await browser.new_context(user_agent=_BROWSER_UA, locale="pt-BR")
            page = await context.new_page()

            async def on_req(req: Any) -> None:
                if "api-partner.spotify.com/pathfinder/v2/query" in req.url and req.method == "POST":
                    try:
                        post = req.post_data_json
                        if isinstance(post, dict) and post.get("operationName") in (
                            "fetchPlaylist",
                            "fetchPlaylistContents",
                            "getAlbum",
                        ):
                            pf_req[post["operationName"]] = {
                                "url": req.url,
                                "headers": dict(req.headers),
                                "body": post,
                            }
                    except Exception:
                        pass

            async def on_resp(resp: Any) -> None:
                nonlocal not_found_flag
                if "api-partner.spotify.com/pathfinder/v2/query" in resp.url and resp.status == 200:
                    try:
                        body = await resp.json()
                        data = body.get("data") or {}
                        pl = data.get("playlistV2")
                        if isinstance(pl, dict):
                            if pl.get("__typename") == "NotFound":
                                not_found_flag = True
                            elif pl.get("content") and pl.get("name"):
                                captured_entity["playlist"] = pl
                        alb = data.get("albumUnion")
                        if isinstance(alb, dict):
                            if alb.get("__typename") == "NotFound":
                                not_found_flag = True
                            elif alb.get("tracksV2") and alb.get("name"):
                                captured_entity["album"] = alb
                    except Exception:
                        pass

            page.on("request", on_req)
            page.on("response", on_resp)

            await page.goto(target_url, wait_until="networkidle", timeout=25000)
            for _ in range(12):
                if captured_entity or not_found_flag:
                    break
                await page.wait_for_timeout(300)

            if not_found_flag and not captured_entity:
                raise SpotifySourceNotPublicError("source_not_public")

            # Playlist pagination (100% of tracks, including >100, 300, 1000+!)
            if entity_kind == "playlist" and "playlist" in captured_entity:
                pl = captured_entity["playlist"]
                title = str(pl.get("name") or entity_id).strip()[:300]
                description = _clean_description(pl.get("description"))
                images_items = (pl.get("images") or {}).get("items") or []
                cover_url = None
                for img_item in images_items:
                    if isinstance(img_item, dict):
                        cover_url = _pick_best_image_url(img_item.get("sources"))
                        if cover_url:
                            break
                if not cover_url:
                    cover_url = _pick_best_image_url((pl.get("visualIdentity") or {}).get("image"))

                content = pl.get("content") or {}
                total_count = int(content.get("totalCount") or 0)
                raw_items = list(content.get("items") or [])
                op = pf_req.get("fetchPlaylist") or pf_req.get("fetchPlaylistContents")

                if op and total_count > len(raw_items):
                    offset = len(raw_items)
                    cap = min(total_count, _MAX_PUBLIC_TRACKS)
                    while offset < cap:
                        body = json.loads(json.dumps(op["body"]))
                        body["variables"]["offset"] = offset
                        body["variables"]["limit"] = 100
                        res = await page.evaluate(
                            """async ([url, headers, body]) => {
                                const r = await fetch(url, {
                                    method: 'POST',
                                    headers: {
                                        'authorization': headers['authorization'] || '',
                                        'client-token': headers['client-token'] || '',
                                        'content-type': 'application/json;charset=UTF-8',
                                        'app-platform': headers['app-platform'] || 'WebPlayer',
                                    },
                                    body: JSON.stringify(body),
                                });
                                return { status: r.status, json: r.ok ? await r.json() : null };
                            }""",
                            [op["url"], op["headers"], body],
                        )
                        if not isinstance(res, dict) or res.get("status") != 200 or not res.get("json"):
                            break
                        next_items = (
                            ((res["json"].get("data") or {}).get("playlistV2") or {})
                            .get("content", {})
                            .get("items")
                            or []
                        )
                        if not next_items:
                            break
                        raw_items.extend(next_items)
                        offset += len(next_items)

                rows = _parse_pathfinder_playlist_items(raw_items, entity_id)
                total_hint = max(total_count, len(rows))
                is_partial = total_count > len(rows)
                return {
                    "provider": "spotify",
                    "entity_kind": "playlist",
                    "entity_id": entity_id,
                    "title": title,
                    "description": description,
                    "cover_url": cover_url,
                    "total_hint": total_hint,
                    "items": rows,
                    "access": "partial" if is_partial else ("public" if rows else "unavailable"),
                    "enumeration_complete": not is_partial and len(rows) > 0,
                }

            # Album extraction
            if entity_kind == "album" and "album" in captured_entity:
                alb = captured_entity["album"]
                title = str(alb.get("name") or entity_id).strip()[:300]
                cover_url = _pick_best_image_url((alb.get("coverArt") or {}).get("sources"))
                tracks_v2 = alb.get("tracksV2") or {}
                total_count = int(tracks_v2.get("totalCount") or 0)
                raw_tracks = list(tracks_v2.get("items") or [])
                rows: list[dict[str, Any]] = []
                for idx, entry in enumerate(raw_tracks, start=1):
                    tr = (entry.get("track") or {}) if isinstance(entry, dict) else {}
                    raw_title = str(tr.get("name") or "").strip()[:300]
                    base_title, version_tag = _split_version_tag(raw_title)
                    artists = [
                        str(((a.get("profile") or {}).get("name")) or "").strip()
                        for a in ((tr.get("artists") or {}).get("items") or [])
                        if isinstance(a, dict) and str(((a.get("profile") or {}).get("name")) or "").strip()
                    ]
                    dur = (tr.get("duration") or {}).get("totalMilliseconds")
                    rows.append({
                        "origin_entry_id": str(tr.get("uri") or f"sp_{entity_id}_{idx}"),
                        "position": idx,
                        "kind": "song" if raw_title else "unavailable",
                        "title": base_title or raw_title,
                        "raw_title": raw_title,
                        "version_tag": version_tag,
                        "artists": artists,
                        "featuring": [],
                        "album": title,
                        "isrc": None,
                        "duration_ms": int(dur) if isinstance(dur, (int, float)) and dur > 0 else None,
                        "cover_url": cover_url,
                    })
                total_hint = max(total_count, len(rows))
                is_partial = total_count > len(rows)
                return {
                    "provider": "spotify",
                    "entity_kind": "album",
                    "entity_id": entity_id,
                    "title": title,
                    "description": "",
                    "cover_url": cover_url,
                    "total_hint": total_hint,
                    "items": rows,
                    "access": "partial" if is_partial else ("public" if rows else "unavailable"),
                    "enumeration_complete": not is_partial and len(rows) > 0,
                }
            return None
        finally:
            await browser.close()


def _run_coro_sync(coro: Any) -> Any:
    """Execute an async coroutine safely whether or not an event loop is already running."""
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(coro)
    with ThreadPoolExecutor(max_workers=1) as pool:
        return pool.submit(asyncio.run, coro).result()


def fetch_spotify_public_embed(
    raw_url: str,
    *,
    client_factory: Callable[[], httpx.Client] | None = None,
) -> dict[str, Any]:
    """Fetch and parse a public Spotify playlist or album (full pagination when live, embed fallback)."""
    if is_spotify_short_link(raw_url):
        entity_kind, entity_id = resolve_spotify_short_link(raw_url, client_factory=client_factory)
    else:
        entity_kind, entity_id = parse_spotify_link(raw_url)

    # Full public reader via bundled Playwright when live (handles >100 tracks, description, playlist + track covers!)
    if client_factory is None and os.getenv("IMAGEX_MUSIC_DISABLE_LIVE_CATALOG") != "1":
        try:
            full = _run_coro_sync(_fetch_spotify_public_full_async(entity_kind, entity_id))
            if full is not None:
                return full
        except SpotifySourceNotPublicError:
            raise
        except Exception:
            # Fall back cleanly to embed HTML reader
            pass

    embed_url = f"https://open.spotify.com/embed/{entity_kind}/{entity_id}"
    factory = client_factory or (lambda: httpx.Client(timeout=8.0, follow_redirects=False, trust_env=False))
    with factory() as client:
        try:
            with client.stream("GET", embed_url, headers={"User-Agent": "Mozilla/5.0"}) as resp:
                if resp.status_code in (401, 403, 404):
                    raise SpotifySourceNotPublicError("source_not_public")
                if resp.status_code == 429:
                    raise SpotifyFetchError("spotify_rate_limited")
                if resp.status_code != 200:
                    raise SpotifyFetchError(f"spotify_http_{resp.status_code}")
                buf = bytearray()
                for chunk in resp.iter_bytes():
                    if len(buf) + len(chunk) > _MAX_HTML_BYTES:
                        raise SpotifyFetchError("spotify_response_too_large")
                    buf.extend(chunk)
                html = buf.decode("utf-8", errors="replace")
        except (SpotifySourceNotPublicError, SpotifyFetchError):
            raise
        except httpx.HTTPError as exc:
            raise SpotifyFetchError("spotify_upstream_unavailable") from exc

    return extract_spotify_embed_data(html, entity_kind=entity_kind, entity_id=entity_id)


__all__ = [
    "SpotifyFetchError",
    "SpotifyLinkError",
    "SpotifySourceNotPublicError",
    "extract_spotify_embed_data",
    "fetch_spotify_public_embed",
    "is_spotify_short_link",
    "parse_spotify_link",
    "resolve_spotify_short_link",
]
