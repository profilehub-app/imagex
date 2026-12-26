"""Bounded, Safe-Mode-aware short-TTL cache for recently fetched watch-page HTML.

Allows the fast-path stream quality extractor and watch-page metadata readers to
share freshly fetched HTML within a 20-second window without redundant network
round-trips, while strictly enforcing Content Safety checks on every lookup.
"""
from __future__ import annotations

import threading
import time
from collections import OrderedDict
from typing import Optional, Tuple

from .content_safety_service import get_content_safety_service

WATCH_HTML_TTL_SECONDS: float = 20.0
WATCH_HTML_MAX_ENTRIES: int = 32
WATCH_HTML_MAX_BYTES: int = 4 * 1024 * 1024

# Key: (safe_mode_enabled: int, safety_revision: int, url: str)
# Value: (expires_monotonic: float, final_url: str, html_text: str)
_cache_lock = threading.Lock()
_cache: "OrderedDict[Tuple[int, int, str], Tuple[float, str, str]]" = OrderedDict()


def _prune_expired(now: float) -> None:
    """Prune expired entries. Caller must hold _cache_lock."""
    expired = [k for k, (exp, _, _) in _cache.items() if exp <= now]
    for k in expired:
        _cache.pop(k, None)


def get_cached_watch_html(url: str) -> Optional[Tuple[str, str]]:
    """Return (final_url, html_text) if present, fresh, and allowed by Safe Mode."""
    if not url or not isinstance(url, str):
        return None
    safety = get_content_safety_service()
    safety.assert_url_allowed(url, allow_safe_asset_rescue=True)
    key = (int(safety.is_enabled()), safety.get_revision(), url)
    now = time.monotonic()
    with _cache_lock:
        entry = _cache.get(key)
        if entry is None:
            return None
        expires_at, final_url, html_text = entry
        if expires_at <= now:
            _cache.pop(key, None)
            return None
        _cache.move_to_end(key)
    if final_url and final_url != url:
        safety.assert_url_allowed(final_url, allow_safe_asset_rescue=True)
    return final_url, html_text


def put_cached_watch_html(
    url: str,
    final_url: str,
    html_text: str,
    *,
    ttl_seconds: float = WATCH_HTML_TTL_SECONDS,
) -> None:
    """Store watch-page HTML under a bounded TTL, keyed by active safety state."""
    if not url or not html_text or not isinstance(html_text, str):
        return
    if len(html_text.encode("utf-8", errors="ignore")) > WATCH_HTML_MAX_BYTES:
        return
    safety = get_content_safety_service()
    safety.assert_url_allowed(url, allow_safe_asset_rescue=True)
    if final_url and final_url != url:
        safety.assert_url_allowed(final_url, allow_safe_asset_rescue=True)
    now = time.monotonic()
    key = (int(safety.is_enabled()), safety.get_revision(), url)
    expires_at = now + max(1.0, float(ttl_seconds))
    with _cache_lock:
        _prune_expired(now)
        _cache[key] = (expires_at, final_url or url, html_text)
        _cache.move_to_end(key)
        while len(_cache) > WATCH_HTML_MAX_ENTRIES:
            _cache.popitem(last=False)


def invalidate_cached_watch_html(url: str) -> None:
    """Remove a specific URL entry from the watch HTML cache without clearing unrelated entries."""
    if not url or not isinstance(url, str):
        return
    with _cache_lock:
        keys_to_drop = [k for k in _cache if k[2] == url]
        for k in keys_to_drop:
            _cache.pop(k, None)


def clear_watch_html_cache() -> None:
    """Clear all cached watch HTML entries (for tests and policy resets)."""
    with _cache_lock:
        _cache.clear()
