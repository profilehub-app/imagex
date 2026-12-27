"""Lightweight conditional-HTTP adapters and strict freshness gate for Creator Watch."""

from __future__ import annotations

from collections import OrderedDict
import contextvars
from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
import html
import inspect
import json
import logging
import re
import time
from typing import Any, Sequence
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit, urlunsplit
import xml.etree.ElementTree as ET

import httpx

from .host_quota_governor import get_host_quota_governor
from .media_dates_cache import get_media_dates_cache
from .notifications_service import canonicalize_youtube_channel_url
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
MAX_PROBES_PER_CREATOR_PER_CYCLE = 3
_YOUTUBE_CHANNEL_ID_CACHE_MAX = 512
_YOUTUBE_CONSENT_COOKIES = (
    "SOCS=CAISNQgDEitib3FfaWRlbnRpdHlmcm9udGVuZHVpc2VydmVyXzIwMjMwODI5LjA3X3AxGgJlbiACGgYIgJnPpwY; "
    "CONSENT=YES+cb.20210328-17-p0.en+FX+667"
)

_ATOM_NS = "http://www.w3.org/2005/Atom"
_YT_NS = "http://www.youtube.com/xml/schemas/2015"
_MEDIA_NS = "http://search.yahoo.com/mrss/"

_YOUTUBE_HOSTS = frozenset({"youtube.com", "www.youtube.com", "m.youtube.com", "mobile.youtube.com", "music.youtube.com"})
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
_PINTEREST_TAB_SEGMENTS = frozenset({
    "_saved", "_created", "_tools", "_pins", "_gifs",
    "pins", "boards", "followers", "following", "activity", "tries",
})
_IMGUR_CLIENT_ID = "546c25a59c58ad7"
_IMGUR_HOSTS = frozenset({"imgur.com", "www.imgur.com", "m.imgur.com"})
_IMGUR_RESERVED_PATHS = frozenset({
    "search", "signin", "register", "settings", "about", "privacy", "tos",
    "apps", "upload", "new", "hot", "top", "random", "jobs", "blog", "emerald",
})
_FORUM_SOURCES = frozenset({"viper", "vipergirls", "forum", "forums", "xenforo", "vbulletin"})
_FORUM_THREAD_PATH_RE = re.compile(r"(?:/threads/[^/?#]+|showthread\.php)", re.IGNORECASE)
_FORUM_SUBFORUM_PATH_RE = re.compile(r"(?:/forums/[^/?#]+|forumdisplay\.php)", re.IGNORECASE)
_FORUM_MEMBER_PATH_RE = re.compile(
    r"(?:/members/(?:(\d+)(?:[-/]|$)|[^/?#]*?\.(\d+)(?:/|$))|member\.php\?(?:[^#]*&)?u=(\d+))",
    re.IGNORECASE,
)
_PORTAL_PROFILE_SUBTAB_RE = re.compile(
    r"/(?:videos|newest|best|photos|uploaded-videos|uploaded-pics|gifs|playlists)/?$",
    re.IGNORECASE,
)
_FORUM_BOARD_ID_RE = re.compile(r"(?:/forums/(\d+)|forumids?=(\d+)|[?&]f=(\d+))", re.IGNORECASE)
_FORUM_NUMERIC_POST_ID_RE = re.compile(r"post[-_]?(\d+)", re.IGNORECASE)
_FORUM_NUMERIC_THREAD_ID_RE = re.compile(r"(?:/threads/[^/?#]*?[.-](\d+)(?:/|$)|/threads/(\d+)|thread[-_]?(\d+)|[?&]t=(\d+))", re.IGNORECASE)
_FORUM_DATE_DMY_RE = re.compile(r"^(\d{1,2})[-/](\d{1,2})[-/](\d{4})(?:[,\s]+(\d{1,2}):(\d{2})(?:\s*(am|pm))?)?$", re.IGNORECASE)
_FORUM_TODAY_YESTERDAY_RE = re.compile(r"^(today|yesterday|hoje|ontem)(?:[,\s]+(\d{1,2}):(\d{2})(?:\s*(am|pm))?)?$", re.IGNORECASE)
_CHANNEL_ID_PATH_RE = re.compile(r"/channel/(UC[A-Za-z0-9_-]{20,})(?:/|$)")
_CHANNEL_ID_META_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r'<link[^>]+rel=["\']canonical["\'][^>]+href=["\']https?://[^"\']+/channel/(UC[A-Za-z0-9_-]{20,})["\']', re.I),
    re.compile(r'<meta[^>]+itemprop=["\'](?:channelId|identifier)["\'][^>]+content=["\'](UC[A-Za-z0-9_-]{20,})["\']', re.I),
    re.compile(r'<meta[^>]+content=["\'](UC[A-Za-z0-9_-]{20,})["\'][^>]+itemprop=["\'](?:channelId|identifier)["\']', re.I),
    re.compile(r'"channelMetadataRenderer"\s*:\s*\{[^{}]{0,2000}?"externalId"\s*:\s*"(UC[A-Za-z0-9_-]{20,})"'),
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
    section: str = ""
    date_precision: str = "unknown"
    numeric_id: int | None = None
    is_pinned: bool = False
    author_name: str = ""
    media_count: int | None = None
    quality_badge: str = ""
    probe_status: str = ""

    def effective_section(self) -> str:
        if self.section:
            return self.section
        return {
            "video": "videos",
            "short": "shorts",
            "album": "albums",
            "photo": "albums",
            "gif": "gifs",
            "playlist": "playlists",
            "post": "posts",
            "pin": "pins",
            "forum_thread": "threads",
            "forum_post": "replies",
        }.get(self.kind, "videos")


@dataclass(frozen=True)
class CreatorFetchResult:
    items: list[WatchedContentItem]
    etag: str = ""
    last_modified: str = ""
    not_modified: bool = False
    adapter: str = ""
    is_chronological: bool = True
    section_orders: dict[str, str] = field(default_factory=dict)
    resolved_feed_url: str = ""
    resolved_channel_id: str = ""
    last_known_page: int | None = None
    tier: str = "tier_b"
    http_status: int = 200
    auth_required: bool = False
    avatar_url: str = ""
    error_detail: str = ""
    error_recorded: bool = False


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
_YOUTUBE_CHANNEL_ID_CACHE: "OrderedDict[str, str]" = OrderedDict()
_LAST_CONDITIONAL_GET_ERROR_RECORDED: contextvars.ContextVar[bool] = contextvars.ContextVar(
    "last_conditional_get_error_recorded",
    default=False,
)


_URL_KEY_TRACKING_PARAMS = frozenset({
    "fbclid", "gclid", "igshid", "mc_cid", "mc_eid",
    "pkey", "pp", "ref", "ref_src", "ref_url", "si",
    "feature", "yclid", "spm",
})


def _normalize_url_key(url: str) -> str:
    raw = (url or "").strip()
    parts = urlsplit(raw)
    if parts.scheme in ("http", "https") and parts.netloc:
        path = parts.path.rstrip("/")
        if parts.query:
            kept = [
                (k, v)
                for k, v in parse_qsl(parts.query, keep_blank_values=False)
                if k and not k.lower().startswith("utm_") and k.lower() not in _URL_KEY_TRACKING_PARAMS
            ]
            if kept:
                kept.sort(key=lambda kv: (kv[0].lower(), kv[0], kv[1]))
                return f"{parts.scheme.lower()}://{parts.netloc.lower()}{path}?{urlencode(kept, doseq=True)}"
        return f"{parts.scheme.lower()}://{parts.netloc.lower()}{path}"
    return raw.rstrip("/")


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


