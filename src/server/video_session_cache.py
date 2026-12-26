"""Bounded, Safe-Mode-aware RAM-only LRU cache for video segments, HLS playlists, and Range chunks.

Keeps already-loaded video segments and byte ranges in process memory for the duration of
the active session so seeking backward or navigating back from a related video does not
re-download already-fetched media. Writes nothing to disk and automatically clears all
entries when Safe Mode toggles or the content-safety revision changes.
"""
from __future__ import annotations

import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from datetime import timezone
from email.utils import parsedate_to_datetime
from typing import Dict, Optional, Tuple

from .content_safety_service import get_content_safety_service

DEFAULT_MAX_BYTES: int = 256 * 1024 * 1024  # 256 MB
DEFAULT_MAX_ENTRY_BYTES: int = 6 * 1024 * 1024  # 6 MB


@dataclass(frozen=True)
class VideoCacheEntry:
    status_code: int
    content_type: str
    content_range: Optional[str]
    accept_ranges: Optional[str]
    body_bytes: bytes
    final_url: Optional[str] = None
    etag: Optional[str] = None
    last_modified: Optional[str] = None
    created_at: float = field(default_factory=time.monotonic)


def normalize_range_key(range_header: Optional[str]) -> str:
    """Normalize an HTTP Range header into a canonical cache key, or 'full' when absent."""
    if not range_header or not isinstance(range_header, str):
        return "full"
    cleaned = " ".join(range_header.strip().lower().split())
    return cleaned if cleaned else "full"


def entry_matches_if_range(entry: VideoCacheEntry, if_range_header: Optional[str]) -> bool:
    """Validate an HTTP If-Range precondition against a cached entry per RFC 9110.

    Strong comparison is enforced for ETags (weak W/ tags always fail). Naive HTTP-date
    values are normalized to UTC before comparing against the entry's Last-Modified header.
    """
    if not if_range_header or not isinstance(if_range_header, str):
        return True
    token = if_range_header.strip()
    if not token:
        return True
    if token.startswith('"') or token.startswith("W/"):
        if token.startswith("W/"):
            return False
        cached_etag = (entry.etag or "").strip()
        if not cached_etag or cached_etag.startswith("W/"):
            return False
        return token == cached_etag
    cached_lm = (entry.last_modified or "").strip()
    if not cached_lm:
        return False
    try:
        req_dt = parsedate_to_datetime(token)
        if req_dt.tzinfo is None:
            req_dt = req_dt.replace(tzinfo=timezone.utc)
        entry_dt = parsedate_to_datetime(cached_lm)
        if entry_dt.tzinfo is None:
            entry_dt = entry_dt.replace(tzinfo=timezone.utc)
        return int(entry_dt.timestamp()) <= int(req_dt.timestamp())
    except (TypeError, ValueError, OverflowError):
        return False


