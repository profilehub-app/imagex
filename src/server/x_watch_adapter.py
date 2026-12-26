"""Dual-engine X (Twitter) watcher: authenticated local SocialTimeline reuse + public HTTP fallback.

Zero paid APIs (R$ 0,00):
  1. Passive live feed tap: captures posts already read by SocialTimeline in the user's open browser.
  2. Active background tab check: when the user's local SocialTimeline browser context is already
     open and signed in, reads the target profile in a quiet background tab (never bringing it to
     front), detects pinned tweets, extracts exact UTC `<time datetime>`, 64-bit Snowflake ID, and
     high-resolution photo/video thumbnails.
  3. Graceful public HTTP fallback (`syndication.twitter.com` / `api.fxtwitter.com`): used when no
     local authenticated session is active, honestly tagged as `tier_c` (Experimental).
"""

from __future__ import annotations

import asyncio
from collections import OrderedDict
from datetime import datetime, timezone
import logging
import os
from pathlib import Path
import re
import threading
import time
from typing import Any

logger = logging.getLogger("imagex_notifications")

_PINNED_RE = re.compile(r"\b(?:pinned|fixado|fijado|épinglé|angeheftet)\b", re.IGNORECASE)
_PASSIVE_TTL_SECONDS = 900.0
_PASSIVE_MAX_HANDLES = 200
_PASSIVE_MAX_POSTS_PER_HANDLE = 40

_passive_lock = threading.Lock()
_passive_cache: "OrderedDict[str, tuple[float, list[dict[str, Any]]]]" = OrderedDict()
_x_bg_lock = asyncio.Lock() if False else None  # Initialized lazily per running loop


def get_social_browser_dir() -> Path:
    base = Path(os.environ.get("LOCALAPPDATA") or (Path.home() / ".local" / "share"))
    return base / "IMAGEX" / "social-browser"


def has_local_x_session_profile() -> bool:
    """Return True if a persisted local Chromium social-browser profile directory exists."""
    profile_dir = get_social_browser_dir()
    if not profile_dir.is_dir():
        return False
    # Check for Cookies/Network/Cookies database as evidence of a prior browser session
    candidates = (
        profile_dir / "Default" / "Network" / "Cookies",
        profile_dir / "Default" / "Cookies",
    )
    return any(p.is_file() and p.stat().st_size > 0 for p in candidates)


def get_x_session_status() -> dict[str, Any]:
    """Return non-sensitive live X session status for UI honesty badges."""
    connected = False
    try:
        from .server import _social_timeline_service  # type: ignore[attr-defined]

        connected = bool(getattr(_social_timeline_service, "context", None) is not None)
    except Exception:
        connected = False
    has_profile = has_local_x_session_profile()
    return {
        "connected": connected,
        "hasSavedProfile": has_profile,
        "tier": "tier_b" if (connected or has_profile) else "tier_c",
    }


def record_passive_x_posts(handle: str | None, posts: list[dict[str, Any]]) -> None:
    """Record posts already harvested by SocialTimeline (safe-mode filtered by caller)."""
    if not posts:
        return
    now_mono = time.monotonic()
    with _passive_lock:
        # Group by author handle when handle is empty (e.g. Following feed)
        buckets: dict[str, list[dict[str, Any]]] = {}
        fallback_h = (handle or "").strip().lstrip("@").lower()
        for post in posts:
            if not isinstance(post, dict):
                continue
            p_handle = str(post.get("handle") or fallback_h).strip().lstrip("@").lower()
            if not p_handle:
                continue
            buckets.setdefault(p_handle, []).append(dict(post))

        for h, incoming in buckets.items():
            prev_ts, prev_list = _passive_cache.get(h, (0.0, []))
            existing = prev_list if (now_mono - prev_ts) < _PASSIVE_TTL_SECONDS else []
            merged_by_id: dict[str, dict[str, Any]] = {}
            for p in incoming + existing:
                pid = str(p.get("id") or "").strip()
                if pid and pid not in merged_by_id:
                    merged_by_id[pid] = p
            merged = list(merged_by_id.values())
            merged.sort(key=lambda p: int(p["id"]) if str(p.get("id", "")).isdigit() else 0, reverse=True)
            _passive_cache[h] = (now_mono, merged[:_PASSIVE_MAX_POSTS_PER_HANDLE])
            _passive_cache.move_to_end(h)
        while len(_passive_cache) > _PASSIVE_MAX_HANDLES:
            _passive_cache.popitem(last=False)


def consume_passive_x_posts(handle: str) -> list[dict[str, Any]]:
    key = (handle or "").strip().lstrip("@").lower()
    if not key:
        return []
    now_mono = time.monotonic()
    with _passive_lock:
        entry = _passive_cache.get(key)
        if not entry:
            return []
        ts, posts = entry
        if (now_mono - ts) > _PASSIVE_TTL_SECONDS:
            _passive_cache.pop(key, None)
            return []
        return list(posts)


def clear_passive_x_cache() -> None:
    with _passive_lock:
        _passive_cache.clear()


