"""Thread-safe SQLite-backed positive & negative cache for real publication dates."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import logging
import threading
from typing import Any, Sequence
from urllib.parse import urlsplit, urlunsplit

from .notifications_store import NotificationsStore

logger = logging.getLogger("imagex_notifications")

# Positive TTLs (immutable publication dates stay valid for 180d; relative labels expire in 24h)
_POSITIVE_TTLS: dict[str, timedelta] = {
    "exact": timedelta(days=180),
    "day": timedelta(days=180),
    "approx_relative": timedelta(hours=24),
    "unknown": timedelta(hours=6),
}

# Negative TTLs (avoid hammering failing, challenged, geo-blocked, or deleted URLs)
_NEGATIVE_TTLS: dict[str, timedelta] = {
    "transient_err": timedelta(minutes=15),
    "challenge_err": timedelta(minutes=30),
    "geo_blocked": timedelta(hours=6),
    "not_found": timedelta(days=7),
    "blocked": timedelta(days=30),
}

_VALID_PRECISIONS = frozenset({"exact", "day", "approx_relative", "unknown"})
_VALID_STATUSES = frozenset({"ok", "transient_err", "challenge_err", "geo_blocked", "not_found", "blocked"})
_PRECISION_RANK = {"unknown": 0, "approx_relative": 1, "day": 2, "exact": 3}


def canonicalize_media_url(url: str) -> str:
    """Normalize HTTP(S) media URL for cache keying without dropping meaningful watch query params."""
    raw = (url or "").strip()
    if not raw:
        return ""
    try:
        parts = urlsplit(raw)
        if parts.scheme not in ("http", "https") or not parts.netloc:
            return raw
        path = parts.path.rstrip("/") or "/"
        # Keep query parameters that identify the video/post (e.g. viewkey=, v=, t=)
        query = parts.query
        return urlunsplit((parts.scheme.lower(), parts.netloc.lower(), path, query, ""))
    except Exception:
        return raw


def _utc_now(now: datetime | None = None) -> datetime:
    ref = now or datetime.now(timezone.utc)
    if ref.tzinfo is None:
        return ref.replace(tzinfo=timezone.utc)
    return ref.astimezone(timezone.utc)


def compute_ttl(status: str, precision: str) -> timedelta:
    clean_status = status if status in _VALID_STATUSES else "transient_err"
    if clean_status != "ok":
        return _NEGATIVE_TTLS.get(clean_status, timedelta(minutes=15))
    clean_prec = precision if precision in _VALID_PRECISIONS else "unknown"
    return _POSITIVE_TTLS.get(clean_prec, timedelta(hours=6))


class MediaDatesCache:
    """Persistent cache for verified media publication dates (and negative lookup states)."""

    def __init__(self, store: NotificationsStore) -> None:
        self._store = store

    def get_cached_dates(
        self,
        urls: Sequence[str],
        *,
        now: datetime | None = None,
    ) -> dict[str, dict[str, Any]]:
        """Return fresh cached entries keyed by the caller's original URL."""
        if not urls:
            return {}
        orig_to_canon = {u: canonicalize_media_url(u) for u in urls if isinstance(u, str) and u.strip()}
        if not orig_to_canon:
            return {}
        ref_iso = _utc_now(now).isoformat()
        rows = self._store.get_media_dates(list(set(orig_to_canon.values())), now_iso=ref_iso)
        hits: dict[str, dict[str, Any]] = {}
        for orig_url, canon_url in orig_to_canon.items():
            row = rows.get(canon_url)
            if row is not None:
                hits[orig_url] = row
        miss_count = len(orig_to_canon) - len(hits)
        if orig_to_canon:
            logger.debug("[DATE-CACHE] hit=%d miss=%d", len(hits), miss_count)
        return hits

    def upsert_media_date(
        self,
        *,
        url: str,
        provider: str,
        published_at: str | None = None,
        date_precision: str = "unknown",
        date_source: str = "none",
        status: str = "ok",
        now: datetime | None = None,
    ) -> dict[str, Any] | None:
        """Persist a positive or negative date entry without downgrading exact dates to approximate ones."""
        canon = canonicalize_media_url(url)
        if not canon:
            return None

        clean_status = status if status in _VALID_STATUSES else "transient_err"
        clean_prec = date_precision if date_precision in _VALID_PRECISIONS else "unknown"
        if clean_status != "ok":
            published_at = None
            clean_prec = "unknown"

        ref = _utc_now(now)
        # Never overwrite an unexpired higher-precision 'ok' entry with a lower-precision or transient miss
        existing_map = self._store.get_media_dates([canon], now_iso=ref.isoformat())
        existing = existing_map.get(canon)
        if existing is not None and existing.get("status") == "ok":
            existing_rank = _PRECISION_RANK.get(str(existing.get("date_precision") or "unknown"), 0)
            new_rank = _PRECISION_RANK.get(clean_prec, 0)
            if clean_status != "ok" or (new_rank < existing_rank):
                return existing

        ttl = compute_ttl(clean_status, clean_prec)
        fetched_at = ref.isoformat()
        expires_at = (ref + ttl).isoformat()

        self._store.upsert_media_date(
            canonical_url=canon,
            provider=provider or "unknown",
            published_at=published_at,
            date_precision=clean_prec,
            date_source=date_source or "none",
            status=clean_status,
            fetched_at=fetched_at,
            expires_at=expires_at,
        )
        logger.info(
            "[DATE-CACHE] upsert=1 provider=%s status=%s precision=%s source=%s",
            provider or "unknown",
            clean_status,
            clean_prec,
            date_source or "none",
        )
        return {
            "canonical_url": canon,
            "provider": provider or "unknown",
            "published_at": published_at,
            "date_precision": clean_prec,
            "date_source": date_source or "none",
            "status": clean_status,
            "fetched_at": fetched_at,
            "expires_at": expires_at,
        }

    def prune_expired(self, *, now: datetime | None = None) -> int:
        return self._store.prune_expired_media_dates(now_iso=_utc_now(now).isoformat())


_cache_lock = threading.Lock()
_cache_singleton: tuple[str, MediaDatesCache] | None = None


def get_media_dates_cache(store: NotificationsStore | None = None) -> MediaDatesCache:
    """Return a MediaDatesCache bound to the given or default NotificationsStore."""
    global _cache_singleton
    if store is not None:
        return MediaDatesCache(store)
    from .notifications_service import get_notifications_service

    svc_store = get_notifications_service().store
    db_key = str(svc_store.db_path)
    with _cache_lock:
        if _cache_singleton is None or _cache_singleton[0] != db_key:
            _cache_singleton = (db_key, MediaDatesCache(svc_store))
        return _cache_singleton[1]


__all__ = [
    "MediaDatesCache",
    "canonicalize_media_url",
    "compute_ttl",
    "get_media_dates_cache",
]