class VideoSessionCache:
    """Thread-safe, RAM-only bounded LRU cache keyed by safety state, URL, and Range."""

    def __init__(
        self,
        *,
        max_bytes: int = DEFAULT_MAX_BYTES,
        max_entry_bytes: int = DEFAULT_MAX_ENTRY_BYTES,
    ) -> None:
        self.max_bytes: int = max(1, int(max_bytes))
        self.max_entry_bytes: int = max(1, int(max_entry_bytes))
        self._lock = threading.RLock()
        self._entries: "OrderedDict[Tuple[int, int, str, str], VideoCacheEntry]" = OrderedDict()
        self._current_bytes: int = 0
        self._last_safety_state: Optional[Tuple[int, int]] = None
        self._hits: int = 0
        self._misses: int = 0

    def _clear_locked(self) -> None:
        self._entries.clear()
        self._current_bytes = 0

    def _sync_safety_state_locked(self, safety_state: Tuple[int, int]) -> None:
        if self._last_safety_state is not None and safety_state != self._last_safety_state:
            self._clear_locked()
        self._last_safety_state = safety_state

    def get(
        self,
        media_url: str,
        range_header: Optional[str] = None,
        *,
        max_age_seconds: Optional[float] = None,
    ) -> Optional[VideoCacheEntry]:
        """Return a cached VideoCacheEntry if present, unexpired, and allowed by Safe Mode."""
        if not media_url or not isinstance(media_url, str):
            return None
        safety = get_content_safety_service()
        safety.assert_url_allowed(media_url, allow_safe_asset_rescue=True)
        safety_state = (int(bool(safety.is_enabled())), int(safety.get_revision()))
        range_key = normalize_range_key(range_header)
        key = (safety_state[0], safety_state[1], media_url, range_key)

        with self._lock:
            self._sync_safety_state_locked(safety_state)
            entry = self._entries.get(key)
            if entry is None:
                self._misses += 1
                return None
            if max_age_seconds is not None and (time.monotonic() - entry.created_at) > max_age_seconds:
                evicted = self._entries.pop(key, None)
                if evicted is not None:
                    self._current_bytes = max(0, self._current_bytes - len(evicted.body_bytes))
                self._misses += 1
                return None
            if entry.final_url and entry.final_url != media_url:
                safety.assert_url_allowed(entry.final_url, allow_safe_asset_rescue=True)
            self._entries.move_to_end(key)
            self._hits += 1
            return entry

    def put(
        self,
        media_url: str,
        range_header: Optional[str],
        *,
        status_code: int,
        content_type: str,
        content_range: Optional[str],
        accept_ranges: Optional[str],
        body_bytes: bytes,
        final_url: Optional[str] = None,
        etag: Optional[str] = None,
        last_modified: Optional[str] = None,
    ) -> bool:
        """Store a completed video chunk/manifest in RAM if within size bounds and allowed."""
        if not media_url or not isinstance(media_url, str):
            return False
        if status_code not in (200, 206):
            return False
        if not isinstance(body_bytes, (bytes, bytearray)):
            return False
        payload = bytes(body_bytes)
        entry_size = len(payload)
        if entry_size <= 0 or entry_size > self.max_entry_bytes or entry_size > self.max_bytes:
            return False

        safety = get_content_safety_service()
        safety.assert_url_allowed(media_url, allow_safe_asset_rescue=True)
        if final_url and final_url != media_url:
            safety.assert_url_allowed(final_url, allow_safe_asset_rescue=True)
        safety_state = (int(bool(safety.is_enabled())), int(safety.get_revision()))
        range_key = normalize_range_key(range_header)
        key = (safety_state[0], safety_state[1], media_url, range_key)
        entry = VideoCacheEntry(
            status_code=int(status_code),
            content_type=str(content_type or "video/mp4"),
            content_range=str(content_range) if content_range else None,
            accept_ranges=str(accept_ranges) if accept_ranges else None,
            body_bytes=payload,
            final_url=str(final_url) if final_url else None,
            etag=str(etag) if etag else None,
            last_modified=str(last_modified) if last_modified else None,
            created_at=time.monotonic(),
        )

        with self._lock:
            self._sync_safety_state_locked(safety_state)
            existing = self._entries.pop(key, None)
            if existing is not None:
                self._current_bytes -= len(existing.body_bytes)

            while self._entries and (self._current_bytes + entry_size) > self.max_bytes:
                _, evicted = self._entries.popitem(last=False)
                self._current_bytes -= len(evicted.body_bytes)

            if entry_size > self.max_bytes:
                return False

            self._entries[key] = entry
            self._current_bytes += entry_size
            return True

    def clear(self) -> None:
        """Immediately wipe all cached video bytes from RAM."""
        with self._lock:
            self._clear_locked()
            self._last_safety_state = None

    def stats(self) -> Dict[str, int]:
        with self._lock:
            return {
                "entries": len(self._entries),
                "bytes": self._current_bytes,
                "max_bytes": self.max_bytes,
                "max_entry_bytes": self.max_entry_bytes,
                "hits": self._hits,
                "misses": self._misses,
            }


_DEFAULT_CACHE = VideoSessionCache()


def get_video_session_cache() -> VideoSessionCache:
    return _DEFAULT_CACHE


def get_cached_video_chunk(
    media_url: str,
    range_header: Optional[str] = None,
    *,
    max_age_seconds: Optional[float] = None,
) -> Optional[VideoCacheEntry]:
    return _DEFAULT_CACHE.get(media_url, range_header, max_age_seconds=max_age_seconds)


def put_cached_video_chunk(
    media_url: str,
    range_header: Optional[str],
    *,
    status_code: int,
    content_type: str,
    content_range: Optional[str],
    accept_ranges: Optional[str],
    body_bytes: bytes,
    final_url: Optional[str] = None,
    etag: Optional[str] = None,
    last_modified: Optional[str] = None,
) -> bool:
    return _DEFAULT_CACHE.put(
        media_url,
        range_header,
        status_code=status_code,
        content_type=content_type,
        content_range=content_range,
        accept_ranges=accept_ranges,
        body_bytes=body_bytes,
        final_url=final_url,
        etag=etag,
        last_modified=last_modified,
    )


def clear_video_session_cache() -> None:
    _DEFAULT_CACHE.clear()


def get_video_session_cache_stats() -> Dict[str, int]:
    return _DEFAULT_CACHE.stats()