def _parse_x_posts_to_items(raw_posts: list[dict[str, Any]], handle: str, *, now: datetime | None = None) -> list[Any]:
    from .creator_watch_adapters import WatchedContentItem, parse_published_at

    items: list[WatchedContentItem] = []
    seen: set[str] = set()
    clean_handle = (handle or "").strip().lstrip("@")
    for post in raw_posts:
        if not isinstance(post, dict):
            continue
        tid = str(post.get("id") or post.get("id_str") or "").strip()
        if not tid or tid in seen:
            continue
        # Only keep posts authored by target handle (skip unrelated entries)
        post_handle = str(post.get("handle") or clean_handle).strip().lstrip("@")
        if clean_handle and post_handle.lower() != clean_handle.lower():
            continue
        seen.add(tid)

        num_id = int(tid) if tid.isdigit() else None
        text = re.sub(r"\s+", " ", str(post.get("text") or post.get("full_text") or "")).strip()[:200]
        raw_date = post.get("date") or post.get("created_at")
        pub = parse_published_at(raw_date, now=now)
        photos = post.get("photos") if isinstance(post.get("photos"), list) else []
        poster = str(post.get("poster") or "").strip()
        has_video = bool(post.get("hasVideo") or post.get("video"))
        thumb = poster or (str(photos[0]).strip() if photos else "")
        kind = "video" if has_video else ("photo" if photos else "post")
        rel = post.get("relation") if isinstance(post.get("relation"), dict) else {}
        social_ctx = str(post.get("socialContext") or rel.get("socialContext") or "")
        is_pinned = bool(post.get("isPinned") or _PINNED_RE.search(social_ctx))

        items.append(
            WatchedContentItem(
                item_id=tid,
                title=text,
                url=str(post.get("url") or f"https://x.com/{post_handle or clean_handle}/status/{tid}"),
                published_at=pub,
                thumbnail_url=thumb,
                kind=kind,
                section="posts",
                date_precision="exact" if pub is not None else "unknown",
                numeric_id=num_id,
                is_pinned=is_pinned,
                author_name=str(post.get("name") or post_handle or clean_handle),
                media_count=len(photos) if len(photos) > 1 else None,
            )
        )
    return items


async def fetch_x_authenticated_profile(
    handle: str,
    *,
    social_service: Any = None,
    now: datetime | None = None,
) -> tuple[list[Any], str, bool]:
    """Read an X profile using the user's open local SocialTimeline session in a quiet background tab.

    Returns (items, avatar_url, auth_required). Never opens a visible browser window or steals focus.
    """
    clean_handle = (handle or "").strip().lstrip("@")
    if not clean_handle:
        return [], "", False

    # 1. Check passive cache harvested from the user's live SocialTimeline browsing first
    passive = consume_passive_x_posts(clean_handle)
    if passive:
        parsed = _parse_x_posts_to_items(passive, clean_handle, now=now)
        if parsed:
            avatar = str(passive[0].get("avatar") or "").strip()
            return parsed, avatar, False

    # 2. Reuse active SocialTimeline browser context (strictly background tab, zero focus steal)
    svc = social_service
    if svc is None:
        try:
            from .server import _social_timeline_service  # type: ignore[attr-defined]

            svc = _social_timeline_service
        except Exception:
            svc = None

    if svc is None or getattr(svc, "context", None) is None:
        return [], "", False

    from .social_timeline import READ_TIMELINE, X_READY

    # Annotate pinned detection cleanly in a wrapper around READ_TIMELINE
    read_script = f"""() => {{
      const base = ({READ_TIMELINE})();
      try {{
        const main = document.querySelector('[data-testid="primaryColumn"]') || document.querySelector('main');
        const articles = main ? [...main.querySelectorAll('article[data-testid="tweet"]')] : [];
        const pinnedIds = new Set();
        for (const art of articles) {{
          const ctx = art.querySelector('[data-testid="socialContext"]')?.innerText || '';
          if (/pinned|fixado|fijado|épinglé|angeheftet/i.test(ctx)) {{
            const link = art.querySelector('time[datetime]')?.closest('a[href]') || art.querySelector('a[href*="/status/"]');
            const m = (link?.href || '').match(/\\/status\\/(\\d+)/);
            if (m) pinnedIds.add(m[1]);
          }}
        }}
        if (Array.isArray(base.posts)) {{
          base.posts = base.posts.map(p => ({{ ...p, isPinned: pinnedIds.has(String(p.id)) }}));
        }}
      }} catch {{}}
      return base;
    }}"""

    page = None
    try:
        async with asyncio.timeout(22.0):
            async with svc.lock:
                ctx = getattr(svc, "context", None)
                if ctx is None:
                    return [], "", False
                page = await ctx.new_page()
                await page.goto(
                    f"https://x.com/{clean_handle}",
                    wait_until="domcontentloaded",
                    timeout=14000,
                )
                await page.locator(X_READY).first.wait_for(state="visible", timeout=9000)
                if not await page.locator('[data-testid="AppTabBar_Profile_Link"]').count():
                    return [], "", True
                try:
                    await page.locator('main article[data-testid="tweet"]').first.wait_for(timeout=6500)
                except Exception:
                    pass
                snapshot = await page.evaluate(read_script)
                if not isinstance(snapshot, dict):
                    return [], "", False
                raw_posts = snapshot.get("posts") if isinstance(snapshot.get("posts"), list) else []
                prof = snapshot.get("profile") if isinstance(snapshot.get("profile"), dict) else {}
                avatar_url = str(prof.get("avatar") or "").strip()
                items = _parse_x_posts_to_items(raw_posts, clean_handle, now=now)
                if raw_posts:
                    record_passive_x_posts(clean_handle, raw_posts)
                return items, avatar_url, False
    except Exception as exc:
        logger.debug("Authenticated X background check skipped for @%s: %s", clean_handle, exc)
        return [], "", False
    finally:
        if page is not None:
            try:
                await page.close()
            except Exception:
                pass


__all__ = [
    "clear_passive_x_cache",
    "consume_passive_x_posts",
    "fetch_x_authenticated_profile",
    "get_social_browser_dir",
    "get_x_session_status",
    "has_local_x_session_profile",
    "record_passive_x_posts",
]
