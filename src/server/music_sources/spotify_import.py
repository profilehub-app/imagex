"""Public Spotify playlist/album link normalizer and embed reader (Phase 6 / F2).

Zero OAuth/API keys, zero new dependencies (uses httpx + stdlib json/re).
Honest completeness guarantees (Plano 2 §8 I1):
- Private/login-walled lists raise SpotifySourceNotPublicError (HTTP 403 `source_not_public`).
- Partial windows (e.g. embed exposing 50/100 rows when total_hint > len(rows)) are strictly
  marked `access='partial'` and `enumeration_complete=False` — never falsely marked complete.
"""
from __future__ import annotations

import ipaddress
import json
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
_MAX_HTML_BYTES = 2 * 1024 * 1024  # 2 MiB
_MAX_REDIRECT_HOPS = 5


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
    if any(k in tag.lower() for k in ("original", "demo", "remix", "remaster", "live", "acoustic", "version", "edit", "mix")):
        return m.group(1).strip(), tag
    return clean, None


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
        })

    # Honest completeness check: if total_hint > len(rows), embed window is partial!
    is_partial = total_hint is not None and len(rows) < total_hint
    access = "partial" if is_partial else ("public" if rows else "unavailable")

    return {
        "provider": "spotify",
        "entity_kind": entity_kind,
        "entity_id": entity_id,
        "title": title,
        "total_hint": total_hint if total_hint is not None else len(rows),
        "items": rows,
        "access": access,
        "enumeration_complete": not is_partial and len(rows) > 0,
    }


def fetch_spotify_public_embed(
    raw_url: str,
    *,
    client_factory: Callable[[], httpx.Client] | None = None,
) -> dict[str, Any]:
    """Fetch and parse a public Spotify playlist or album embed page."""
    if is_spotify_short_link(raw_url):
        entity_kind, entity_id = resolve_spotify_short_link(raw_url, client_factory=client_factory)
    else:
        entity_kind, entity_id = parse_spotify_link(raw_url)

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
