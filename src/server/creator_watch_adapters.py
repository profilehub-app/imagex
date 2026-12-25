"""Lightweight conditional-HTTP adapters and strict freshness gate for Creator Watch."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
import html
import inspect
import json
import logging
import re
import time
from typing import Any, Sequence
from urllib.parse import urljoin, urlsplit
import xml.etree.ElementTree as ET

import httpx

from .profile_hub_execution_runtime import PublicHTTPSHttpxTransport
from .profile_hub_recent import read_recent_profile

logger = logging.getLogger("imagex_notifications")

_UNSAFE_XML_RE = re.compile(rb"<!\s*(?:DOCTYPE|ENTITY)\b", re.IGNORECASE)
_DEFAULT_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)
_HTTP_TIMEOUT = httpx.Timeout(connect=6.0, read=10.0, write=6.0, pool=5.0)
_MAX_BODY_BYTES = 2 * 1024 * 1024  # 2 MiB ceiling for feeds/pages

_ATOM_NS = "http://www.w3.org/2005/Atom"
_YT_NS = "http://www.youtube.com/xml/schemas/2015"
_MEDIA_NS = "http://search.yahoo.com/mrss/"

_YOUTUBE_HOSTS = frozenset({"youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"})
_X_HOSTS = frozenset({"x.com", "www.x.com", "mobile.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com"})
_X_RESERVED_PATHS = frozenset({
    "home", "explore", "i", "search", "intent", "settings", "notifications",
    "messages", "compose", "login", "logout", "signup", "hashtag", "tos", "privacy",
})
_PINTEREST_HOST_RE = re.compile(r"^(?:[a-z0-9-]+\.)*pinterest\.[a-z]{2,}(?:\.[a-z]{2})?$", re.IGNORECASE)
_PINTEREST_RESERVED_PATHS = frozenset({
    "pin", "pins", "search", "ideas", "today", "explore", "login", "logout",
    "signup", "settings", "business", "resource", "about", "categories",
    "topics", "videos", "watch", "shop", "shopping", "news_hub", "password",
    "oauth", "convert", "url_shortener", "_",
})
_CHANNEL_ID_PATH_RE = re.compile(r"/channel/(UC[A-Za-z0-9_-]{20,})(?:/|$)")
_CHANNEL_ID_META_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r'<meta[^>]+itemprop=["\']identifier["\'][^>]+content=["\'](UC[A-Za-z0-9_-]{20,})["\']', re.I),
    re.compile(r'<meta[^>]+content=["\'](UC[A-Za-z0-9_-]{20,})["\'][^>]+itemprop=["\']identifier["\']', re.I),
    re.compile(r'<link[^>]+rel=["\']canonical["\'][^>]+href=["\']https?://[^"\']+/channel/(UC[A-Za-z0-9_-]{20,})["\']', re.I),
    re.compile(r'"(?:channelId|externalId|browseId)"\s*:\s*"(UC[A-Za-z0-9_-]{20,})"'),
)
_PIN_ID_RE = re.compile(r"/pin/(?:[^/]*?--)?(\d+)(?:/|$)", re.IGNORECASE)
_IMG_SRC_RE = re.compile(r'<img[^>]+src=["\']([^"\']+)["\']', re.IGNORECASE)

_RELATIVE_EN_RE = re.compile(
    r"(?:^|\b)(\d+)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|wks?|w|months?|mos?|years?|yrs?|y)\s+ago\b",
    re.IGNORECASE,
)
_RELATIVE_PT_RE = re.compile(
    r"(?:há|ha)\s*(\d+)\s*(segundos?|seg|s|minutos?|min|m|horas?|h|dias?|d|semanas?|sem|meses?|mês|mes|anos?)\b",
    re.IGNORECASE,
)
_RELATIVE_PT_SUFFIX_RE = re.compile(
    r"(\d+)\s*(segundos?|seg|minutos?|min|horas?|dias?|semanas?|meses?|mês|mes|anos?)\s*(?:atrás|atras)\b",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class WatchedContentItem:
    item_id: str
    title: str
    url: str
    published_at: datetime | None
    thumbnail_url: str = ""
    kind: str = "video"


@dataclass(frozen=True)
class CreatorFetchResult:
    items: list[WatchedContentItem]
    etag: str = ""
    last_modified: str = ""
    not_modified: bool = False
    adapter: str = ""


class _HostBackoffTracker:
    """In-memory per-host exponential backoff tracker for HTTP 429 responses."""

    def __init__(self, base_seconds: float = 60.0, max_seconds: float = 1800.0) -> None:
        self._base = base_seconds
        self._max = max_seconds
        self._state: dict[str, tuple[float, int]] = {}  # host -> (blocked_until_mono, streak)

    def is_backed_off(self, host: str, *, now_mono: float | None = None) -> bool:
        key = (host or "").strip().lower()
        if not key or key not in self._state:
            return False
        blocked_until, _ = self._state[key]
        current = time.monotonic() if now_mono is None else now_mono
        if current >= blocked_until:
            return False
        return True

    def remaining_seconds(self, host: str, *, now_mono: float | None = None) -> float:
        key = (host or "").strip().lower()
        if not key or key not in self._state:
            return 0.0
        blocked_until, _ = self._state[key]
        current = time.monotonic() if now_mono is None else now_mono
        return max(0.0, blocked_until - current)

    def record_429(
        self,
        host: str,
        retry_after: str | None = None,
        *,
        now_mono: float | None = None,
    ) -> float:
        key = (host or "").strip().lower()
        if not key:
            return 0.0
        current = time.monotonic() if now_mono is None else now_mono
        _, prev_streak = self._state.get(key, (0.0, 0))
        streak = min(prev_streak + 1, 8)
        delay = min(self._max, self._base * (2 ** (streak - 1)))
        if retry_after:
            raw = retry_after.strip()
            if raw.isdigit():
                delay = min(self._max, max(delay, float(int(raw))))
            else:
                try:
                    dt = parsedate_to_datetime(raw)
                    if dt.tzinfo is None:
                        dt = dt.replace(tzinfo=timezone.utc)
                    delta = (dt - datetime.now(timezone.utc)).total_seconds()
                    if delta > 0:
                        delay = min(self._max, max(delay, delta))
                except Exception:
                    pass
        self._state[key] = (current + delay, streak)
        return delay

    def record_success(self, host: str) -> None:
        key = (host or "").strip().lower()
        if key:
            self._state.pop(key, None)

    def clear(self) -> None:
        self._state.clear()


HOST_BACKOFF = _HostBackoffTracker()
_YOUTUBE_CHANNEL_ID_CACHE: dict[str, str] = {}


def _normalize_url_key(url: str) -> str:
    parts = urlsplit((url or "").strip())
    if parts.scheme in ("http", "https") and parts.netloc:
        return f"{parts.scheme}://{parts.netloc.lower()}{parts.path.rstrip('/')}"
    return (url or "").strip().rstrip("/")


def _ensure_utc(dt: datetime) -> datetime:
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _unit_to_timedelta(amount: int, unit: str) -> timedelta:
    u = unit.lower().strip()
    if u.startswith(("sec", "seg")) or u == "s":
        return timedelta(seconds=amount)
    if u.startswith("min") or u == "m":
        return timedelta(minutes=amount)
    if u.startswith(("hour", "hr", "hora")) or u == "h":
        return timedelta(hours=amount)
    if u.startswith(("day", "dia")) or u == "d":
        return timedelta(days=amount)
    if u.startswith(("week", "wk", "sem")) or u == "w":
        return timedelta(weeks=amount)
    if u.startswith(("month", "mo", "mes", "mês")):
        return timedelta(days=amount * 30)
    if u.startswith(("year", "yr", "ano")) or u == "y":
        return timedelta(days=amount * 365)
    return timedelta(0)


def parse_published_at(raw: Any, *, now: datetime | None = None) -> datetime | None:
    """Parse ISO-8601, RFC-2822, Unix epoch, or EN/PT relative timestamps into UTC datetime."""
    if raw is None:
        return None
    if isinstance(raw, datetime):
        return _ensure_utc(raw)
    if isinstance(raw, (int, float)):
        if raw > 1_000_000_000_000:
            raw = raw / 1000.0
        if 946_684_800 <= raw <= 4_102_444_800:  # 2000-01-01 .. 2100-01-01
            return datetime.fromtimestamp(raw, tz=timezone.utc)
        return None
    if not isinstance(raw, str):
        return None

    text = raw.strip()
    if not text:
        return None

    # 1. Numeric unix timestamp string
    if text.isdigit() and len(text) in (10, 13):
        return parse_published_at(int(text), now=now)

    # 2. ISO-8601 (handles trailing Z and space separator)
    iso_candidate = text[:-1] + "+00:00" if text.endswith("Z") else text
    try:
        dt = datetime.fromisoformat(iso_candidate)
        if 2000 <= dt.year <= 2100:
            return _ensure_utc(dt)
    except ValueError:
        pass

    # 3. Date-only YYYY-MM-DD
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
        try:
            dt = datetime.strptime(text, "%Y-%m-%d").replace(tzinfo=timezone.utc)
            return dt
        except ValueError:
            pass

    # 4. RFC-2822 / Twitter created_at ("Fri Dec 25 20:00:00 +0000 2026")
    try:
        dt = parsedate_to_datetime(text)
        if dt is not None and 2000 <= dt.year <= 2100:
            return _ensure_utc(dt)
    except (TypeError, ValueError):
        pass

    try:
        dt = datetime.strptime(text, "%a %b %d %H:%M:%S %z %Y")
        return _ensure_utc(dt)
    except ValueError:
        pass

    # 5. Relative timestamps (English & Portuguese)
    ref_now = _ensure_utc(now) if now is not None else datetime.now(timezone.utc)
    lower = text.lower()
    if any(token in lower for token in ("just now", "moments ago", "agora mesmo", "agora")):
        return ref_now
    if "yesterday" in lower or "ontem" in lower:
        return ref_now - timedelta(days=1)

    for pattern in (_RELATIVE_EN_RE, _RELATIVE_PT_RE, _RELATIVE_PT_SUFFIX_RE):
        match = pattern.search(lower)
        if match:
            amount = int(match.group(1))
            unit = match.group(2)
            return ref_now - _unit_to_timedelta(amount, unit)

    return None


def filter_fresh_new_items(
    items: Sequence[WatchedContentItem],
    *,
    seen_ids: set[str],
    is_first_scan: bool,
    enabled_at: datetime | None = None,
    now: datetime | None = None,
    max_age: timedelta = timedelta(hours=24),
    enabled_grace: timedelta = timedelta(minutes=5),
) -> list[WatchedContentItem]:
    """Strict freshness & watermark gate preventing backfill or stale-item spam.

    Rules:
    - First scan establishes a silent baseline (0 notifications).
    - Subsequent scans reject any item already in `seen_ids`.
    - When `published_at` is known: reject if older than `enabled_at - 5m` or older than `now - 24h`.
    - When `published_at` is unknown: accept ONLY items appearing at the top of the
      newest-sorted list strictly above any previously seen baseline item.
    """
    if is_first_scan:
        return []

    ref_now = _ensure_utc(now) if now is not None else datetime.now(timezone.utc)
    ref_enabled = _ensure_utc(enabled_at) if enabled_at is not None else None
    cutoff_age = ref_now - max_age
    cutoff_enabled = (ref_enabled - enabled_grace) if ref_enabled is not None else None

    fresh: list[WatchedContentItem] = []
    accepted_ids: set[str] = set()
    encountered_seen = False

    for item in items:
        item_id = (item.item_id or "").strip()
        if not item_id:
            continue
        if item_id in seen_ids:
            encountered_seen = True
            continue
        if item_id in accepted_ids:
            continue

        if item.published_at is not None:
            pub_utc = _ensure_utc(item.published_at)
            if cutoff_enabled is not None and pub_utc < cutoff_enabled:
                continue
            if pub_utc < cutoff_age:
                continue
            accepted_ids.add(item_id)
            fresh.append(item)
        else:
            # Unknown timestamp: accept ONLY strictly above previously seen baseline items
            if encountered_seen:
                continue
            accepted_ids.add(item_id)
            fresh.append(item)

    return fresh


def _build_default_client() -> httpx.AsyncClient:
    return httpx.AsyncClient(
        transport=PublicHTTPSHttpxTransport(),
        timeout=_HTTP_TIMEOUT,
        follow_redirects=True,
        max_redirects=4,
    )


async def _conditional_get(
    url: str,
    *,
    client: httpx.AsyncClient | None = None,
    etag: str = "",
    last_modified: str = "",
    extra_headers: dict[str, str] | None = None,
) -> httpx.Response | None:
    """Issue a bounded conditional GET respecting per-host 429 backoff."""
    parts = urlsplit(url)
    host = (parts.hostname or "").lower()
    if not host or parts.scheme != "https":
        return None
    if HOST_BACKOFF.is_backed_off(host):
        logger.debug("Skipping %s due to per-host 429 backoff", host)
        return None

    headers: dict[str, str] = {
        "User-Agent": _DEFAULT_UA,
        "Accept-Language": "en-US,en;q=0.9",
    }
    if extra_headers:
        headers.update(extra_headers)
    if etag:
        headers["If-None-Match"] = etag
    if last_modified:
        headers["If-Modified-Since"] = last_modified

    owns_client = client is None
    active_client = client or _build_default_client()
    try:
        response = await active_client.get(url, headers=headers)
    except Exception as exc:
        logger.debug("Creator watch HTTP GET failed for %s: %s", url, exc)
        return None
    finally:
        if owns_client:
            await active_client.aclose()

    if response.status_code == 429:
        delay = HOST_BACKOFF.record_429(host, response.headers.get("Retry-After"))
        logger.debug("Creator watch 429 on %s — backing off %.0fs", host, delay)
        return None

    if response.status_code in (200, 304):
        HOST_BACKOFF.record_success(host)
    return response


# ── URL Detection ────────────────────────────────────────────────────────────


def _is_youtube_url(url: str, source: str = "") -> bool:
    if source.strip().lower() == "youtube":
        return True
    host = (urlsplit(url).hostname or "").lower()
    return host in _YOUTUBE_HOSTS


def _extract_x_handle(url: str) -> str:
    parts = urlsplit(url)
    host = (parts.hostname or "").lower()
    if host not in _X_HOSTS:
        return ""
    segments = [seg for seg in parts.path.split("/") if seg]
    if not segments:
        return ""
    handle = segments[0].lstrip("@").strip()
    if not handle or handle.lower() in _X_RESERVED_PATHS:
        return ""
    if not re.fullmatch(r"[A-Za-z0-9_]{1,32}", handle):
        return ""
    return handle


def _is_x_url(url: str, source: str = "") -> bool:
    if _extract_x_handle(url):
        return True
    if source.strip().lower() in ("x", "twitter"):
        host = (urlsplit(url).hostname or "").lower()
        return host in _X_HOSTS
    return False


def _extract_pinterest_username(url: str) -> str:
    parts = urlsplit(url)
    host = (parts.hostname or "").lower()
    if not _PINTEREST_HOST_RE.fullmatch(host):
        return ""
    segments = [seg for seg in parts.path.split("/") if seg]
    if not segments:
        return ""
    user = segments[0].strip()
    if not user or user.lower() in _PINTEREST_RESERVED_PATHS:
        return ""
    if not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", user):
        return ""
    return user


def _is_pinterest_url(url: str, source: str = "") -> bool:
    if _extract_pinterest_username(url):
        return True
    if source.strip().lower() == "pinterest":
        host = (urlsplit(url).hostname or "").lower()
        return bool(_PINTEREST_HOST_RE.fullmatch(host))
    return False


def detect_creator_adapter(url: str, source: str = "") -> str:
    """Return canonical adapter name for a creator URL."""
    if _is_youtube_url(url, source):
        return "youtube_atom"
    if _is_x_url(url, source):
        return "x_public"
    if _is_pinterest_url(url, source):
        return "pinterest_rss"
    return "generic_portal"


def is_adapter_supported_url(url: str, source: str = "") -> bool:
    """Return True if a dedicated lightweight HTTP adapter handles this creator URL."""
    parts = urlsplit((url or "").strip())
    if parts.scheme not in ("http", "https") or not parts.netloc:
        return False
    if _is_youtube_url(url, source):
        return True
    if _extract_x_handle(url):
        return True
    if _extract_pinterest_username(url):
        return True
    return False


# ── 1. YouTube Atom RSS Adapter ──────────────────────────────────────────────


def parse_youtube_atom_xml(xml_payload: str | bytes) -> list[WatchedContentItem]:
    """Parse YouTube Atom feed XML into WatchedContentItem list (newest first)."""
    raw_bytes = xml_payload.encode("utf-8", errors="ignore") if isinstance(xml_payload, str) else xml_payload
    if not raw_bytes or len(raw_bytes) > _MAX_BODY_BYTES or _UNSAFE_XML_RE.search(raw_bytes):
        return []
    try:
        root = ET.fromstring(raw_bytes)
    except ET.ParseError:
        return []

    items: list[WatchedContentItem] = []
    for entry in root.findall(f"{{{_ATOM_NS}}}entry"):
        vid_el = entry.find(f"{{{_YT_NS}}}videoId")
        video_id = (vid_el.text or "").strip() if vid_el is not None else ""
        if not video_id:
            id_el = entry.find(f"{{{_ATOM_NS}}}id")
            if id_el is not None and id_el.text:
                raw_id = id_el.text.strip()
                video_id = raw_id.rsplit(":", 1)[-1] if ":" in raw_id else raw_id
        if not video_id:
            continue

        title_el = entry.find(f"{{{_ATOM_NS}}}title")
        title = (title_el.text or "").strip() if title_el is not None else ""

        link_url = ""
        for link_el in entry.findall(f"{{{_ATOM_NS}}}link"):
            href = (link_el.attrib.get("href") or "").strip()
            if href and (link_el.attrib.get("rel", "alternate") == "alternate" or not link_url):
                link_url = href
        if not link_url:
            link_url = f"https://www.youtube.com/watch?v={video_id}"

        pub_el = entry.find(f"{{{_ATOM_NS}}}published")
        if pub_el is None or not (pub_el.text or "").strip():
            pub_el = entry.find(f"{{{_ATOM_NS}}}updated")
        published_at = parse_published_at(pub_el.text if pub_el is not None else None)

        thumb_url = ""
        media_group = entry.find(f"{{{_MEDIA_NS}}}group")
        if media_group is not None:
            thumb_el = media_group.find(f"{{{_MEDIA_NS}}}thumbnail")
            if thumb_el is not None:
                thumb_url = (thumb_el.attrib.get("url") or "").strip()
        if not thumb_url:
            thumb_url = f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"

        kind = "short" if "/shorts/" in link_url else "video"
        items.append(
            WatchedContentItem(
                item_id=video_id,
                title=title,
                url=link_url,
                published_at=published_at,
                thumbnail_url=thumb_url,
                kind=kind,
            )
        )
    return items


async def resolve_youtube_channel_id(
    url: str,
    *,
    client: httpx.AsyncClient | None = None,
) -> str:
    """Resolve YouTube channel UC... ID from URL path or cached channel page lookup."""
    match = _CHANNEL_ID_PATH_RE.search(urlsplit(url).path or "")
    if match:
        return match.group(1)

    cache_key = _normalize_url_key(url)
    cached = _YOUTUBE_CHANNEL_ID_CACHE.get(cache_key)
    if cached:
        return cached

    response = await _conditional_get(
        url,
        client=client,
        extra_headers={"Accept": "text/html,application/xhtml+xml"},
    )
    if response is None or response.status_code != 200:
        return ""

    text = response.text[:600_000]
    for pattern in _CHANNEL_ID_META_PATTERNS:
        found = pattern.search(text)
        if found:
            channel_id = found.group(1)
            _YOUTUBE_CHANNEL_ID_CACHE[cache_key] = channel_id
            return channel_id
    return ""


async def fetch_youtube_atom(
    url: str,
    *,
    etag: str = "",
    last_modified: str = "",
    client: httpx.AsyncClient | None = None,
) -> CreatorFetchResult:
    channel_id = await resolve_youtube_channel_id(url, client=client)
    if not channel_id:
        return CreatorFetchResult(items=[], etag=etag, last_modified=last_modified, adapter="youtube_atom")

    feed_url = f"https://www.youtube.com/feeds/videos.xml?channel_id={channel_id}"
    response = await _conditional_get(
        feed_url,
        client=client,
        etag=etag,
        last_modified=last_modified,
        extra_headers={"Accept": "application/atom+xml,application/xml,text/xml"},
    )
    if response is None:
        return CreatorFetchResult(items=[], etag=etag, last_modified=last_modified, adapter="youtube_atom")

    new_etag = response.headers.get("ETag") or response.headers.get("etag") or etag
    new_lm = response.headers.get("Last-Modified") or response.headers.get("last-modified") or last_modified
    if response.status_code == 304:
        return CreatorFetchResult(
            items=[],
            etag=new_etag,
            last_modified=new_lm,
            not_modified=True,
            adapter="youtube_atom",
        )
    if response.status_code != 200:
        return CreatorFetchResult(items=[], etag=etag, last_modified=last_modified, adapter="youtube_atom")

    items = parse_youtube_atom_xml(response.content)
    return CreatorFetchResult(
        items=items,
        etag=new_etag,
        last_modified=new_lm,
        not_modified=False,
        adapter="youtube_atom",
    )


# ── 2. X (Twitter) Public Adapter ────────────────────────────────────────────


def _parse_x_syndication_html(html_text: str, handle: str, *, now: datetime | None = None) -> list[WatchedContentItem]:
    match = re.search(
        r'<script[^>]+id=["\']__NEXT_DATA__["\'][^>]*>(.*?)</script>',
        html_text,
        re.DOTALL | re.IGNORECASE,
    )
    if not match:
        return []
    try:
        data = json.loads(match.group(1))
    except Exception:
        return []

    entries = (
        data.get("props", {})
        .get("pageProps", {})
        .get("timeline", {})
        .get("entries", [])
    )
    if not isinstance(entries, list):
        return []

    items: list[WatchedContentItem] = []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        content = entry.get("content") or {}
        tweet = content.get("tweet") if isinstance(content, dict) else None
        if not isinstance(tweet, dict):
            continue
        tweet_id = str(tweet.get("id_str") or tweet.get("id") or "").strip()
        if not tweet_id:
            continue
        text = str(tweet.get("full_text") or tweet.get("text") or "").strip()
        text = html.unescape(re.sub(r"\s+", " ", text))[:180]
        pub = parse_published_at(tweet.get("created_at"), now=now)
        thumb = ""
        for bag_name in ("extended_entities", "entities"):
            bag = tweet.get(bag_name)
            if isinstance(bag, dict) and isinstance(bag.get("media"), list) and bag["media"]:
                first_media = bag["media"][0]
                if isinstance(first_media, dict):
                    thumb = str(first_media.get("media_url_https") or first_media.get("media_url") or "").strip()
                    if thumb:
                        break
        items.append(
            WatchedContentItem(
                item_id=tweet_id,
                title=text,
                url=f"https://x.com/{handle}/status/{tweet_id}",
                published_at=pub,
                thumbnail_url=thumb,
                kind="post",
            )
        )
    return items


async def fetch_x_profile(
    url: str,
    *,
    etag: str = "",
    last_modified: str = "",
    client: httpx.AsyncClient | None = None,
    now: datetime | None = None,
) -> CreatorFetchResult:
    handle = _extract_x_handle(url)
    if not handle:
        return CreatorFetchResult(items=[], etag=etag, last_modified=last_modified, adapter="x_public")

    syndication_url = f"https://syndication.twitter.com/srv/timeline-profile/screen-name/{handle}"
    response = await _conditional_get(
        syndication_url,
        client=client,
        etag=etag,
        last_modified=last_modified,
        extra_headers={"Accept": "text/html,application/xhtml+xml"},
    )
    if response is not None:
        new_etag = response.headers.get("ETag") or response.headers.get("etag") or etag
        new_lm = response.headers.get("Last-Modified") or response.headers.get("last-modified") or last_modified
        if response.status_code == 304:
            return CreatorFetchResult(
                items=[],
                etag=new_etag,
                last_modified=new_lm,
                not_modified=True,
                adapter="x_public",
            )
        if response.status_code == 200:
            items = _parse_x_syndication_html(response.text[:_MAX_BODY_BYTES], handle, now=now)
            if items:
                return CreatorFetchResult(
                    items=items,
                    etag=new_etag,
                    last_modified=new_lm,
                    not_modified=False,
                    adapter="x_public",
                )

    # Lightweight fxtwitter fallback (degrades cleanly when unauthenticated)
    fx_url = f"https://api.fxtwitter.com/{handle}"
    fx_resp = await _conditional_get(
        fx_url,
        client=client,
        extra_headers={"Accept": "application/json"},
    )
    if fx_resp is not None and fx_resp.status_code == 200:
        try:
            payload = fx_resp.json()
        except Exception:
            payload = None
        if isinstance(payload, dict):
            tweets_raw = payload.get("tweets") or payload.get("timeline")
            if isinstance(tweets_raw, list):
                items = []
                for tw in tweets_raw:
                    if not isinstance(tw, dict):
                        continue
                    tid = str(tw.get("id") or tw.get("id_str") or "").strip()
                    if not tid:
                        continue
                    title = str(tw.get("text") or tw.get("full_text") or "").strip()[:180]
                    pub = parse_published_at(tw.get("created_at") or tw.get("created_timestamp"), now=now)
                    t_url = str(tw.get("url") or f"https://x.com/{handle}/status/{tid}").strip()
                    thumb = ""
                    media = tw.get("media")
                    if isinstance(media, dict):
                        for key in ("photos", "videos", "all"):
                            lst = media.get(key)
                            if isinstance(lst, list) and lst and isinstance(lst[0], dict):
                                thumb = str(lst[0].get("thumbnail_url") or lst[0].get("url") or "").strip()
                                if thumb:
                                    break
                    items.append(
                        WatchedContentItem(
                            item_id=tid,
                            title=title,
                            url=t_url,
                            published_at=pub,
                            thumbnail_url=thumb,
                            kind="post",
                        )
                    )
                if items:
                    return CreatorFetchResult(items=items, etag=etag, last_modified=last_modified, adapter="x_public")

    return CreatorFetchResult(items=[], etag=etag, last_modified=last_modified, adapter="x_public")


# ── 3. Pinterest RSS + Optional Session Adapter ──────────────────────────────


def parse_pinterest_rss_xml(xml_payload: str | bytes, *, now: datetime | None = None) -> list[WatchedContentItem]:
    raw_bytes = xml_payload.encode("utf-8", errors="ignore") if isinstance(xml_payload, str) else xml_payload
    if not raw_bytes or len(raw_bytes) > _MAX_BODY_BYTES or _UNSAFE_XML_RE.search(raw_bytes):
        return []
    try:
        root = ET.fromstring(raw_bytes)
    except ET.ParseError:
        return []

    channel = root.find("channel")
    nodes = channel.findall("item") if channel is not None else root.findall(".//item")
    items: list[WatchedContentItem] = []

    for node in nodes:
        link = (node.findtext("link") or "").strip()
        guid = (node.findtext("guid") or "").strip()
        pin_match = _PIN_ID_RE.search(link) or _PIN_ID_RE.search(guid)
        item_id = pin_match.group(1) if pin_match else (guid or link)
        if not item_id:
            continue

        title = html.unescape((node.findtext("title") or "").strip())
        pub = parse_published_at(node.findtext("pubDate"), now=now)

        thumb = ""
        media_thumb = node.find(f"{{{_MEDIA_NS}}}thumbnail")
        if media_thumb is not None:
            thumb = (media_thumb.attrib.get("url") or "").strip()
        if not thumb:
            media_content = node.find(f"{{{_MEDIA_NS}}}content")
            if media_content is not None:
                thumb = (media_content.attrib.get("url") or "").strip()
        if not thumb:
            desc = node.findtext("description") or ""
            img_match = _IMG_SRC_RE.search(desc)
            if img_match:
                thumb = html.unescape(img_match.group(1).strip())

        items.append(
            WatchedContentItem(
                item_id=item_id,
                title=title,
                url=link or f"https://www.pinterest.com/pin/{item_id}/",
                published_at=pub,
                thumbnail_url=thumb,
                kind="pin",
            )
        )
    return items


async def fetch_pinterest_profile(
    url: str,
    *,
    etag: str = "",
    last_modified: str = "",
    client: httpx.AsyncClient | None = None,
    now: datetime | None = None,
) -> CreatorFetchResult:
    username = _extract_pinterest_username(url)
    if not username:
        return CreatorFetchResult(items=[], etag=etag, last_modified=last_modified, adapter="pinterest_rss")

    rss_url = f"https://www.pinterest.com/{username}/feed.rss"
    response = await _conditional_get(
        rss_url,
        client=client,
        etag=etag,
        last_modified=last_modified,
        extra_headers={"Accept": "application/rss+xml,application/xml,text/xml"},
    )
    if response is not None:
        new_etag = response.headers.get("ETag") or response.headers.get("etag") or etag
        new_lm = response.headers.get("Last-Modified") or response.headers.get("last-modified") or last_modified
        if response.status_code == 304:
            return CreatorFetchResult(
                items=[],
                etag=new_etag,
                last_modified=new_lm,
                not_modified=True,
                adapter="pinterest_rss",
            )
        if response.status_code == 200:
            items = parse_pinterest_rss_xml(response.content, now=now)
            if items:
                return CreatorFetchResult(
                    items=items,
                    etag=new_etag,
                    last_modified=new_lm,
                    not_modified=False,
                    adapter="pinterest_rss",
                )

    # Optional authenticated Pinterest session fallback (only when a session is active)
    if client is None:
        try:
            from src.core.runtime_paths import get_app_base_dir
            from .pinterest_service import async_extract_profile, get_pinterest_session_manager

            session_mgr = get_pinterest_session_manager(get_app_base_dir() / "data")
            status = session_mgr.get_status() if hasattr(session_mgr, "get_status") else {}
            if isinstance(status, dict) and status.get("connected"):
                payload = await async_extract_profile(
                    url,
                    max_pins=20,
                    max_boards=0,
                    session_mgr=session_mgr,
                )
                pins = payload.get("pins") if isinstance(payload, dict) else None
                if isinstance(pins, list) and pins:
                    items = []
                    for pin in pins:
                        if not isinstance(pin, dict):
                            continue
                        pid = str(pin.get("id") or pin.get("pin_id") or "").strip()
                        if not pid:
                            continue
                        items.append(
                            WatchedContentItem(
                                item_id=pid,
                                title=str(pin.get("title") or pin.get("description") or "").strip()[:180],
                                url=str(pin.get("url") or f"https://www.pinterest.com/pin/{pid}/").strip(),
                                published_at=parse_published_at(pin.get("created_at") or pin.get("published_at"), now=now),
                                thumbnail_url=str(pin.get("thumbnail_url") or pin.get("image_url") or "").strip(),
                                kind="pin",
                            )
                        )
                    if items:
                        return CreatorFetchResult(items=items, adapter="pinterest_session")
        except Exception as exc:
            logger.debug("Pinterest authenticated fallback skipped for %s: %s", username, exc)

    return CreatorFetchResult(items=[], etag=etag, last_modified=last_modified, adapter="pinterest_rss")


# ── 4. Generic Portal / Connector Head Adapter ───────────────────────────────


def extract_watched_items_from_manifest(
    manifest: dict[str, Any],
    *,
    base_url: str = "",
    now: datetime | None = None,
) -> list[WatchedContentItem]:
    """Extract WatchedContentItem list from a read_recent_profile manifest."""
    if not isinstance(manifest, dict):
        return []

    sections: list[tuple[str, Any]] = [
        ("video", manifest.get("canonical_videos")),
        ("album", manifest.get("canonical_albums")),
        ("playlist", manifest.get("canonical_playlists")),
        ("gif", manifest.get("canonical_gifs")),
        ("post", manifest.get("items")),
        ("post", manifest.get("posts")),
    ]
    for bag_key, kind in (("videos", "video"), ("albums", "album"), ("playlists", "playlist"), ("gifs", "gif")):
        bag = manifest.get(bag_key)
        if isinstance(bag, dict):
            sections.append((kind, bag.get("items")))

    seen_ids: set[str] = set()
    items: list[WatchedContentItem] = []

    for kind, section in sections:
        if not isinstance(section, list):
            continue
        for entry in section:
            if isinstance(entry, str):
                ident = entry.strip()
                if not ident or ident in seen_ids:
                    continue
                seen_ids.add(ident)
                items.append(
                    WatchedContentItem(
                        item_id=ident,
                        title="",
                        url=base_url,
                        published_at=None,
                        thumbnail_url="",
                        kind=kind,
                    )
                )
            elif isinstance(entry, dict):
                raw_url = str(entry.get("originalUrl") or entry.get("url") or entry.get("watchUrl") or "").strip()
                if raw_url and base_url and raw_url.startswith("/"):
                    raw_url = urljoin(base_url, raw_url)
                ident = str(entry.get("id") or raw_url or "").strip()
                if not ident or ident in seen_ids:
                    continue
                seen_ids.add(ident)
                title = str(entry.get("title") or entry.get("name") or "").strip()
                thumb = str(
                    entry.get("thumbnailUrl")
                    or entry.get("thumbnail")
                    or entry.get("thumb")
                    or entry.get("poster")
                    or entry.get("coverUrl")
                    or ""
                ).strip()
                pub = None
                for date_key in (
                    "publishedAt",
                    "published_at",
                    "uploadedAt",
                    "uploadDate",
                    "createdAt",
                    "created_at",
                    "date",
                    "timeAgo",
                    "relativeDate",
                ):
                    pub = parse_published_at(entry.get(date_key), now=now)
                    if pub is not None:
                        break
                items.append(
                    WatchedContentItem(
                        item_id=ident,
                        title=title,
                        url=raw_url or base_url,
                        published_at=pub,
                        thumbnail_url=thumb,
                        kind=kind,
                    )
                )
    return items


async def fetch_generic_portal_head(
    url: str,
    *,
    now: datetime | None = None,
) -> CreatorFetchResult:
    """Lightweight page-1 head fetch for all other integrated sources / video portals / galleries."""
    parts = urlsplit(url)
    host = (parts.hostname or "").lower()
    if host and HOST_BACKOFF.is_backed_off(host):
        return CreatorFetchResult(items=[], adapter="generic_portal")

    try:
        sig = inspect.signature(read_recent_profile)
        if "page" in sig.parameters and "sort" in sig.parameters:
            manifest = await read_recent_profile(url, page=1, sort="newest")
        else:
            manifest = await read_recent_profile(url)
    except TypeError:
        manifest = await read_recent_profile(url)
    except httpx.HTTPStatusError as exc:
        if exc.response is not None and exc.response.status_code == 429 and host:
            HOST_BACKOFF.record_429(host, exc.response.headers.get("Retry-After"))
        return CreatorFetchResult(items=[], adapter="generic_portal")
    except Exception as exc:
        logger.debug("Generic portal head fetch failed for %s: %s", url, exc)
        return CreatorFetchResult(items=[], adapter="generic_portal")

    if not isinstance(manifest, dict):
        return CreatorFetchResult(items=[], adapter="generic_portal")

    items = extract_watched_items_from_manifest(manifest, base_url=url, now=now)
    return CreatorFetchResult(items=items, adapter="generic_portal")


async def fetch_creator_recent_items(
    url: str,
    *,
    source: str = "",
    etag: str = "",
    last_modified: str = "",
    client: httpx.AsyncClient | None = None,
    now: datetime | None = None,
) -> CreatorFetchResult:
    """Route creator URL to the appropriate lightweight HTTP adapter."""
    adapter = detect_creator_adapter(url, source)
    if adapter == "youtube_atom":
        return await fetch_youtube_atom(url, etag=etag, last_modified=last_modified, client=client)
    if adapter == "x_public":
        return await fetch_x_profile(url, etag=etag, last_modified=last_modified, client=client, now=now)
    if adapter == "pinterest_rss":
        return await fetch_pinterest_profile(url, etag=etag, last_modified=last_modified, client=client, now=now)
    return await fetch_generic_portal_head(url, now=now)