def parse_published_at(raw: Any, *, now: datetime | None = None, date_order: str = "dmy") -> datetime | None:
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

    # 5. Forum Today/Yesterday with optional HH:MM and DD-MM-YYYY dates
    ref_now = _ensure_utc(now) if now is not None else datetime.now(timezone.utc)
    lower = text.lower()
    ty_match = _FORUM_TODAY_YESTERDAY_RE.match(lower)
    if ty_match:
        base_dt = ref_now if ty_match.group(1) in ("today", "hoje") else (ref_now - timedelta(days=1))
        if ty_match.group(2) and ty_match.group(3):
            hour = int(ty_match.group(2))
            minute = int(ty_match.group(3))
            ampm = (ty_match.group(4) or "").lower()
            if ampm == "pm" and hour < 12:
                hour += 12
            elif ampm == "am" and hour == 12:
                hour = 0
            if 0 <= hour <= 23 and 0 <= minute <= 59:
                return base_dt.replace(hour=hour, minute=minute, second=0, microsecond=0)
        return base_dt

    dmy_match = _FORUM_DATE_DMY_RE.match(lower)
    if dmy_match:
        p1, p2, year = int(dmy_match.group(1)), int(dmy_match.group(2)), int(dmy_match.group(3))
        if p1 > 12:
            day, month = p1, p2
        elif p2 > 12:
            day, month = p2, p1
        elif (date_order or "dmy").strip().lower() == "mdy":
            month, day = p1, p2
        else:
            day, month = p1, p2
        hour = int(dmy_match.group(4) or 0)
        minute = int(dmy_match.group(5) or 0)
        ampm = (dmy_match.group(6) or "").lower()
        if ampm == "pm" and hour < 12:
            hour += 12
        elif ampm == "am" and hour == 12:
            hour = 0
        try:
            return datetime(year, month, day, hour, minute, tzinfo=timezone.utc)
        except ValueError:
            pass

    # 6. Relative timestamps (English & Portuguese)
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
    allow_unknown_timestamp: bool = True,
) -> list[WatchedContentItem]:
    """Strict freshness & watermark gate preventing backfill or stale-item spam.

    Rules:
    - First scan establishes a silent baseline (0 notifications).
    - Subsequent scans reject any item already in `seen_ids`.
    - When `published_at` is known: reject if older than `enabled_at - 5m` or older than `now - 24h`.
    - When `published_at` is unknown: accept ONLY if `allow_unknown_timestamp` is True
      (chronological newest-first feed) AND strictly above any previously seen baseline item.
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
            # Unknown timestamp: reject completely on non-chronological feeds (e.g. sort=best/popular)
            if not allow_unknown_timestamp or encountered_seen:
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
    pace_low_seconds: float = 0.0,
    is_imgur: bool = False,
) -> httpx.Response | None:
    """Issue a bounded conditional GET respecting per-host backoff, circuit breaker, and quotas."""
    _LAST_CONDITIONAL_GET_ERROR_RECORDED.set(False)
    parts = urlsplit(url)
    host = (parts.hostname or "").lower()
    if not host or parts.scheme != "https":
        return None
    if HOST_BACKOFF.is_backed_off(host):
        logger.debug("Skipping %s due to per-host 429 backoff", host)
        return None

    governor = get_host_quota_governor()
    if is_imgur or host == "api.imgur.com":
        allowed, reason = governor.allow_imgur_request("low")
        if not allowed:
            logger.info("[NOTIF-WATCH] Skipping Imgur LOW poll (%s)", reason)
            return None
    else:
        gov_blocked, gov_rem = governor.is_backed_off(host)
        if gov_blocked:
            logger.debug("Skipping %s due to persistent circuit breaker (%ds left)", host, gov_rem)
            return None

    if pace_low_seconds > 0 and client is None:
        await governor.pace_low_request(host, min_spacing=pace_low_seconds)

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
        from .profile_directory_transport import host_priority_gate

        async with host_priority_gate.low(url, max_wait=8.0) as acquired:
            if not acquired:
                logger.info("[NOTIF-WATCH] Deferring LOW-lane poll for %s while HIGH playback is active", host)
                return None
            response = await active_client.get(url, headers=headers)
    except Exception as exc:
        logger.debug("Creator watch HTTP GET failed for %s: %s", url, exc)
        governor.record_error(host, status_code=None)
        _LAST_CONDITIONAL_GET_ERROR_RECORDED.set(True)
        return None
    finally:
        if owns_client:
            await active_client.aclose()

    if is_imgur or host == "api.imgur.com":
        governor.update_imgur_headers(response.headers)

    if response.status_code == 429:
        retry_after = response.headers.get("Retry-After")
        delay = HOST_BACKOFF.record_429(host, retry_after)
        governor.record_error(host, status_code=429, retry_after=retry_after)
        _LAST_CONDITIONAL_GET_ERROR_RECORDED.set(True)
        logger.debug("Creator watch 429 on %s — backing off %.0fs", host, delay)
        return None

    if response.status_code in (502, 503, 504):
        governor.record_error(host, status_code=response.status_code, retry_after=response.headers.get("Retry-After"))
        _LAST_CONDITIONAL_GET_ERROR_RECORDED.set(True)
        return response

    if response.status_code in (200, 304):
        HOST_BACKOFF.record_success(host)
        governor.record_success(host, status_code=response.status_code)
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


def _parse_pinterest_target(url: str) -> tuple[str, str | None] | None:
    parts = urlsplit(url)
    host = (parts.hostname or "").lower()
    if not _PINTEREST_HOST_RE.fullmatch(host):
        return None
    segments = [seg.strip() for seg in parts.path.split("/") if seg.strip()]
    if not segments:
        return None
    user = segments[0]
    if not user or user.lower() in _PINTEREST_RESERVED_PATHS:
        return None
    if not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", user):
        return None
    board: str | None = None
    if len(segments) >= 2:
        cand = segments[1]
        if cand.lower() not in _PINTEREST_TAB_SEGMENTS and re.fullmatch(r"[A-Za-z0-9_.-]{1,100}", cand):
            board = cand
    return user, board


def _extract_pinterest_username(url: str) -> str:
    parsed = _parse_pinterest_target(url)
    return parsed[0] if parsed else ""


def _is_pinterest_url(url: str, source: str = "") -> bool:
    if _extract_pinterest_username(url):
        return True
    if source.strip().lower() == "pinterest":
        host = (urlsplit(url).hostname or "").lower()
        return bool(_PINTEREST_HOST_RE.fullmatch(host))
    return False


def _parse_imgur_target(url: str) -> tuple[str, str] | None:
    """Parse watchable Imgur URL into (kind, identifier): user, tag, subreddit, or album."""
    parts = urlsplit((url or "").strip())
    host = (parts.hostname or "").lower()
    if host not in _IMGUR_HOSTS:
        return None
    segments = [seg.strip() for seg in parts.path.split("/") if seg.strip()]
    if not segments:
        return None
    first = segments[0].lower()
    if first == "user" and len(segments) >= 2:
        handle = segments[1]
        if re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", handle):
            return ("user", handle)
        return None
    if first == "t" and len(segments) >= 2:
        tag = segments[1]
        if re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", tag):
            return ("tag", tag)
        return None
    if first == "r" and len(segments) >= 2:
        sub = segments[1]
        if re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", sub):
            return ("subreddit", sub)
        return None
    if first == "a" and len(segments) >= 2:
        album_id = segments[1].rsplit("-", 1)[-1]
        if re.fullmatch(r"[A-Za-z0-9]{4,16}", album_id):
            return ("album", album_id)
        return None
    if first == "gallery" and len(segments) >= 2:
        album_id = segments[1].rsplit("-", 1)[-1]
        if re.fullmatch(r"[A-Za-z0-9]{4,16}", album_id):
            return ("album", album_id)
        return None
    if first not in _IMGUR_RESERVED_PATHS and re.fullmatch(r"[A-Za-z0-9_.-]{2,64}", segments[0]):
        return ("user", segments[0])
    return None


def _is_imgur_url(url: str, source: str = "") -> bool:
    if _parse_imgur_target(url) is not None:
        return True
    return False


def normalize_forum_thread_url(url: str) -> str:
    """Strip vBulletin (/pageN) and XenForo (/page-N) pagination suffixes and fragments."""
    parts = urlsplit((url or "").strip())
    if parts.scheme not in ("http", "https") or not parts.netloc:
        return (url or "").strip().rstrip("/")
    clean_path = re.sub(r"/page-?\d+/?$", "", parts.path.rstrip("/"), flags=re.IGNORECASE) or "/"
    query = parts.query if "showthread.php" in clean_path.lower() or "forumdisplay.php" in clean_path.lower() else ""
    return f"{parts.scheme}://{parts.netloc.lower()}{clean_path}" + (f"?{query}" if query else "")


def _extract_forum_member_uid(path_and_query: str) -> str:
    match = _FORUM_MEMBER_PATH_RE.search(path_and_query or "")
    if not match:
        return ""
    return next((g for g in match.groups() if g), "")


def _normalize_portal_profile_subtab(url: str) -> str:
    """Strip trailing profile sub-tabs so native portal readers always receive the canonical base URL."""
    parts = urlsplit((url or "").strip())
    if parts.scheme not in ("http", "https") or not parts.netloc:
        return url
    segments = [seg for seg in parts.path.split("/") if seg]
    if len(segments) < 2:
        return url
    new_path = _PORTAL_PROFILE_SUBTAB_RE.sub("", parts.path)
    if new_path == parts.path or not new_path.strip("/"):
        return url
    return f"{parts.scheme}://{parts.netloc}{new_path.rstrip('/')}"


def _detect_forum_target(url: str, source: str = "") -> str:
    """Return 'forum_thread', 'forum_subforum', 'forum_member', or '' for Viper / XenForo / vBulletin / configured forums."""
    parts = urlsplit((url or "").strip())
    if parts.scheme not in ("http", "https") or not parts.netloc:
        return ""
    path_and_q = parts.path + (f"?{parts.query}" if parts.query else "")
    is_thread = bool(_FORUM_THREAD_PATH_RE.search(path_and_q))
    is_subforum = bool(_FORUM_SUBFORUM_PATH_RE.search(path_and_q))
    is_member = bool(_FORUM_MEMBER_PATH_RE.search(path_and_q))
    if not is_thread and not is_subforum and not is_member:
        return ""

    host = (parts.hostname or "").lower()
    src = source.strip().lower()
    is_forum = src in _FORUM_SOURCES or "viper" in host or "forum" in host
    if not is_forum:
        try:
            from .connector_registry import ForumDescriptor, find_connector_for_url

            conn = find_connector_for_url(url)
            if isinstance(conn, ForumDescriptor):
                is_forum = True
        except Exception:
            pass
    if not is_forum:
        # Unmistakable XenForo/vBulletin URL patterns (/threads/<slug>.<id> or showthread.php / forumdisplay.php)
        if re.search(r"(?:/threads/[^/?#]+\.\d+|/forums/[^/?#]+\.\d+|showthread\.php|forumdisplay\.php)", path_and_q, re.I):
            is_forum = True
    if not is_forum:
        return ""
    if is_thread:
        return "forum_thread"
    if is_subforum:
        return "forum_subforum"
    return "forum_member"


def _is_catalog_entity_url(url: str) -> bool:
    try:
        from .connector_registry import CatalogDescriptor, find_connector_for_url
        return isinstance(find_connector_for_url(url), CatalogDescriptor)
    except Exception:
        return False


def detect_creator_adapter(url: str, source: str = "") -> str:
    """Return canonical adapter name for a creator, album catalog, Imgur, or forum target URL."""
    if _is_youtube_url(url, source):
        return "youtube_atom"
    if _is_x_url(url, source):
        return "x_public"
    if _is_pinterest_url(url, source):
        return "pinterest_rss"
    if _is_imgur_url(url, source):
        return "imgur_public"
    forum_kind = _detect_forum_target(url, source)
    if forum_kind:
        return forum_kind
    if _is_catalog_entity_url(url):
        return "catalog_entity"
    return "generic_portal"


def adapter_honesty_tier(adapter: str, *, has_x_session: bool = False) -> str:
    if adapter in ("youtube_atom", "pinterest_rss"):
        return "tier_a"
    if adapter == "x_public":
        return "tier_b" if has_x_session else "tier_c"
    return "tier_b"


def is_adapter_supported_url(url: str, source: str = "") -> bool:
    """Return True if a dedicated lightweight HTTP adapter handles this URL."""
    parts = urlsplit((url or "").strip())
    if parts.scheme not in ("http", "https") or not parts.netloc:
        return False
    if _is_youtube_url(url, source):
        return True
    if _extract_x_handle(url):
        return True
    if _extract_pinterest_username(url):
        return True
    if _is_imgur_url(url, source):
        return True
    if _detect_forum_target(url, source):
        return True
    if _is_catalog_entity_url(url):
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
        section = "shorts" if kind == "short" else "videos"
        items.append(
            WatchedContentItem(
                item_id=video_id,
                title=title,
                url=link_url,
                published_at=published_at,
                thumbnail_url=thumb_url,
                kind=kind,
                section=section,
                date_precision="exact" if published_at is not None else "unknown",
            )
        )
    return items


async def _resolve_youtube_channel_id_with_status(
    url: str,
    *,
    client: httpx.AsyncClient | None = None,
    known_channel_id: str = "",
) -> tuple[str, int, str]:
    """Resolve YouTube channel UC... ID while preserving real HTTP status and error detail."""
    if known_channel_id and re.fullmatch(r"UC[A-Za-z0-9_-]{20,}", known_channel_id.strip()):
        return known_channel_id.strip(), 200, ""

    match = _CHANNEL_ID_PATH_RE.search(urlsplit(url).path or "")
    if match:
        return match.group(1), 200, ""

    cache_key = canonicalize_youtube_channel_url(url) or _normalize_url_key(url)
    cached = _YOUTUBE_CHANNEL_ID_CACHE.get(cache_key)
    if cached:
        _YOUTUBE_CHANNEL_ID_CACHE.move_to_end(cache_key)
        return cached, 200, ""

    host = (urlsplit(url).hostname or "").lower()
    if host and (HOST_BACKOFF.is_backed_off(host) or get_host_quota_governor().is_backed_off(host)[0]):
        return "", 0, "deferred"

    response = await _conditional_get(
        url,
        client=client,
        extra_headers={
            "Accept": "text/html,application/xhtml+xml",
            "Cookie": _YOUTUBE_CONSENT_COOKIES,
        },
    )
    if response is None:
        return "", 0, "channel_lookup_deferred_or_failed"
    if response.status_code != 200:
        return "", response.status_code, f"channel_lookup_http_{response.status_code}"

    text = response.text[:_MAX_BODY_BYTES]
    for pattern in _CHANNEL_ID_META_PATTERNS:
        found = pattern.search(text)
        if found:
            channel_id = found.group(1)
            _YOUTUBE_CHANNEL_ID_CACHE[cache_key] = channel_id
            _YOUTUBE_CHANNEL_ID_CACHE.move_to_end(cache_key)
            while len(_YOUTUBE_CHANNEL_ID_CACHE) > _YOUTUBE_CHANNEL_ID_CACHE_MAX:
                _YOUTUBE_CHANNEL_ID_CACHE.popitem(last=False)
            return channel_id, 200, ""
    return "", 0, "channel_id_not_found_in_html"


async def resolve_youtube_channel_id(
    url: str,
    *,
    client: httpx.AsyncClient | None = None,
    known_channel_id: str = "",
) -> str:
    """Resolve YouTube channel UC... ID from persisted state, URL path, or cached channel page lookup."""
    channel_id, _, _ = await _resolve_youtube_channel_id_with_status(
        url, client=client, known_channel_id=known_channel_id
    )
    return channel_id


async def fetch_youtube_atom(
    url: str,
    *,
    etag: str = "",
    last_modified: str = "",
    known_channel_id: str = "",
    client: httpx.AsyncClient | None = None,
) -> CreatorFetchResult:
    _LAST_CONDITIONAL_GET_ERROR_RECORDED.set(False)
    channel_id, lookup_status, lookup_detail = await _resolve_youtube_channel_id_with_status(
        url, client=client, known_channel_id=known_channel_id
    )
    if not channel_id:
        lookup_err_recorded = _LAST_CONDITIONAL_GET_ERROR_RECORDED.get() or (lookup_status in (502, 503, 504))
        return CreatorFetchResult(
            items=[],
            etag=etag,
            last_modified=last_modified,
            adapter="youtube_atom",
            tier="tier_a",
            http_status=lookup_status,
            error_detail=lookup_detail,
            error_recorded=lookup_err_recorded,
        )

    feed_url = f"https://www.youtube.com/feeds/videos.xml?channel_id={channel_id}"
    _LAST_CONDITIONAL_GET_ERROR_RECORDED.set(False)
    response = await _conditional_get(
        feed_url,
        client=client,
        etag=etag,
        last_modified=last_modified,
        extra_headers={"Accept": "application/atom+xml,application/xml,text/xml"},
    )
    if response is None:
        feed_err_recorded = _LAST_CONDITIONAL_GET_ERROR_RECORDED.get()
        return CreatorFetchResult(
            items=[],
            etag=etag,
            last_modified=last_modified,
            adapter="youtube_atom",
            resolved_channel_id=channel_id,
            resolved_feed_url=feed_url,
            tier="tier_a",
            http_status=0,
            error_detail="feed_fetch_failed" if feed_err_recorded else "deferred",
            error_recorded=feed_err_recorded,
        )

    new_etag = response.headers.get("ETag") or response.headers.get("etag") or etag
    new_lm = response.headers.get("Last-Modified") or response.headers.get("last-modified") or last_modified
    if response.status_code == 304:
        return CreatorFetchResult(
            items=[],
            etag=new_etag,
            last_modified=new_lm,
            not_modified=True,
            adapter="youtube_atom",
            resolved_channel_id=channel_id,
            resolved_feed_url=feed_url,
            tier="tier_a",
            http_status=304,
        )
    if response.status_code != 200:
        return CreatorFetchResult(
            items=[],
            etag=etag,
            last_modified=last_modified,
            adapter="youtube_atom",
            resolved_channel_id=channel_id,
            resolved_feed_url=feed_url,
            tier="tier_a",
            http_status=response.status_code,
            error_recorded=_LAST_CONDITIONAL_GET_ERROR_RECORDED.get() or (response.status_code in (502, 503, 504)),
        )

    items = parse_youtube_atom_xml(response.content)
    return CreatorFetchResult(
        items=items,
        etag=new_etag,
        last_modified=new_lm,
        not_modified=False,
        adapter="youtube_atom",
        section_orders={"videos": "verified_latest", "shorts": "verified_latest"},
        resolved_channel_id=channel_id,
        resolved_feed_url=feed_url,
        tier="tier_a",
        http_status=200,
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
                section="posts",
                date_precision="exact" if pub is not None else "unknown",
                numeric_id=int(tweet_id) if tweet_id.isdigit() else None,
            )
        )
    return items


async def fetch_x_profile(
    url: str,
    *,
    etag: str = "",
    last_modified: str = "",
    x_authenticated: bool = True,
    client: httpx.AsyncClient | None = None,
    now: datetime | None = None,
) -> CreatorFetchResult:
    handle = _extract_x_handle(url)
    if not handle:
        return CreatorFetchResult(items=[], etag=etag, last_modified=last_modified, adapter="x_public", tier="tier_c")

    # Engine 1: Local authenticated SocialTimeline session (zero paid API, exact Snowflake + UTC datetime)
    session_auth_required = False
    if x_authenticated and client is None:
        try:
            from .x_watch_adapter import fetch_x_authenticated_profile

            auth_items, auth_avatar, auth_req = await fetch_x_authenticated_profile(handle, now=now)
            if auth_items:
                return CreatorFetchResult(
                    items=auth_items,
                    etag=etag,
                    last_modified=last_modified,
                    not_modified=False,
                    adapter="x_session",
                    section_orders={"posts": "verified_latest"},
                    tier="tier_b",
                    http_status=200,
                    avatar_url=auth_avatar,
                )
            if auth_req:
                session_auth_required = True
                logger.info("[NOTIF-WATCH] X session requires login for @%s", handle)
        except Exception as exc:
            logger.debug("X authenticated watcher skipped for @%s: %s", handle, exc)

    # Engine 2: Public syndication fallback (honestly badged Tier C Experimental, unverified_top)
    syndication_url = f"https://syndication.twitter.com/srv/timeline-profile/screen-name/{handle}"
    syndication_host = "syndication.twitter.com"
    response = await _conditional_get(
        syndication_url,
        client=client,
        etag=etag,
        last_modified=last_modified,
        extra_headers={"Accept": "text/html,application/xhtml+xml"},
    )
    syndication_rate_limited = False
    if response is None:
        if HOST_BACKOFF.is_backed_off(syndication_host) or get_host_quota_governor().is_backed_off(syndication_host)[0]:
            syndication_rate_limited = True
    else:
        new_etag = response.headers.get("ETag") or response.headers.get("etag") or etag
        new_lm = response.headers.get("Last-Modified") or response.headers.get("last-modified") or last_modified
        if response.status_code == 429:
            syndication_rate_limited = True
        elif response.status_code == 304:
            return CreatorFetchResult(
                items=[],
                etag=new_etag,
                last_modified=new_lm,
                not_modified=True,
                adapter="x_public",
                tier="tier_c",
                http_status=304,
            )
        elif response.status_code == 200:
            items = _parse_x_syndication_html(response.text[:_MAX_BODY_BYTES], handle, now=now)
            if items:
                return CreatorFetchResult(
                    items=items,
                    etag=new_etag,
                    last_modified=new_lm,
                    not_modified=False,
                    adapter="x_public",
                    section_orders={"posts": "unverified_top"},
                    tier="tier_c",
                    http_status=200,
                )

    return CreatorFetchResult(
        items=[],
        etag=etag,
        last_modified=last_modified,
        adapter="x_public",
        tier="tier_c",
        http_status=0,
        auth_required=session_auth_required,
        error_detail="syndication_rate_limited" if syndication_rate_limited else "",
    )


# ── 3. Pinterest RSS + Optional Session Adapter ──────────────────────────────


def parse_pinterest_rss_xml(
    xml_payload: str | bytes,
    *,
    now: datetime | None = None,
    expected_username: str = "",
) -> list[WatchedContentItem]:
    raw_bytes = xml_payload.encode("utf-8", errors="ignore") if isinstance(xml_payload, str) else xml_payload
    if not raw_bytes or len(raw_bytes) > _MAX_BODY_BYTES or _UNSAFE_XML_RE.search(raw_bytes):
        return []
    try:
        root = ET.fromstring(raw_bytes)
    except ET.ParseError:
        return []

    channel = root.find("channel")
    if expected_username and channel is not None:
        ch_link = (channel.findtext("link") or "").strip()
        if ch_link:
            ch_parsed = _parse_pinterest_target(ch_link)
            if ch_parsed is not None and ch_parsed[0].lower() != expected_username.strip().lower():
                return []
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
                section="pins",
                date_precision="exact" if pub is not None else "unknown",
                numeric_id=int(item_id) if item_id.isdigit() else None,
            )
        )
    # Sort newest first when pubDate exists (preserve relative order for undated items)
    min_dt = datetime.min.replace(tzinfo=timezone.utc)
    items.sort(key=lambda x: (x.published_at is not None, x.published_at or min_dt), reverse=True)
    return items


async def fetch_pinterest_profile(
    url: str,
    *,
    etag: str = "",
    last_modified: str = "",
    client: httpx.AsyncClient | None = None,
    now: datetime | None = None,
) -> CreatorFetchResult:
    parsed = _parse_pinterest_target(url)
    if not parsed:
        return CreatorFetchResult(items=[], etag=etag, last_modified=last_modified, adapter="pinterest_rss", tier="tier_a")

    username, board = parsed
    rss_url = (
        f"https://www.pinterest.com/{username}/{board}.rss"
        if board
        else f"https://www.pinterest.com/{username}/feed.rss"
    )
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
                resolved_feed_url=rss_url,
                tier="tier_a",
                http_status=304,
            )
        if response.status_code == 200:
            items = parse_pinterest_rss_xml(response.content, now=now, expected_username=username)
            if items:
                return CreatorFetchResult(
                    items=items,
                    etag=new_etag,
                    last_modified=new_lm,
                    not_modified=False,
                    adapter="pinterest_rss",
                    section_orders={"pins": "verified_latest"},
                    resolved_feed_url=rss_url,
                    tier="tier_a",
                    http_status=200,
                )

    # Optional authenticated Pinterest session fallback (only when a session is active)
    if client is None:
        try:
            from src.core.runtime_paths import get_app_base_dir
            from .pinterest_service import async_extract_profile, get_pinterest_session_manager

            session_mgr = get_pinterest_session_manager(get_app_base_dir() / "data")
            is_auth = False
            if hasattr(session_mgr, "has_authenticated_session"):
                is_auth = bool(session_mgr.has_authenticated_session())
            if not is_auth and hasattr(session_mgr, "get_session_status"):
                st = session_mgr.get_session_status()
                is_auth = bool(isinstance(st, dict) and st.get("authenticated"))
            if is_auth:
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
                        pub = parse_published_at(pin.get("created_at") or pin.get("published_at"), now=now)
                        items.append(
                            WatchedContentItem(
                                item_id=pid,
                                title=str(pin.get("title") or pin.get("description") or "").strip()[:180],
                                url=str(pin.get("url") or f"https://www.pinterest.com/pin/{pid}/").strip(),
                                published_at=pub,
                                thumbnail_url=str(pin.get("thumbnail_url") or pin.get("image_url") or "").strip(),
                                kind="pin",
                                section="pins",
                                date_precision="exact" if pub is not None else "unknown",
                                numeric_id=int(pid) if pid.isdigit() else None,
                            )
                        )
                    if items:
                        return CreatorFetchResult(
                            items=items,
                            adapter="pinterest_session",
                            section_orders={"pins": "unverified_top"},
                            tier="tier_b",
                            http_status=200,
                        )
        except Exception as exc:
            logger.debug("Pinterest authenticated fallback skipped for %s: %s", username, exc)

    return CreatorFetchResult(items=[], etag=etag, last_modified=last_modified, adapter="pinterest_rss", resolved_feed_url=rss_url, tier="tier_a", http_status=0)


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
        ("short", manifest.get("canonical_shorts")),
        ("album", manifest.get("canonical_albums")),
        ("playlist", manifest.get("canonical_playlists")),
        ("gif", manifest.get("canonical_gifs")),
        ("post", manifest.get("items")),
        ("post", manifest.get("posts")),
    ]
    for bag_key, kind in (
        ("videos", "video"),
        ("shorts", "short"),
        ("albums", "album"),
        ("playlists", "playlist"),
        ("gifs", "gif"),
    ):
        bag = manifest.get(bag_key)
        if isinstance(bag, dict):
            sections.append((kind, bag.get("items")))

    seen_ids: set[str] = set()
    seen_urls: set[str] = set()
    items: list[WatchedContentItem] = []

    for kind, section in sections:
        if not isinstance(section, list):
            continue
        sec_name = {
            "video": "videos",
            "short": "shorts",
            "album": "albums",
            "playlist": "playlists",
            "gif": "gifs",
            "post": "posts",
        }.get(kind, "videos")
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
                        section=sec_name,
                    )
                )
            elif isinstance(entry, dict):
                raw_url = str(entry.get("originalUrl") or entry.get("url") or entry.get("watchUrl") or "").strip()
                if raw_url and base_url and raw_url.startswith("/"):
                    raw_url = urljoin(base_url, raw_url)
                norm_entry_url = _normalize_url_key(raw_url) if raw_url else ""
                ident = str(entry.get("id") or raw_url or "").strip()
                if not ident or ident in seen_ids or (norm_entry_url and norm_entry_url in seen_urls):
                    continue
                seen_ids.add(ident)
                if norm_entry_url:
                    seen_urls.add(norm_entry_url)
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
                date_prec = str(entry.get("publicationDatePrecision") or entry.get("datePrecision") or "unknown").lower()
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
                    raw_d = entry.get(date_key)
                    pub = parse_published_at(raw_d, now=now)
                    if pub is not None:
                        if date_prec == "unknown":
                            if date_key in ("timeAgo", "relativeDate") or (
                                isinstance(raw_d, str)
                                and re.search(
                                    r"\b(ago|há|ha|atrás|atras|yesterday|ontem|just now|moments ago|agora mesmo|agora)\b",
                                    raw_d,
                                    re.I,
                                )
                            ):
                                date_prec = "approx_relative"
                            elif isinstance(raw_d, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", raw_d.strip()):
                                date_prec = "day"
                            else:
                                date_prec = "exact"
                        break
                raw_cnt = entry.get("photoCount") or entry.get("imageCount") or entry.get("count")
                media_cnt = int(raw_cnt) if isinstance(raw_cnt, int) and raw_cnt > 0 else None
                quality = str(entry.get("resolution") or entry.get("quality") or "").strip()
                items.append(
                    WatchedContentItem(
                        item_id=ident,
                        title=title,
                        url=raw_url or base_url,
                        published_at=pub,
                        thumbnail_url=thumb,
                        kind=kind,
                        section=sec_name,
                        date_precision=date_prec if pub is not None else "unknown",
                        author_name=str(entry.get("authorName") or entry.get("creatorName") or "").strip(),
                        media_count=media_cnt,
                        quality_badge=quality,
                    )
                )
    return items


def _hydrate_items_from_cache(
    items: list[WatchedContentItem],
    *,
    now: datetime | None = None,
) -> list[WatchedContentItem]:
    """Zero-cost hydration of unknown/day item publication dates from persistent media_dates SQLite cache."""
    if not items:
        return items
    try:
        cache = get_media_dates_cache()
        item_urls = [
            it.url
            for it in items
            if it.url.startswith("https://") and (it.published_at is None or it.date_precision == "day")
        ]
        if not item_urls:
            return items
        cached = cache.get_cached_dates(item_urls, now=now)
        if not cached:
            return items
        hydrated: list[WatchedContentItem] = []
        for it in items:
            row = cached.get(it.url)
            if row and row.get("status") == "ok" and row.get("published_at"):
                row_prec = str(row.get("date_precision") or "day")
                if it.published_at is None or (it.date_precision == "day" and row_prec == "exact"):
                    dt = parse_published_at(row["published_at"], now=now)
                    if dt is not None:
                        hydrated.append(
                            replace(
                                it,
                                published_at=dt,
                                date_precision=row_prec,
                            )
                        )
                        continue
            hydrated.append(it)
        return hydrated
    except Exception:
        return items


def _coerce_positive_int(raw: Any) -> int | None:
    if isinstance(raw, bool) or raw is None:
        return None
    if isinstance(raw, int):
        return raw if raw > 0 else None
    text = str(raw).strip()
    if text.isdigit():
        val = int(text)
        return val if val > 0 else None
    return None


def _watched_items_from_portal_json(
    payload: dict[str, Any],
    entity_base: str,
    conn: Any,
    *,
    kind: str = "video",
    section: str = "videos",
    now: datetime | None = None,
) -> list[WatchedContentItem]:
    from .video_portal_engine import parse_portal_video_json_items

    prof = conn.profile or {}
    videos_key = prof.get("videosJsonKey") or "videos"
    raw_rows = payload.get(videos_key)
    raw_id_by_key: dict[str, int] = {}
    if isinstance(raw_rows, list):
        for r in raw_rows:
            if not isinstance(r, dict):
                continue
            nid = _coerce_positive_int(r.get("id"))
            if nid is None:
                continue
            for k in (r.get("id"), r.get("eid"), r.get("u")):
                if k is not None and str(k).strip():
                    raw_id_by_key[str(k).strip()] = nid

    parsed_rows = parse_portal_video_json_items(payload, entity_base, conn)
    items: list[WatchedContentItem] = []
    for idx, row in enumerate(parsed_rows):
        item_url = str(row.get("originalUrl") or row.get("url") or entity_base).strip()
        item_id = str(row.get("id") or item_url).strip()
        if not item_id:
            continue
        numeric_id = _coerce_positive_int(row.get("numericId"))
        if numeric_id is None:
            numeric_id = raw_id_by_key.get(item_id) or raw_id_by_key.get(item_url)
        if numeric_id is None and isinstance(raw_rows, list) and idx < len(raw_rows) and isinstance(raw_rows[idx], dict):
            numeric_id = _coerce_positive_int(raw_rows[idx].get("id"))
        raw_time = row.get("timeAgo")
        pub = parse_published_at(raw_time, now=now) if raw_time else None
        date_prec = "approx_relative" if pub is not None else "unknown"
        items.append(
            WatchedContentItem(
                item_id=item_id,
                title=str(row.get("title") or "").strip(),
                url=item_url,
                published_at=pub,
                thumbnail_url=str(row.get("thumbnailUrl") or row.get("thumbnail") or "").strip(),
                kind=kind,
                section=section,
                date_precision=date_prec,
                numeric_id=numeric_id,
                author_name=str(row.get("authorName") or "").strip(),
                quality_badge=str(row.get("resolution") or "").strip(),
            )
        )
    return items


async def fetch_generic_portal_head(
    url: str,
    *,
    etag: str = "",
    last_modified: str = "",
    known_feed_url: str = "",
    client: httpx.AsyncClient | None = None,
    now: datetime | None = None,
) -> CreatorFetchResult:
    """Lightweight page-1 head fetch for video portals & native profiles, gated by HostPriorityGate.low()."""
    parts = urlsplit(url)
    host = (parts.hostname or "").lower()
    if host and HOST_BACKOFF.is_backed_off(host):
        return CreatorFetchResult(items=[], adapter="generic_portal", tier="tier_b")

    # Fast-path: Rich HTML5 Tube JSON endpoints (videosJsonPathTemplate / shortsJsonPathTemplate)
    try:
        from .connector_registry import VideoPortalDescriptor, find_connector_for_url
        from .video_portal_engine import (
            build_portal_entity_page_url,
            detect_portal_entity_kind,
            normalize_portal_entity_base_url,
        )

        conn = find_connector_for_url(url)
    except Exception:
        conn = None
        VideoPortalDescriptor = None  # type: ignore[assignment,misc]

    if (
        VideoPortalDescriptor is not None
        and isinstance(conn, VideoPortalDescriptor)
        and (conn.profile or {}).get("videosJsonPathTemplate")
        and detect_portal_entity_kind(url, conn) in ("creator", "channel")
    ):
        entity_base = normalize_portal_entity_base_url(url, conn) or url
        json_url = known_feed_url or build_portal_entity_page_url(
            entity_base, conn, sort="new", page=1, section="videos"
        )
        json_resp = await _conditional_get(
            json_url,
            client=client,
            etag=etag,
            last_modified=last_modified,
            extra_headers={"Accept": "application/json"},
        )
        if json_resp is not None:
            new_etag = json_resp.headers.get("ETag") or json_resp.headers.get("etag") or etag
            new_lm = json_resp.headers.get("Last-Modified") or json_resp.headers.get("last-modified") or last_modified
            if json_resp.status_code == 304:
                shorts_items: list[WatchedContentItem] = []
                shorts_orders: dict[str, str] = {}
                if (conn.profile or {}).get("shortsJsonPathTemplate"):
                    shorts_url = build_portal_entity_page_url(
                        entity_base, conn, sort="new", page=1, section="shorts"
                    )
                    shorts_resp = await _conditional_get(
                        shorts_url,
                        client=client,
                        extra_headers={"Accept": "application/json"},
                    )
                    if shorts_resp is not None and shorts_resp.status_code == 200:
                        try:
                            shorts_payload = shorts_resp.json()
                        except Exception:
                            shorts_payload = None
                        if isinstance(shorts_payload, dict):
                            shorts_items = _watched_items_from_portal_json(
                                shorts_payload, entity_base, conn, kind="short", section="shorts", now=now
                            )
                            shorts_orders["shorts"] = "verified_latest"
                if shorts_items:
                    shorts_items = _hydrate_items_from_cache(shorts_items, now=now)
                    return CreatorFetchResult(
                        items=shorts_items,
                        etag=new_etag,
                        last_modified=new_lm,
                        not_modified=False,
                        adapter="generic_portal",
                        is_chronological=True,
                        section_orders={"videos": "verified_latest", **shorts_orders},
                        resolved_feed_url=json_url,
                        tier="tier_a",
                        http_status=200,
                    )
                return CreatorFetchResult(
                    items=[],
                    etag=new_etag,
                    last_modified=new_lm,
                    not_modified=True,
                    adapter="generic_portal",
                    is_chronological=True,
                    section_orders={"videos": "verified_latest"},
                    resolved_feed_url=json_url,
                    tier="tier_a",
                    http_status=304,
                )
            if json_resp.status_code == 200:
                try:
                    payload = json_resp.json()
                except Exception:
                    payload = None
                if isinstance(payload, dict):
                    json_items = _watched_items_from_portal_json(
                        payload, entity_base, conn, kind="video", section="videos", now=now
                    )
                    section_orders: dict[str, str] = {"videos": "verified_latest"}
                    if (conn.profile or {}).get("shortsJsonPathTemplate"):
                        shorts_url = build_portal_entity_page_url(
                            entity_base, conn, sort="new", page=1, section="shorts"
                        )
                        shorts_resp = await _conditional_get(
                            shorts_url,
                            client=client,
                            extra_headers={"Accept": "application/json"},
                        )
                        if shorts_resp is not None and shorts_resp.status_code == 200:
                            try:
                                shorts_payload = shorts_resp.json()
                            except Exception:
                                shorts_payload = None
                            if isinstance(shorts_payload, dict):
                                json_items.extend(
                                    _watched_items_from_portal_json(
                                        shorts_payload, entity_base, conn, kind="short", section="shorts", now=now
                                    )
                                )
                                section_orders["shorts"] = "verified_latest"
                    json_items = _hydrate_items_from_cache(json_items, now=now)
                    return CreatorFetchResult(
                        items=json_items,
                        etag=new_etag,
                        last_modified=new_lm,
                        not_modified=False,
                        adapter="generic_portal",
                        is_chronological=True,
                        section_orders=section_orders,
                        resolved_feed_url=json_url,
                        tier="tier_a",
                        http_status=200,
                    )

    # Fast-path 2: XVideos /videos/new/0 JSON endpoints even when auto-discovered connectors
    # lack videosJsonPathTemplate (supports /models/, /pornstars/, /profiles/, /channels/,
    # /amateur-channels/, and bare channel slugs like /cum4k-1 or /pornworld).
    if VideoPortalDescriptor is not None and isinstance(conn, VideoPortalDescriptor) and not (conn.profile or {}).get("videosJsonPathTemplate"):
        from .profile_hub_recent import (
            _build_xvideos_json_candidates,
            _is_xvideos_host,
            _normalize_xvideos_json_payload,
        )

        if _is_xvideos_host(url):
            entity_base = normalize_portal_entity_base_url(url, conn) or url
            xv_candidates: list[str] = []
            if known_feed_url:
                xv_candidates.append(known_feed_url)
            for cand in _build_xvideos_json_candidates(entity_base, sort_mode="new", page=1):
                if cand not in xv_candidates:
                    xv_candidates.append(cand)
            for xv_url in xv_candidates:
                xv_resp = await _conditional_get(
                    xv_url,
                    client=client,
                    etag=etag if xv_url == known_feed_url else "",
                    last_modified=last_modified if xv_url == known_feed_url else "",
                    extra_headers={"Accept": "application/json"},
                )
                if xv_resp is None:
                    continue
                new_etag = xv_resp.headers.get("ETag") or xv_resp.headers.get("etag") or etag
                new_lm = xv_resp.headers.get("Last-Modified") or xv_resp.headers.get("last-modified") or last_modified
                if xv_resp.status_code == 304:
                    return CreatorFetchResult(
                        items=[],
                        etag=new_etag,
                        last_modified=new_lm,
                        not_modified=True,
                        adapter="generic_portal",
                        is_chronological=True,
                        section_orders={"videos": "verified_latest"},
                        resolved_feed_url=xv_url,
                        tier="tier_a",
                        http_status=304,
                    )
                if xv_resp.status_code == 200:
                    try:
                        raw_payload = xv_resp.json()
                    except Exception:
                        raw_payload = None
                    norm_payload = _normalize_xvideos_json_payload(raw_payload)
                    if norm_payload is not None:
                        json_items = _watched_items_from_portal_json(
                            norm_payload, entity_base, conn, kind="video", section="videos", now=now
                        )
                        if json_items:
                            json_items = _hydrate_items_from_cache(json_items, now=now)
                            return CreatorFetchResult(
                                items=json_items,
                                etag=new_etag,
                                last_modified=new_lm,
                                not_modified=False,
                                adapter="generic_portal",
                                is_chronological=True,
                                section_orders={"videos": "verified_latest"},
                                resolved_feed_url=xv_url,
                                tier="tier_a",
                                http_status=200,
                            )

    profile_url = _normalize_portal_profile_subtab(url)
    from .profile_directory_transport import host_priority_gate

    async with host_priority_gate.low(profile_url, max_wait=8.0) as acquired:
        if not acquired:
            logger.info("[NOTIF-WATCH] Deferring generic_portal LOW poll for %s while HIGH playback active", host)
            return CreatorFetchResult(items=[], adapter="generic_portal", tier="tier_b", http_status=0)
        try:
            sig = inspect.signature(read_recent_profile)
            call_kwargs: dict[str, Any] = {}
            if "page" in sig.parameters and "sort" in sig.parameters:
                call_kwargs["page"] = 1
                call_kwargs["sort"] = "latest"
            if "skip_playlists" in sig.parameters:
                call_kwargs["skip_playlists"] = True
            manifest = await read_recent_profile(profile_url, **call_kwargs)
        except TypeError:
            manifest = await read_recent_profile(profile_url)
        except httpx.HTTPStatusError as exc:
            status = exc.response.status_code if exc.response is not None else 0
            err_recorded = False
            if status == 429 and host:
                HOST_BACKOFF.record_429(host, exc.response.headers.get("Retry-After"))
                get_host_quota_governor().record_error(host, status_code=429, retry_after=exc.response.headers.get("Retry-After"))
                err_recorded = True
            elif status in (502, 503, 504) and host:
                get_host_quota_governor().record_error(host, status_code=status)
                err_recorded = True
            return CreatorFetchResult(
                items=[],
                adapter="generic_portal",
                tier="tier_b",
                http_status=status,
                error_recorded=err_recorded,
            )
        except Exception as exc:
            logger.debug("Generic portal head fetch failed for %s: %s", profile_url, exc)
            err_recorded = False
            if host:
                get_host_quota_governor().record_error(host, status_code=None)
                err_recorded = True
            return CreatorFetchResult(
                items=[],
                adapter="generic_portal",
                tier="tier_b",
                http_status=0,
                error_recorded=err_recorded,
            )

    if not isinstance(manifest, dict):
        return CreatorFetchResult(items=[], adapter="generic_portal", tier="tier_b")

    if host:
        get_host_quota_governor().record_success(host, status_code=200)

    items = extract_watched_items_from_manifest(manifest, base_url=profile_url, now=now)
    items = _hydrate_items_from_cache(items, now=now)

    # Verify real publication dates for top undated OR grey-zone (2d-14d approx_relative) candidates
    ref_dt = _ensure_utc(now) if now is not None else datetime.now(timezone.utc)
    def _needs_date_probe(it: WatchedContentItem) -> bool:
        if not it.url.startswith("https://"):
            return False
        if it.published_at is None:
            return True
        if it.date_precision == "approx_relative":
            age = ref_dt - _ensure_utc(it.published_at)
            return timedelta(days=2) < age <= timedelta(days=14)
        return False

    if any(_needs_date_probe(it) for it in items[:MAX_PROBES_PER_CREATOR_PER_CYCLE + 2]):
        try:
            head_slice = items[:MAX_PROBES_PER_CREATOR_PER_CYCLE + 2]
            verified_head = await verify_unknown_candidate_dates(
                head_slice, client=client, now=now, max_checks=MAX_PROBES_PER_CREATOR_PER_CYCLE
            )
            if verified_head:
                items = list(verified_head) + items[len(head_slice):]
        except Exception as exc:
            logger.debug("Top candidate date verification skipped for %s: %s", profile_url, exc)

    pd = manifest.get("profile_data") or {}
    active_sort = str(pd.get("activeSort") or manifest.get("activeSort") or "").strip().lower()
    caps = manifest.get("recent_capabilities") or {}
    sort_verified_raw = pd.get("sortVerified") if "sortVerified" in pd else manifest.get("sortVerified")
    if sort_verified_raw is not None:
        is_chronological = bool(sort_verified_raw) and active_sort in ("new", "newest", "latest", "recent", "")
        video_order = "verified_latest" if (bool(sort_verified_raw) or caps.get("videos") == "source_latest") else "unverified_top"
    else:
        is_chronological = active_sort in ("new", "newest", "latest", "recent")
        video_order = "verified_latest" if (is_chronological or caps.get("videos") == "source_latest") else "unverified_top"

    shorts_sort = str(manifest.get("shortsSort") or pd.get("shortsSort") or "").strip().lower()
    if shorts_sort and shorts_sort not in ("new", "newest", "latest", "recent"):
        shorts_order = "unverified_top"
    elif caps.get("shorts") == "source_latest":
        shorts_order = "verified_latest"
    else:
        shorts_order = video_order if (not shorts_sort and sort_verified_raw is not False) else "unverified_top"

    album_order = "verified_latest" if caps.get("albums") == "source_latest" else "unverified_top"
    avatar = str(pd.get("avatarUrl") or manifest.get("cover_url") or "").strip()

    return CreatorFetchResult(
        items=items,
        adapter="generic_portal",
        is_chronological=video_order == "verified_latest",
        section_orders={
            "videos": video_order,
            "shorts": shorts_order,
            "albums": album_order,
            "gifs": "unverified_top",
            "playlists": "unverified_top",
        },
        tier="tier_b",
        http_status=200,
        avatar_url=avatar,
    )


async def probe_thumbnail_last_modified(
    candidates: Sequence[WatchedContentItem],
    *,
    entity_url: str = "",
    client: httpx.AsyncClient | None = None,
    now: datetime | None = None,
    max_checks: int = 8,
) -> list[WatchedContentItem]:
    """Probe CDN thumbnail HEAD Last-Modified for undated catalog candidates, cached by item.url."""
    from ..core.network_profiles import resolve_anti_hotlink_headers
    from .original_image_resolver import is_placeholder_media_url

    ref_dt = _ensure_utc(now) if now is not None else datetime.now(timezone.utc)
    trusted_prec = frozenset({"exact", "day", "rss", "api"})

    def _needs_probe(it: WatchedContentItem) -> bool:
        if not it.url.startswith(("http://", "https://")):
            return False
        if it.published_at is not None and str(it.date_precision or "").lower() in trusted_prec:
            return False
        thumb_u = (it.thumbnail_url or "").strip()
        if not thumb_u.startswith("https://") or is_placeholder_media_url(thumb_u):
            return False
        return True

    cache = None
    cached_map: dict[str, dict[str, Any]] = {}
    try:
        cache = get_media_dates_cache()
        probe_urls = [it.url for it in candidates if it.url.startswith(("http://", "https://"))]
        if probe_urls:
            cached_map = cache.get_cached_dates(probe_urls, now=now)
    except Exception:
        cache = None

    owns_client = client is None
    active_client = client
    out: list[WatchedContentItem] = []
    checked = 0
    try:
        for item in candidates:
            if not _needs_probe(item):
                out.append(item)
                continue

            cached_row = cached_map.get(item.url)
            if cached_row is not None:
                c_status = str(cached_row.get("status") or "")
                if c_status == "ok" and cached_row.get("published_at"):
                    cached_dt = parse_published_at(cached_row["published_at"], now=now)
                    if cached_dt is not None:
                        c_prec = str(cached_row.get("date_precision") or "exact")
                        out.append(
                            replace(
                                item,
                                published_at=cached_dt,
                                date_precision="exact" if c_prec == "exact" else c_prec,
                                probe_status="ok",
                            )
                        )
                        continue
                # Negative cache hit -> skip network HEAD
                out.append(replace(item, probe_status=c_status or "not_found"))
                continue

            if checked >= max_checks:
                out.append(replace(item, probe_status="deferred"))
                continue
            checked += 1

            if active_client is None:
                active_client = httpx.AsyncClient(
                    timeout=httpx.Timeout(connect=5.0, read=6.0, write=5.0, pool=5.0),
                    follow_redirects=True,
                    max_redirects=5,
                    transport=PublicHTTPSHttpxTransport(),
                )

            provider_host = (urlsplit(item.url).hostname or "unknown").lower()
            headers = resolve_anti_hotlink_headers(
                item.thumbnail_url,
                referer=entity_url or item.url,
            )
            try:
                resp = await active_client.head(item.thumbnail_url, headers=headers, timeout=6.0)
            except Exception as exc:
                logger.debug("CDN HEAD Last-Modified failed for %s: %s", item.thumbnail_url, exc)
                if cache is not None:
                    try:
                        cache.upsert_media_date(
                            url=item.url,
                            provider=provider_host,
                            published_at=None,
                            date_precision="unknown",
                            date_source="cdn_last_modified",
                            status="transient_err",
                            now=now,
                        )
                    except Exception:
                        pass
                out.append(replace(item, probe_status="transient_err"))
                continue

            lm_raw = (resp.headers.get("Last-Modified") or resp.headers.get("last-modified") or "").strip()
            if resp.status_code == 200 and lm_raw:
                try:
                    parsed_lm = parsedate_to_datetime(lm_raw)
                    lm_utc = _ensure_utc(parsed_lm)
                except Exception:
                    lm_utc = None
                if lm_utc is not None and lm_utc <= ref_dt + timedelta(days=1):
                    if cache is not None:
                        try:
                            cache.upsert_media_date(
                                url=item.url,
                                provider=provider_host,
                                published_at=lm_utc.isoformat(),
                                date_precision="exact",
                                date_source="cdn_last_modified",
                                status="ok",
                                now=now,
                            )
                        except Exception:
                            pass
                    out.append(
                        replace(
                            item,
                            published_at=lm_utc,
                            date_precision="exact",
                            probe_status="ok",
                        )
                    )
                    continue

            neg_status = "not_found" if resp.status_code in (200, 404, 410) else ("challenge_err" if resp.status_code in (403, 503) else "transient_err")
            if cache is not None:
                try:
                    cache.upsert_media_date(
                        url=item.url,
                        provider=provider_host,
                        published_at=None,
                        date_precision="unknown",
                        date_source="cdn_last_modified",
                        status=neg_status,
                        now=now,
                    )
                except Exception:
                    pass
            out.append(replace(item, probe_status=neg_status))
    finally:
        if owns_client and active_client is not None:
            try:
                await active_client.aclose()
            except Exception:
                pass
    return out


async def fetch_catalog_entity_head(
    url: str,
    *,
    etag: str = "",
    last_modified: str = "",
    known_feed_url: str = "",
    client: httpx.AsyncClient | None = None,
    now: datetime | None = None,
) -> CreatorFetchResult:
    """Lightweight conditional-HTTP adapter for album/image CatalogDescriptor artists, channels, tags & categories."""
    from .connector_registry import CatalogDescriptor, find_connector_for_url
    from .gallery_catalog_engine import parse_catalog_html_items

    conn = find_connector_for_url(url)
    if not isinstance(conn, CatalogDescriptor):
        return await fetch_generic_portal_head(url, now=now)

    base_clean_url = url.strip()
    base_path_low = (urlsplit(base_clean_url).path or "").rstrip("/").lower()
    known_clean = (known_feed_url or "").strip()
    extra_hdrs = {"Accept": "text/html,application/xhtml+xml", "Referer": conn.effective_base_url() + "/"}

    def _convert_rows(raw_rows: list[dict[str, Any]]) -> list[WatchedContentItem]:
        _INVALID_CATALOG_NUM_IDS = frozenset({360, 480, 720, 1080, 1440, 2160, 4320})

        def _extract_catalog_numeric_id(item_url_str: str) -> int | None:
            path_str = urlsplit(item_url_str).path
            for m in re.finditer(r"(\d{4,12})(?:[-/]|$)", path_str):
                raw_num = m.group(1)
                val = int(raw_num)
                if val in _INVALID_CATALOG_NUM_IDS:
                    continue
                if len(raw_num) == 4 and 1990 <= val <= 2099:
                    continue
                return val
            return None

        converted: list[WatchedContentItem] = []
        for row in raw_rows:
            item_url = str(row.get("albumUrl") or row.get("originalUrl") or "").strip()
            if not item_url:
                continue
            item_id = str(row.get("id") or item_url).strip()
            is_gif = row.get("type") == "gif" or row.get("mediaType") == "gif"
            num_id = _extract_catalog_numeric_id(item_url)
            raw_cnt = row.get("photoCount")
            pub = parse_published_at(row.get("publishedAt"), now=now)
            date_prec = str(row.get("publicationDatePrecision") or ("exact" if pub is not None else "unknown"))
            if pub is None:
                date_prec = "unknown"
            converted.append(
                WatchedContentItem(
                    item_id=item_id,
                    title=str(row.get("title") or "").strip()[:180],
                    url=item_url,
                    published_at=pub,
                    thumbnail_url=str(row.get("previewHdUrl") or row.get("thumbnail") or "").strip(),
                    kind="gif" if is_gif else "album",
                    section="gifs" if is_gif else "albums",
                    date_precision=date_prec,
                    numeric_id=num_id,
                    author_name=str(row.get("creatorName") or "").strip(),
                    media_count=int(raw_cnt) if isinstance(raw_cnt, int) and raw_cnt > 0 else None,
                )
            )
        return converted

    resolved_feed_url = known_clean or base_clean_url
    fetch_url = resolved_feed_url
    response = None
    pre_parsed_items: list[WatchedContentItem] | None = None

    already_explicit_recent = "/recent" in base_path_low or "/latest" in base_path_low
    if not known_clean and not already_explicit_recent:
        base_parts = urlsplit(base_clean_url)
        base_host = (base_parts.hostname or "").lower().removeprefix("www.")
        recent_cand = urlunsplit((base_parts.scheme, base_parts.netloc, base_parts.path.rstrip("/") + "/recent/", base_parts.query, ""))
        probe_resp = await _conditional_get(
            recent_cand,
            client=client,
            etag="",
            last_modified="",
            extra_headers=extra_hdrs,
        )
        if probe_resp is not None and probe_resp.status_code == 200:
            probe_final = str(probe_resp.url or recent_cand)
            probe_parts = urlsplit(probe_final)
            probe_host = (probe_parts.hostname or "").lower().removeprefix("www.")
            host_ok = bool(probe_host) and (conn.matches_host(probe_host) or (bool(base_host) and probe_host == base_host))
            probe_path_low = (probe_parts.path or "").rstrip("/").lower()
            prefix_ok = host_ok and ((not base_path_low) or probe_path_low.startswith(base_path_low + "/"))
            not_listing = not any(tok in probe_path_low for tok in ("/search/", "/popular/"))
            if prefix_ok and not_listing and ("/recent" in probe_path_low or "/latest" in probe_path_low):
                probe_rows, _ = parse_catalog_html_items(
                    probe_resp.text[:_MAX_BODY_BYTES],
                    conn,
                    base_url=probe_final,
                    current_page=1,
                )
                probe_items = _convert_rows(probe_rows)
                if probe_items:
                    resolved_feed_url = probe_final
                    fetch_url = probe_final
                    response = probe_resp
                    pre_parsed_items = probe_items
        if response is None:
            resolved_feed_url = base_clean_url
            fetch_url = base_clean_url

    if response is None:
        response = await _conditional_get(
            fetch_url,
            client=client,
            etag=etag,
            last_modified=last_modified,
            extra_headers=extra_hdrs,
        )
    if response is None:
        return CreatorFetchResult(
            items=[],
            etag=etag,
            last_modified=last_modified,
            adapter="catalog_entity",
            resolved_feed_url=resolved_feed_url,
            tier="tier_b",
            http_status=0,
        )

    new_etag = response.headers.get("ETag") or response.headers.get("etag") or etag
    new_lm = response.headers.get("Last-Modified") or response.headers.get("last-modified") or last_modified
    if response.status_code == 304:
        return CreatorFetchResult(
            items=[],
            etag=new_etag,
            last_modified=new_lm,
            not_modified=True,
            adapter="catalog_entity",
            resolved_feed_url=resolved_feed_url,
            tier="tier_b",
            http_status=304,
        )
    if response.status_code != 200:
        return CreatorFetchResult(
            items=[],
            etag=etag,
            last_modified=last_modified,
            adapter="catalog_entity",
            resolved_feed_url=resolved_feed_url,
            tier="tier_b",
            http_status=response.status_code,
        )

    final_url = str(response.url or fetch_url)
    final_path_low = (urlsplit(final_url).path or "").lower()
    req_path_low = (urlsplit(base_clean_url).path or "").lower()
    if any(tok in final_path_low for tok in ("/search/", "/popular/")) and not any(
        tok in req_path_low for tok in ("/search/", "/popular/")
    ):
        logger.warning("[NOTIF-WATCH] catalog_entity redirected %s -> %s (rejecting)", fetch_url, final_url)
        return CreatorFetchResult(
            items=[],
            etag=etag,
            last_modified=last_modified,
            adapter="catalog_entity",
            resolved_feed_url=base_clean_url,
            tier="tier_b",
            http_status=0,
            error_detail="redirected_to_listing",
        )

    if pre_parsed_items is not None:
        items = pre_parsed_items
    else:
        raw_items, _ = parse_catalog_html_items(response.text[:_MAX_BODY_BYTES], conn, base_url=final_url, current_page=1)
        items = _convert_rows(raw_items)

    resolved_path_low = (urlsplit(resolved_feed_url).path or "").lower()
    is_explicit_recent = "/recent" in resolved_path_low or "/latest" in resolved_path_low
    has_verified_dates = bool(items) and sum(1 for it in items if it.published_at is not None) > (len(items) / 2)
    order_mode = "verified_latest" if (has_verified_dates or is_explicit_recent) else "non_chronological"
    return CreatorFetchResult(
        items=items,
        etag=new_etag,
        last_modified=new_lm,
        not_modified=False,
        adapter="catalog_entity",
        is_chronological=(order_mode == "verified_latest"),
        section_orders={"albums": order_mode, "gifs": order_mode},
        resolved_feed_url=resolved_feed_url,
        tier="tier_b",
        http_status=200,
    )


async def verify_unknown_candidate_dates(
    candidates: Sequence[WatchedContentItem],
    *,
    client: httpx.AsyncClient | None = None,
    now: datetime | None = None,
    max_checks: int = MAX_PROBES_PER_CREATOR_PER_CYCLE,
    upgrade_day_precision: bool = False,
) -> list[WatchedContentItem]:
    """Verify real uploadDate/datePublished from watch pages, backed by persistent media_dates cache."""
    from .profile_hub_publication_dates import extract_portal_tube_publication_date

    ref_dt = _ensure_utc(now) if now is not None else datetime.now(timezone.utc)

    def _is_grey_zone_approx(it: WatchedContentItem) -> bool:
        if it.published_at is None or it.date_precision != "approx_relative":
            return False
        age = ref_dt - _ensure_utc(it.published_at)
        return timedelta(days=2) < age <= timedelta(days=14)

    def _needs_day_upgrade(it: WatchedContentItem) -> bool:
        return upgrade_day_precision and it.date_precision == "day"

    cache = None
    cached_map: dict[str, dict[str, Any]] = {}
    try:
        cache = get_media_dates_cache()
        probe_urls = [
            it.url
            for it in candidates
            if it.url.startswith("https://")
            and (it.published_at is None or _is_grey_zone_approx(it) or _needs_day_upgrade(it))
        ]
        if probe_urls:
            cached_map = cache.get_cached_dates(probe_urls, now=now)
    except Exception:
        cache = None

    out: list[WatchedContentItem] = []
    checked = 0
    for item in candidates:
        is_grey = _is_grey_zone_approx(item)
        needs_day_up = _needs_day_upgrade(item)
        if (item.published_at is not None and not is_grey and not needs_day_up) or not item.url.startswith("https://"):
            out.append(item)
            continue

        cached_row = cached_map.get(item.url)
        if cached_row is not None:
            c_status = str(cached_row.get("status") or "")
            c_prec = str(cached_row.get("date_precision") or "day")
            if needs_day_up:
                if c_status == "ok" and c_prec == "exact" and cached_row.get("published_at"):
                    verified_dt = parse_published_at(cached_row["published_at"], now=now)
                    if verified_dt is not None:
                        out.append(
                            replace(
                                item,
                                published_at=verified_dt,
                                date_precision="exact",
                                probe_status="ok",
                            )
                        )
                        continue
                out.append(item)
                continue
            if c_status == "ok" and cached_row.get("published_at"):
                verified_dt = parse_published_at(cached_row["published_at"], now=now)
                if verified_dt is not None:
                    out.append(
                        replace(
                            item,
                            published_at=verified_dt,
                            date_precision=c_prec,
                            probe_status="ok",
                        )
                    )
                    continue
            # Cached negative result -> skip re-fetching, expose status for grey-zone handling
            out.append(replace(item, probe_status=c_status or "not_found"))
            continue

        if checked >= max_checks:
            out.append(replace(item, probe_status="deferred") if is_grey else item)
            continue

        checked += 1
        resp = await _conditional_get(item.url, client=client, extra_headers={"Accept": "text/html,application/xhtml+xml"})
        provider_host = (urlsplit(item.url).hostname or "unknown").lower()
        if resp is None:
            out.append(replace(item, probe_status="transient_err") if is_grey else item)
            continue
        if resp.status_code == 200:
            parsed_info = extract_portal_tube_publication_date(resp.text[:_MAX_BODY_BYTES], now=now)
            if isinstance(parsed_info, dict):
                raw_val = parsed_info.get("value") or parsed_info.get("raw")
                verified_dt = parse_published_at(raw_val, now=now)
                if verified_dt is not None:
                    prec = "day" if parsed_info.get("precision") == "day" else "exact"
                    stored_pub = verified_dt.strftime("%Y-%m-%d") if prec == "day" else verified_dt.isoformat()
                    if cache is not None:
                        try:
                            cache.upsert_media_date(
                                url=item.url,
                                provider=provider_host,
                                published_at=stored_pub,
                                date_precision=prec,
                                date_source="json_ld",
                                status="ok",
                                now=now,
                            )
                        except Exception:
                            pass
                    if needs_day_up and prec != "exact":
                        out.append(replace(item, probe_status="ok"))
                        continue
                    out.append(
                        replace(
                            item,
                            published_at=verified_dt,
                            date_precision=prec,
                            probe_status="ok",
                        )
                    )
                    continue
            if cache is not None:
                try:
                    cache.upsert_media_date(
                        url=item.url,
                        provider=provider_host,
                        published_at=None,
                        date_precision="unknown",
                        date_source="none",
                        status="not_found",
                        now=now,
                    )
                except Exception:
                    pass
            out.append(replace(item, probe_status="not_found") if is_grey else item)
            continue
        elif resp.status_code in (404, 410) and cache is not None:
            try:
                cache.upsert_media_date(
                    url=item.url,
                    provider=provider_host,
                    published_at=None,
                    date_precision="unknown",
                    date_source="none",
                    status="not_found",
                    now=now,
                )
            except Exception:
                pass
            out.append(replace(item, probe_status="not_found") if is_grey else item)
            continue
        elif resp.status_code in (403, 503) and cache is not None:
            try:
                cache.upsert_media_date(
                    url=item.url,
                    provider=provider_host,
                    published_at=None,
                    date_precision="unknown",
                    date_source="none",
                    status="challenge_err",
                    now=now,
                )
            except Exception:
                pass
            out.append(replace(item, probe_status="challenge_err") if is_grey else item)
            continue
        out.append(replace(item, probe_status="transient_err") if is_grey else item)
    return out


# ── 5. Imgur Public API Adapter ──────────────────────────────────────────────


def parse_imgur_json(
    payload: Any,
    target_kind: str,
    target_id: str,
    *,
    now: datetime | None = None,
) -> list[WatchedContentItem]:
    """Parse Imgur v3 gallery/account JSON or post/v1 album JSON into WatchedContentItem list."""
    if not isinstance(payload, dict):
        return []

    items: list[WatchedContentItem] = []
    seen: set[str] = set()

    if target_kind == "album":
        media_list = payload.get("media")
        if not isinstance(media_list, list) and isinstance(payload.get("data"), dict):
            media_list = payload["data"].get("images") or payload["data"].get("media")
        if not isinstance(media_list, list):
            return []
        album_title = str(payload.get("title") or (payload.get("data") or {}).get("title") or "").strip()
        for entry in media_list:
            if not isinstance(entry, dict):
                continue
            mid = str(entry.get("id") or "").strip()
            if not mid or mid in seen:
                continue
            seen.add(mid)
            item_id = f"imgur:{target_id}:{mid}"
            m_url = str(entry.get("url") or entry.get("link") or f"https://imgur.com/a/{target_id}#{mid}").strip()
            meta = entry.get("metadata") if isinstance(entry.get("metadata"), dict) else {}
            title = str(meta.get("title") or meta.get("description") or entry.get("title") or album_title).strip()[:180]
            pub = parse_published_at(
                entry.get("updated_at") or entry.get("created_at") or entry.get("datetime"),
                now=now,
            )
            thumb_url = ""
            if m_url.startswith("https://i.imgur.com/") and not re.search(r"\.(?:mp4|webm|gifv)(?:\?|$)", m_url, re.I):
                thumb_url = m_url
            items.append(
                WatchedContentItem(
                    item_id=item_id,
                    title=title,
                    url=m_url,
                    published_at=pub,
                    thumbnail_url=thumb_url,
                    kind="album",
                    section="albums",
                    date_precision="exact" if pub is not None else "unknown",
                )
            )
        # Newest media first when timestamps exist
        items.sort(key=lambda x: x.published_at or datetime.min.replace(tzinfo=timezone.utc), reverse=True)
        return items

    raw_data = payload.get("data")
    if isinstance(raw_data, dict):
        raw_list = raw_data.get("items") or raw_data.get("posts") or []
    elif isinstance(raw_data, list):
        raw_list = raw_data
    else:
        raw_list = []

    for entry in raw_list:
        if not isinstance(entry, dict):
            continue
        eid = str(entry.get("id") or "").strip()
        if not eid or eid in seen:
            continue
        seen.add(eid)
        item_id = f"imgur:{eid}"
        title = str(entry.get("title") or entry.get("description") or "").strip()[:180]
        link = str(entry.get("link") or f"https://imgur.com/gallery/{eid}").strip()
        pub = parse_published_at(entry.get("datetime") or entry.get("created_at"), now=now)
        cover = str(entry.get("cover") or "").strip()
        if cover:
            thumb = f"https://i.imgur.com/{cover}m.jpg"
        elif "i.imgur.com" in link and not re.search(r"\.(?:mp4|webm|gifv)(?:\?|$)", link, re.I):
            thumb = link
        else:
            thumb = ""
        kind = "album" if entry.get("is_album") else ("gif" if entry.get("animated") else "post")
        if entry.get("favorite") is True:
            sec = "favorites"
        elif kind == "album":
            sec = "albums"
        elif kind == "gif":
            sec = "gifs"
        else:
            sec = "submissions" if target_kind == "user" else "posts"
        img_cnt = entry.get("images_count")
        items.append(
            WatchedContentItem(
                item_id=item_id,
                title=title,
                url=link,
                published_at=pub,
                thumbnail_url=thumb,
                kind=kind,
                section=sec,
                date_precision="exact" if pub is not None else "unknown",
                media_count=int(img_cnt) if isinstance(img_cnt, int) and img_cnt > 0 else None,
            )
        )
    return items


async def fetch_imgur_recent(
    url: str,
    *,
    etag: str = "",
    last_modified: str = "",
    client: httpx.AsyncClient | None = None,
    now: datetime | None = None,
) -> CreatorFetchResult:
    target = _parse_imgur_target(url)
    if target is None:
        return CreatorFetchResult(items=[], etag=etag, last_modified=last_modified, adapter="imgur_public", tier="tier_b")

    kind, ident = target
    extra_headers: dict[str, str] = {
        "Accept": "application/json",
        "Referer": "https://imgur.com/",
    }
    if kind == "user":
        api_url = f"https://api.imgur.com/3/account/{ident}/submissions/0"
        extra_headers["Authorization"] = f"Client-ID {_IMGUR_CLIENT_ID}"
    elif kind == "tag":
        api_url = f"https://api.imgur.com/3/gallery/t/{ident}/time/0"
        extra_headers["Authorization"] = f"Client-ID {_IMGUR_CLIENT_ID}"
    elif kind == "subreddit":
        api_url = f"https://api.imgur.com/3/gallery/r/{ident}/time/0"
        extra_headers["Authorization"] = f"Client-ID {_IMGUR_CLIENT_ID}"
    else:
        api_url = f"https://api.imgur.com/post/v1/albums/{ident}?client_id={_IMGUR_CLIENT_ID}&include=media,account"

    response = await _conditional_get(
        api_url,
        client=client,
        etag=etag,
        last_modified=last_modified,
        extra_headers=extra_headers,
        is_imgur=True,
    )
    if response is None:
        return CreatorFetchResult(items=[], etag=etag, last_modified=last_modified, adapter="imgur_public", tier="tier_b", http_status=0)

    new_etag = response.headers.get("ETag") or response.headers.get("etag") or etag
    new_lm = response.headers.get("Last-Modified") or response.headers.get("last-modified") or last_modified
    if response.status_code == 304:
        return CreatorFetchResult(
            items=[],
            etag=new_etag,
            last_modified=new_lm,
            not_modified=True,
            adapter="imgur_public",
            resolved_feed_url=api_url,
            tier="tier_b",
            http_status=304,
        )
    if response.status_code != 200:
        return CreatorFetchResult(items=[], etag=etag, last_modified=last_modified, adapter="imgur_public", resolved_feed_url=api_url, tier="tier_b", http_status=response.status_code)

    try:
        payload = response.json()
    except Exception:
        return CreatorFetchResult(items=[], etag=new_etag, last_modified=new_lm, adapter="imgur_public", tier="tier_b", http_status=200)

    items = parse_imgur_json(payload, kind, ident, now=now)
    return CreatorFetchResult(
        items=items,
        etag=new_etag,
        last_modified=new_lm,
        not_modified=False,
        adapter="imgur_public",
        section_orders={
            "albums": "verified_latest",
            "gifs": "verified_latest",
            "posts": "verified_latest",
            "submissions": "verified_latest",
            "favorites": "unverified_top",
        },
        resolved_feed_url=api_url,
        tier="tier_b",
        http_status=200,
    )


# ── 6. Forum / Viper Thread & Subforum (Community) Adapters ──────────────────


def parse_forum_rss_xml(
    xml_payload: str | bytes,
    *,
    kind: str = "forum_thread",
    now: datetime | None = None,
) -> list[WatchedContentItem]:
    """Parse XenForo / vBulletin RSS XML feed into WatchedContentItem list."""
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
    seen: set[str] = set()
    for node in nodes:
        link = (node.findtext("link") or "").strip()
        guid = (node.findtext("guid") or "").strip()
        item_id = guid or link
        if not item_id:
            continue
        title = html.unescape((node.findtext("title") or "").strip())[:180]
        pub = parse_published_at(node.findtext("pubDate"), now=now)
        tm = _FORUM_NUMERIC_THREAD_ID_RE.search(link or item_id)
        num_id = int(next(g for g in tm.groups() if g)) if tm else None
        # Unify RSS <-> HTML thread IDs so switching between RSS and HTML never duplicates alerts
        if kind == "forum_thread" and num_id is not None:
            unified_id = f"thread-{num_id}"
        else:
            unified_id = item_id
        if unified_id in seen:
            continue
        seen.add(unified_id)
        items.append(
            WatchedContentItem(
                item_id=unified_id,
                title=title,
                url=link or guid,
                published_at=pub,
                thumbnail_url="",
                kind=kind,
                section="threads" if kind == "forum_thread" else "replies",
                date_precision="exact" if pub is not None else "unknown",
                numeric_id=num_id,
            )
        )
    return items


def _extract_forum_first_post_image(node: Any, page_url: str) -> str:
    """Extract first content thumbnail inside a forum post/thread row (skipping avatars/smilies/icons)."""
    for img in node.css("img"):
        cls = str(img.attributes.get("class") or "").lower()
        parent_cls = str(img.parent.attributes.get("class") or "").lower() if img.parent is not None else ""
        if any(skip in cls for skip in ("avatar", "smilie", "emoji", "inlineimg", "reaction")):
            continue
        if any(skip in parent_cls for skip in ("avatar", "smilie", "emoji")):
            continue
        raw = str(img.attributes.get("data-src") or img.attributes.get("data-original") or img.attributes.get("src") or "").strip()
        if not raw or raw.startswith("data:"):
            continue
        low = raw.lower()
        if any(bad in low for bad in ("avatar", "smilie", "emoji", "icon", "blank.gif", "spacer", "1x1")):
            continue
        return urljoin(page_url, raw)
    return ""


def _build_forum_page_url(clean_url: str, page_num: int, *, is_xf: bool) -> str:
    if page_num <= 1:
        return clean_url
    parsed = urlsplit(clean_url)
    if "showthread.php" in parsed.path.lower():
        clean_q = re.sub(r"(?:^|&)page=\d+", "", parsed.query or "").strip("&")
        sep = "&" if clean_q else ""
        return f"{parsed.scheme}://{parsed.netloc}{parsed.path}?{clean_q}{sep}page={page_num}"
    suffix = f"/page-{page_num}" if is_xf else f"/page{page_num}"
    return clean_url.rstrip("/") + suffix


def _extract_forum_last_page_num_and_url(html_text: str, base_url: str) -> tuple[int, str, bool]:
    """Discover (last_page_num, last_page_url, is_xenforo_style) of a vBulletin or XenForo thread."""
    clean_base = normalize_forum_thread_url(base_url)
    best_page = 1
    best_url = clean_base
    is_xenforo_style = bool(re.search(r"/threads/[^/?#]+\.\d+", clean_base, re.I))

    for m in re.finditer(r'href=["\']([^"\']+?/page(-?)(\d+)(?:/|\?[^"\']*)?)["\']', html_text, re.IGNORECASE):
        href, hyphen, num_str = m.group(1), m.group(2), m.group(3)
        try:
            page_num = int(num_str)
        except ValueError:
            continue
        if page_num > best_page:
            best_page = page_num
            best_url = urljoin(clean_base + "/", html.unescape(href))
            if hyphen == "-":
                is_xenforo_style = True

    if "showthread.php" in clean_base.lower():
        for m in re.finditer(r'href=["\']([^"\']*?showthread\.php\?[^"\']*?[?&]page=(\d+)[^"\']*)["\']', html_text, re.IGNORECASE):
            href, num_str = m.group(1), m.group(2)
            try:
                page_num = int(num_str)
            except ValueError:
                continue
            if page_num > best_page:
                best_page = page_num
                best_url = urljoin(clean_base, html.unescape(href))

    of_match = re.search(r"Page\s+\d+\s+of\s+(\d+)", html_text, re.IGNORECASE)
    if of_match:
        try:
            total = int(of_match.group(1))
            if total > best_page:
                best_page = total
                best_url = _build_forum_page_url(clean_base, total, is_xf=is_xenforo_style)
        except ValueError:
            pass

    return best_page, best_url, is_xenforo_style


def _extract_forum_last_page_url(html_text: str, base_url: str) -> str:
    _, last_url, _ = _extract_forum_last_page_num_and_url(html_text, base_url)
    return last_url


def parse_forum_thread_posts_html(
    html_text: str,
    page_url: str,
    *,
    now: datetime | None = None,
) -> list[WatchedContentItem]:
    """Parse individual posts from a vBulletin or XenForo thread page (newest first)."""
    if not html_text:
        return []
    from selectolax.lexbor import LexborHTMLParser

    parser = LexborHTMLParser(html_text)
    items: list[WatchedContentItem] = []
    seen: set[str] = set()

    # 1. XenForo 2.x: article.message--post[data-content="post-12345"]
    xf_posts = parser.css("article.message--post[data-content], article.message[data-content]")
    for node in xf_posts:
        post_id = str(node.attributes.get("data-content") or node.attributes.get("id") or "").strip()
        if not post_id or post_id in seen:
            continue
        seen.add(post_id)
        num_m = _FORUM_NUMERIC_POST_ID_RE.search(post_id)
        num_id = int(num_m.group(1)) if num_m else None
        author = str(node.attributes.get("data-author") or "").strip()
        time_el = node.css_first("time.u-dt[datetime], time[datetime]")
        pub = parse_published_at(time_el.attributes.get("datetime") if time_el is not None else None, now=now)
        link_el = node.css_first("a[href*='#post-'], a[href*='/post-'], header a[href]")
        post_url = urljoin(page_url, link_el.attributes.get("href") or "") if link_el is not None else f"{page_url}#{post_id}"
        body_el = node.css_first(".message-body .bbWrapper, .message-content")
        snippet = re.sub(r"\s+", " ", body_el.text(strip=True))[:120] if body_el is not None else ""
        title = f"{author}: {snippet}" if author and snippet else (author or snippet)
        thumb = _extract_forum_first_post_image(body_el or node, page_url)
        items.append(
            WatchedContentItem(
                item_id=post_id,
                title=title[:180],
                url=post_url,
                published_at=pub,
                thumbnail_url=thumb,
                kind="forum_post",
                section="replies",
                date_precision="exact" if pub is not None else "unknown",
                numeric_id=num_id,
                author_name=author,
            )
        )

    # 2. vBulletin (Viper / classic boards): match ONLY real post containers (^post_\d+$),
    # excluding post_message_*, post_thanks_*, post_controls_*, etc.
    if not items:
        vb_posts = parser.css("li.postbitlegacy, div.postbitlegacy, div[id^='post_'], li[id^='post_']")
        for node in vb_posts:
            post_id = str(node.attributes.get("id") or "").strip()
            if not re.fullmatch(r"post_\d+", post_id, re.IGNORECASE):
                continue
            if post_id in seen:
                continue
            seen.add(post_id)
            num_m = _FORUM_NUMERIC_POST_ID_RE.search(post_id)
            num_id = int(num_m.group(1)) if num_m else None
            author_el = node.css_first(".username, a.username, .postuser, .userinfo a")
            author = author_el.text(strip=True) if author_el is not None else ""
            date_el = node.css_first(".postdate .date, .posthead .date, span.date")
            pub = parse_published_at(date_el.text(strip=True) if date_el is not None else None, now=now)
            body_el = node.css_first(".postcontent, blockquote.postcontent, .content")
            snippet = re.sub(r"\s+", " ", body_el.text(strip=True))[:120] if body_el is not None else ""
            title = f"{author}: {snippet}" if author and snippet else (author or snippet)
            thumb = _extract_forum_first_post_image(body_el or node, page_url)
            items.append(
                WatchedContentItem(
                    item_id=post_id,
                    title=title[:180],
                    url=f"{page_url}#{post_id}",
                    published_at=pub,
                    thumbnail_url=thumb,
                    kind="forum_post",
                    section="replies",
                    date_precision="exact" if pub is not None else "unknown",
                    numeric_id=num_id,
                    author_name=author,
                )
            )

    # Reverse so newest post on the last page appears first (required by Change Detector)
    items.reverse()
    return items


def parse_forum_subforum_threads_html(
    html_text: str,
    board_url: str,
    *,
    now: datetime | None = None,
) -> list[WatchedContentItem]:
    """Parse non-sticky thread listings using thread_id & startDate (immune to old-thread bumps!)."""
    if not html_text:
        return []
    from selectolax.lexbor import LexborHTMLParser

    parser = LexborHTMLParser(html_text)
    items: list[WatchedContentItem] = []
    seen: set[str] = set()

    # 1. XenForo 2.x: div.structItem--thread
    for node in parser.css("div.structItem--thread"):
        classes = (node.attributes.get("class") or "").lower()
        if "sticky" in classes or "is-sticky" in classes:
            continue
        if node.css_first(".structItem-status--sticky") is not None:
            continue
        link_el = node.css_first(".structItem-title a[href*='/threads/'], a[data-tp-primary='on']")
        if link_el is None:
            continue
        href = (link_el.attributes.get("href") or "").strip()
        if not href:
            continue
        thread_url = normalize_forum_thread_url(urljoin(board_url, href))
        title = re.sub(r"\s+", " ", link_el.text(strip=True))[:180]
        id_match = re.search(r"\.(\d+)(?:/|$)", thread_url)
        num_id = int(id_match.group(1)) if id_match else None
        item_id = f"thread-{num_id}" if num_id is not None else thread_url
        if item_id in seen:
            continue
        seen.add(item_id)
        # STRICT: only creation date (structItem-startDate), NEVER last-reply bump date!
        time_el = node.css_first(".structItem-startDate time[datetime]")
        pub = parse_published_at(time_el.attributes.get("datetime") if time_el is not None else None, now=now)
        author_el = node.css_first(".structItem-minor .username, a.username")
        author = author_el.text(strip=True) if author_el is not None else ""
        thumb = _extract_forum_first_post_image(node, board_url)
        items.append(
            WatchedContentItem(
                item_id=item_id,
                title=title,
                url=thread_url,
                published_at=pub,
                thumbnail_url=thumb,
                kind="forum_thread",
                section="threads",
                date_precision="exact" if pub is not None else "unknown",
                numeric_id=num_id,
                author_name=author,
            )
        )

    # 2. vBulletin (Viper / classic boards): li.threadbit, tr[id^='thread_']
    if not items:
        for node in parser.css("li.threadbit, tr[id^='thread_'], div.threadbit"):
            classes = (node.attributes.get("class") or "").lower()
            if "sticky" in classes:
                continue
            if node.css_first(".sticky, span.prefix") is not None:
                prefix_text = (node.css_first(".sticky, span.prefix").text(strip=True) or "").lower()
                if "sticky" in prefix_text or "fixo" in prefix_text:
                    continue
            link_el = node.css_first("a.title, a[id^='thread_title_'], a[href*='/threads/'], a[href*='showthread.php']")
            if link_el is None:
                continue
            href = (link_el.attributes.get("href") or "").strip()
            if not href:
                continue
            thread_url = normalize_forum_thread_url(urljoin(board_url, href))
            title = re.sub(r"\s+", " ", link_el.text(strip=True))[:180]
            raw_id = str(node.attributes.get("id") or "").strip()
            id_match = re.search(r"(\d+)", raw_id) or re.search(r"/threads/(\d+)", thread_url) or re.search(r"[?&]t=(\d+)", thread_url)
            num_id = int(id_match.group(1)) if id_match else None
            item_id = f"thread-{num_id}" if num_id is not None else thread_url
            if item_id in seen:
                continue
            seen.add(item_id)
            # Do NOT use .threadlastpost (bump timestamp) — rely on monotonic thread_id (Layer 2) or author creation label
            author_el = node.css_first(".author a.username, a.username")
            author = author_el.text(strip=True) if author_el is not None else ""
            thumb = _extract_forum_first_post_image(node, board_url)
            items.append(
                WatchedContentItem(
                    item_id=item_id,
                    title=title,
                    url=thread_url,
                    published_at=None,
                    thumbnail_url=thumb,
                    kind="forum_thread",
                    section="threads",
                    date_precision="unknown",
                    numeric_id=num_id,
                    author_name=author,
                )
            )

    return items


async def fetch_forum_thread(
    url: str,
    *,
    etag: str = "",
    last_modified: str = "",
    last_known_page: int = 1,
    client: httpx.AsyncClient | None = None,
    now: datetime | None = None,
) -> CreatorFetchResult:
    """Watch a forum thread (Viper/vBulletin/XenForo) with single-hop last_known_page optimization."""
    clean_url = normalize_forum_thread_url(url)
    is_xf = bool(re.search(r"/threads/[^/?#]+\.\d+", clean_url, re.I))
    known_page = max(1, int(last_known_page or 1))
    start_url = _build_forum_page_url(clean_url, known_page, is_xf=is_xf)

    response = await _conditional_get(
        start_url,
        client=client,
        # Avoid 304 hiding a newly turned page (N -> N+1) when pagination is possible:
        # only send conditional headers on the latest check when we already saw page > 1 and
        # still allow discovering page turn via a fresh GET on page 1.
        etag="",
        last_modified="",
        extra_headers={"Accept": "text/html,application/xhtml+xml"},
        pace_low_seconds=2.0,
    )
    if response is None:
        return CreatorFetchResult(items=[], etag=etag, last_modified=last_modified, adapter="forum_thread", last_known_page=known_page, tier="tier_b", http_status=0)
    if response.status_code == 304:
        return CreatorFetchResult(
            items=[],
            etag=response.headers.get("ETag") or etag,
            last_modified=response.headers.get("Last-Modified") or last_modified,
            not_modified=True,
            adapter="forum_thread",
            last_known_page=known_page,
            tier="tier_b",
            http_status=304,
        )
    if response.status_code != 200:
        return CreatorFetchResult(items=[], etag=etag, last_modified=last_modified, adapter="forum_thread", last_known_page=known_page, tier="tier_b", http_status=response.status_code)

    page_html = response.text[:_MAX_BODY_BYTES]
    target_url = str(response.url) if getattr(response, "url", None) else start_url
    new_etag = response.headers.get("ETag") or response.headers.get("etag") or ""
    new_lm = response.headers.get("Last-Modified") or response.headers.get("last-modified") or ""

    discovered_page, last_page_url, _ = _extract_forum_last_page_num_and_url(page_html, clean_url)
    effective_page = max(known_page, discovered_page)
    if last_page_url and discovered_page > known_page and last_page_url != target_url:
        # NEVER send page N's ETag/Last-Modified to page N+1!
        last_resp = await _conditional_get(
            last_page_url,
            client=client,
            etag="",
            last_modified="",
            extra_headers={"Accept": "text/html,application/xhtml+xml"},
            pace_low_seconds=2.0,
        )
        if last_resp is None:
            return CreatorFetchResult(items=[], etag=etag, last_modified=last_modified, adapter="forum_thread", last_known_page=known_page, tier="tier_b", http_status=0)
        new_etag = last_resp.headers.get("ETag") or last_resp.headers.get("etag") or ""
        new_lm = last_resp.headers.get("Last-Modified") or last_resp.headers.get("last-modified") or ""
        if last_resp.status_code == 200:
            page_html = last_resp.text[:_MAX_BODY_BYTES]
            target_url = last_page_url
    elif discovered_page == known_page and ((etag and new_etag and new_etag == etag) or (last_modified and new_lm and new_lm == last_modified)):
        return CreatorFetchResult(
            items=[],
            etag=new_etag or etag,
            last_modified=new_lm or last_modified,
            not_modified=True,
            adapter="forum_thread",
            last_known_page=effective_page,
            tier="tier_b",
            http_status=304,
        )

    items = parse_forum_thread_posts_html(page_html, target_url, now=now)
    return CreatorFetchResult(
        items=items,
        etag=new_etag or etag,
        last_modified=new_lm or last_modified,
        not_modified=False,
        adapter="forum_thread",
        section_orders={"replies": "verified_latest"},
        last_known_page=effective_page,
        tier="tier_b",
        http_status=200,
    )


async def fetch_forum_subforum(
    url: str,
    *,
    etag: str = "",
    last_modified: str = "",
    client: httpx.AsyncClient | None = None,
    now: datetime | None = None,
) -> CreatorFetchResult:
    """Watch a forum subforum/community (XenForo /index.rss, vBulletin external.php?type=rss2, or HTML)."""
    clean_url = normalize_forum_thread_url(url)
    parsed = urlsplit(clean_url)
    rss_candidates: list[str] = []
    if "/forums/" in parsed.path.lower():
        rss_candidates.append(clean_url.rstrip("/") + "/index.rss")
    board_m = _FORUM_BOARD_ID_RE.search(parsed.path + (f"?{parsed.query}" if parsed.query else ""))
    if board_m and parsed.scheme and parsed.netloc:
        board_id = next((g for g in board_m.groups() if g), "")
        if board_id:
            rss_candidates.append(f"{parsed.scheme}://{parsed.netloc}/external.php?type=rss2&forumids={board_id}")

    for rss_url in rss_candidates:
        rss_resp = await _conditional_get(
            rss_url,
            client=client,
            etag=etag,
            last_modified=last_modified,
            extra_headers={"Accept": "application/rss+xml,application/xml,text/xml"},
            pace_low_seconds=2.0,
        )
        if rss_resp is not None:
            rss_etag = rss_resp.headers.get("ETag") or rss_resp.headers.get("etag") or etag
            rss_lm = rss_resp.headers.get("Last-Modified") or rss_resp.headers.get("last-modified") or last_modified
            if rss_resp.status_code == 304:
                return CreatorFetchResult(
                    items=[],
                    etag=rss_etag,
                    last_modified=rss_lm,
                    not_modified=True,
                    adapter="forum_subforum",
                    resolved_feed_url=rss_url,
                    tier="tier_a",
                    http_status=304,
                )
            if rss_resp.status_code == 200:
                rss_items = parse_forum_rss_xml(rss_resp.content, kind="forum_thread", now=now)
                if rss_items:
                    return CreatorFetchResult(
                        items=rss_items,
                        etag=rss_etag,
                        last_modified=rss_lm,
                        not_modified=False,
                        adapter="forum_subforum",
                        section_orders={"threads": "verified_latest"},
                        resolved_feed_url=rss_url,
                        tier="tier_a",
                        http_status=200,
                    )

    response = await _conditional_get(
        clean_url,
        client=client,
        etag=etag,
        last_modified=last_modified,
        extra_headers={"Accept": "text/html,application/xhtml+xml"},
        pace_low_seconds=2.0,
    )
    if response is None:
        return CreatorFetchResult(items=[], etag=etag, last_modified=last_modified, adapter="forum_subforum", tier="tier_b", http_status=0)

    new_etag = response.headers.get("ETag") or response.headers.get("etag") or etag
    new_lm = response.headers.get("Last-Modified") or response.headers.get("last-modified") or last_modified
    if response.status_code == 304:
        return CreatorFetchResult(
            items=[],
            etag=new_etag,
            last_modified=new_lm,
            not_modified=True,
            adapter="forum_subforum",
            tier="tier_b",
            http_status=304,
        )
    if response.status_code != 200:
        return CreatorFetchResult(items=[], etag=etag, last_modified=last_modified, adapter="forum_subforum", tier="tier_b", http_status=response.status_code)

    items = parse_forum_subforum_threads_html(response.text[:_MAX_BODY_BYTES], clean_url, now=now)
    return CreatorFetchResult(
        items=items,
        etag=new_etag,
        last_modified=new_lm,
        not_modified=False,
        adapter="forum_subforum",
        section_orders={"threads": "unverified_top"},
        tier="tier_b",
        http_status=200,
    )


async def fetch_forum_member(
    url: str,
    *,
    etag: str = "",
    last_modified: str = "",
    client: httpx.AsyncClient | None = None,
    now: datetime | None = None,
) -> CreatorFetchResult:
    """Watch a public forum member/uploader (vBulletin & XenForo /members/) for newly started threads."""
    parts = urlsplit((url or "").strip())
    path_and_q = parts.path + (f"?{parts.query}" if parts.query else "")
    uid = _extract_forum_member_uid(path_and_q)
    if not uid or not parts.scheme or not parts.netloc:
        return CreatorFetchResult(items=[], etag=etag, last_modified=last_modified, adapter="forum_member", tier="tier_b")
    # XenForo uses /members/username.12345/; vBulletin (e.g. ViperGirls) uses /members/12345-username (even if username contains .digits) or member.php?u=12345
    is_xf_member = bool(re.search(r"/members/(?!\d+-)[^/?#]+\.\d+(?:/|$)", parts.path, re.I))
    if is_xf_member:
        search_url = f"{parts.scheme}://{parts.netloc}/search/member?user_id={uid}&content=thread"
    else:
        search_url = f"{parts.scheme}://{parts.netloc}/search.php?do=finduser&userid={uid}&contenttype=vBForum_Thread"
    resp = await _conditional_get(
        search_url,
        client=client,
        etag=etag,
        last_modified=last_modified,
        extra_headers={"Accept": "text/html,application/xhtml+xml"},
        pace_low_seconds=2.0,
    )
    if resp is None:
        return CreatorFetchResult(items=[], etag=etag, last_modified=last_modified, adapter="forum_member", tier="tier_b", http_status=0)
    if resp.status_code == 304:
        return CreatorFetchResult(items=[], etag=etag, last_modified=last_modified, not_modified=True, adapter="forum_member", tier="tier_b", http_status=304)
    if resp.status_code != 200:
        return CreatorFetchResult(items=[], etag=etag, last_modified=last_modified, adapter="forum_member", tier="tier_b", http_status=resp.status_code)
    body = resp.text[:_MAX_BODY_BYTES]
    low = body.lower()
    if any(tok in low for tok in ("must login", "not logged in", "you are not logged in", "log in to view")):
        return CreatorFetchResult(items=[], etag=etag, last_modified=last_modified, adapter="forum_member", tier="tier_b", http_status=200, auth_required=True)
    items = parse_forum_subforum_threads_html(body, f"{parts.scheme}://{parts.netloc}/", now=now)
    return CreatorFetchResult(
        items=items,
        etag=resp.headers.get("ETag") or etag,
        last_modified=resp.headers.get("Last-Modified") or last_modified,
        adapter="forum_member",
        section_orders={"threads": "verified_latest"},
        tier="tier_b",
        http_status=200,
    )


async def fetch_creator_recent_items(
    url: str,
    *,
    source: str = "",
    etag: str = "",
    last_modified: str = "",
    known_channel_id: str = "",
    known_feed_url: str = "",
    last_known_page: int = 1,
    x_authenticated: bool = True,
    client: httpx.AsyncClient | None = None,
    now: datetime | None = None,
) -> CreatorFetchResult:
    """Route creator, album catalog, Imgur, X, or forum target URL to its dedicated watch adapter."""
    adapter = detect_creator_adapter(url, source)
    if adapter == "generic_portal":
        try:
            from .connector_registry import find_connector_for_url, native_adapter_for_url

            has_conn = find_connector_for_url(url) is not None or native_adapter_for_url(url) is not None
        except Exception:
            has_conn = True
        if not has_conn:
            try:
                from .connector_autodiscover import autodiscover_connector_for_url
                from .content_safety_service import get_content_safety_service

                get_content_safety_service().assert_url_allowed(url)
                transport = getattr(client, "_transport", None) if client is not None else None
                await autodiscover_connector_for_url(url, transport=transport)
                adapter = detect_creator_adapter(url, source)
            except Exception as exc:
                logger.debug("On-demand connector autodiscovery skipped for %s: %s", url, exc)
    if adapter == "youtube_atom":
        return await fetch_youtube_atom(
            url,
            etag=etag,
            last_modified=last_modified,
            known_channel_id=known_channel_id,
            client=client,
        )
    if adapter == "x_public":
        return await fetch_x_profile(
            url,
            etag=etag,
            last_modified=last_modified,
            x_authenticated=x_authenticated,
            client=client,
            now=now,
        )
    if adapter == "pinterest_rss":
        return await fetch_pinterest_profile(url, etag=etag, last_modified=last_modified, client=client, now=now)
    if adapter == "imgur_public":
        return await fetch_imgur_recent(url, etag=etag, last_modified=last_modified, client=client, now=now)
    if adapter == "forum_thread":
        return await fetch_forum_thread(
            url,
            etag=etag,
            last_modified=last_modified,
            last_known_page=last_known_page,
            client=client,
            now=now,
        )
    if adapter == "forum_subforum":
        return await fetch_forum_subforum(url, etag=etag, last_modified=last_modified, client=client, now=now)
    if adapter == "forum_member":
        return await fetch_forum_member(url, etag=etag, last_modified=last_modified, client=client, now=now)
    if adapter == "catalog_entity":
        return await fetch_catalog_entity_head(
            url,
            etag=etag,
            last_modified=last_modified,
            known_feed_url=known_feed_url,
            client=client,
            now=now,
        )
    return await fetch_generic_portal_head(
        url,
        etag=etag,
        last_modified=last_modified,
        known_feed_url=known_feed_url,
        client=client,
        now=now,
    )
