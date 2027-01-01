"""Background pollers for Developer Announcements, App Updates, and HTTP-only Creator Watch."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
import json
import logging
import os
import random
import re
import threading
import time
from typing import Any, Awaitable, Callable
from urllib.parse import urlsplit

import httpx

from src.core.runtime_paths import get_app_base_dir
from src.updater.updater import check_for_updates, get_repo_name, parse_version
from .connector_registry import find_connector_for_url, native_adapter_for_url
from .content_safety_service import get_content_safety_service
from .creator_watch_adapters import (
    CreatorFetchResult,
    WatchedContentItem,
    adapter_honesty_tier,
    detect_creator_adapter,
    fetch_creator_recent_items,
    is_adapter_supported_url,
    parse_published_at,
    probe_thumbnail_last_modified,
    verify_unknown_candidate_dates,
)
from .host_quota_governor import get_host_quota_governor
from .integrated_sources_service import _BUILTIN_PLATFORMS
from .notifications_service import NotificationsService, _normalize_url as _svc_normalize_url, format_digest_message
from .profile_favorites_service import load_favorite_profiles
from .profile_hub_recent import read_recent_profile, recent_source
from .timeline_search_providers import list_search_providers
from .watch_change_detector import evaluate_target_changes

try:
    from .music_notifications_poller import poll_music_watches
except Exception:  # pragma: no cover - optional music subsystem
    poll_music_watches = None  # type: ignore[assignment]

logger = logging.getLogger("imagex_notifications")

_ANNOUNCEMENTS_INTERVAL_SECONDS = 6 * 3600
_UPDATES_INTERVAL_SECONDS = 6 * 3600
_STARTUP_DELAY_SECONDS = 5.0
_DEFAULT_WATCH_CADENCE_SECONDS = 1800
_MIN_WATCH_CADENCE_SECONDS = 60
_MAX_WATCH_CADENCE_SECONDS = 1800
_AUTODISCOVER_FAIL_COOLDOWN_SECONDS = 300.0
_AUTODISCOVER_FAIL_COOLDOWN: dict[str, float] = {}
_AUTODISCOVER_INFLIGHT: dict[str, asyncio.Task[dict[str, Any]]] = {}
_YOUTUBE_CHANNEL_ID_PATH_RE = re.compile(r"/channel/(UC[A-Za-z0-9_-]{20,})(?:/|$)")
_YOUTUBE_NOT_FOUND_BACKOFF_STEPS: tuple[int, ...] = (3600, 21600, 86400)


def _youtube_not_found_backoff_seconds(error_streak: int) -> int:
    idx = max(0, min(len(_YOUTUBE_NOT_FOUND_BACKOFF_STEPS) - 1, int(error_streak) - 1))
    return _YOUTUBE_NOT_FOUND_BACKOFF_STEPS[idx]


def get_announcements_url() -> str:
    """Return the static public announcements.json URL (env-overridable for local tests)."""
    override = (os.environ.get("IMAGEX_ANNOUNCEMENTS_URL") or "").strip()
    if override:
        return override
    repo = get_repo_name()
    return f"https://raw.githubusercontent.com/{repo}/main/announcements.json"


def _normalize_url(url: str) -> str:
    return _svc_normalize_url(url)


def _safe_https_url(raw: Any) -> str:
    if not isinstance(raw, str):
        return ""
    cleaned = raw.strip()
    if not cleaned:
        return ""
    parts = urlsplit(cleaned)
    if parts.scheme != "https" or not parts.netloc or parts.username or parts.password:
        return ""
    return cleaned


def _pick_localized(value: Any, language: str) -> str:
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, dict):
        if isinstance(value.get(language), str) and value[language].strip():
            return value[language].strip()
        for fallback in ("en-US", "pt-BR"):
            if isinstance(value.get(fallback), str) and value[fallback].strip():
                return value[fallback].strip()
        for candidate in value.values():
            if isinstance(candidate, str) and candidate.strip():
                return candidate.strip()
    return ""


def _is_expired(expires_at: Any, now: datetime) -> bool:
    if not isinstance(expires_at, str) or not expires_at.strip():
        return False

    raw = expires_at.strip()
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(raw)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt <= now
    except ValueError:
        return True


def _version_matches(current_version: str, min_version: Any, max_version: Any) -> bool:
    current_tuple = parse_version(current_version)
    if isinstance(min_version, str) and min_version.strip():
        if current_tuple < parse_version(min_version):
            return False

    if isinstance(max_version, str) and max_version.strip():
        if current_tuple > parse_version(max_version):
            return False

    return True


async def poll_announcements(
    service: NotificationsService,
    current_version: str,
    client: httpx.AsyncClient | None = None,
) -> int:
    """Fetch static announcements.json anonymously with ETag caching and deliver new entries."""
    cfg = service.get_config(safe_mode_enabled=False)
    if not cfg.get("announcementsEnabled", True):
        return 0

    url = get_announcements_url()
    if not _safe_https_url(url):
        return 0

    poller_state = service.get_poller_state()
    seen_ids = list(poller_state.get("seenAnnouncementIds") or [])
    seen_set = set(seen_ids)
    etag = str(poller_state.get("announcementsEtag") or "")

    headers = {"User-Agent": "IMAGEX-App"}
    if etag:
        headers["If-None-Match"] = etag

    owns_client = client is None
    active_client = client or httpx.AsyncClient(timeout=12.0, follow_redirects=False)
    try:
        response = await active_client.get(url, headers=headers)
    except httpx.HTTPError as exc:
        logger.debug("Announcements fetch skipped: %s", exc)
        return 0
    finally:
        if owns_client:
            await active_client.aclose()

    if response.status_code == 304:
        return 0
    if response.status_code != 200:
        return 0

    try:
        payload = response.json()
    except Exception:
        return 0

    entries = payload.get("announcements") if isinstance(payload, dict) else None
    if not isinstance(entries, list):
        return 0

    new_etag = response.headers.get("ETag") or response.headers.get("etag") or etag
    language = str(cfg.get("language") or "en-US")
    now = datetime.now(timezone.utc)
    added = 0

    for raw_entry in entries:
        if not isinstance(raw_entry, dict):
            continue
        ann_id = str(raw_entry.get("id") or "").strip()
        if not ann_id or ann_id in seen_set:
            continue

        if _is_expired(raw_entry.get("expiresAt"), now):
            seen_set.add(ann_id)
            seen_ids.append(ann_id)
            continue
        if not _version_matches(current_version, raw_entry.get("minVersion"), raw_entry.get("maxVersion")):
            continue

        seen_set.add(ann_id)
        seen_ids.append(ann_id)

        title = _pick_localized(raw_entry.get("title"), language)
        message = _pick_localized(raw_entry.get("message"), language)
        if not title or not message:
            continue

        notif_type = str(raw_entry.get("type") or "info").strip().lower()
        if notif_type not in {"info", "success", "warning"}:
            notif_type = "info"

        item: dict[str, Any] = {
            "id": f"announcement-{ann_id}",
            "title": title,
            "message": message,
            "category": "announcement",
            "type": notif_type,
            "isNsfw": False,
        }
        action_url = _safe_https_url(raw_entry.get("actionUrl"))
        if action_url:
            item["actionUrl"] = action_url
        action_label = _pick_localized(raw_entry.get("actionLabel"), language)
        if action_label and action_url:
            item["actionLabel"] = action_label

        await service.publish_notification(item, client=client)
        added += 1

    service.update_poller_state(
        seenAnnouncementIds=seen_ids[-200:],
        announcementsEtag=new_etag,
    )
    return added


async def poll_app_updates(service: NotificationsService, current_version: str) -> bool:
    """Check GitHub Releases via updater.py and deliver one alert per new version."""
    cfg = service.get_config(safe_mode_enabled=False)
    if not cfg.get("updateAlertsEnabled", True):
        return False


    try:
        info = await asyncio.to_thread(check_for_updates, current_version, False)
    except Exception as exc:
        logger.debug("Update poll failed: %s", exc)
        return False


    if not isinstance(info, dict) or not info.get("update_available"):
        return False


    latest_version = str(info.get("latest_version") or "").strip()
    if not latest_version:
        return False


    poller_state = service.get_poller_state()
    if poller_state.get("lastNotifiedAppVersion") == latest_version:
        return False


    is_pt = str(cfg.get("language") or "en-US").lower().startswith("pt")
    release_url = _safe_https_url(info.get("html_url") or info.get("release_url"))
    item: dict[str, Any] = {
        "id": f"update-{latest_version}",
        "title": f"ImageX {latest_version} disponível" if is_pt else f"ImageX {latest_version} available",
        "message": (
            "Uma nova versão do ImageX está pronta para atualizar."
            if is_pt
            else "A new ImageX release is ready to install."
        ),
        "category": "update",
        "type": "info",
        "version": latest_version,
        "linkViewId": "settings",
        "isNsfw": False,
    }
    if release_url:
        item["actionUrl"] = release_url

    await service.publish_notification(item)
    service.update_poller_state(lastNotifiedAppVersion=latest_version)
    return True


def _live_browser_session_sources() -> tuple[set[str], set[str]]:
    """Resolve browser-session-only source IDs and domains dynamically from provider capabilities."""
    live_ids: set[str] = set()
    try:
        for provider in list_search_providers():
            if getattr(provider.capabilities, "supports_live_connector", False):
                sid = str(provider.capabilities.source_id or "").strip().lower()
                if sid:
                    live_ids.add(sid)
    except Exception:
        pass

    live_domains: set[str] = set()
    for entry in _BUILTIN_PLATFORMS:
        sid = str(entry.get("id") or "").strip().lower()
        if sid in live_ids:
            for dom in entry.get("domains") or ():
                cleaned = str(dom or "").strip().lower().removeprefix("www.")
                if cleaned:
                    live_domains.add(cleaned)
    return live_ids, live_domains


def is_http_watchable_creator(profile: dict[str, Any]) -> bool:
    """Return True if a creator profile has lightweight HTTP watch support (including YouTube, X, Pinterest)."""
    if not isinstance(profile, dict):
        return False

    if profile.get("requiresBrowserSession") or profile.get("browserOnly"):
        return False


    url = str(profile.get("url") or profile.get("profileUrl") or "").strip()
    parsed = urlsplit(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc or parsed.username or parsed.password:
        return False


    source = str(profile.get("source") or profile.get("platform") or profile.get("site") or "").strip().lower()

    # Dedicated lightweight HTTP adapters (YouTube Atom, X public/syndication, Pinterest RSS)
    if is_adapter_supported_url(url, source):
        return True

    live_ids, live_domains = _live_browser_session_sources()
    if source and source in live_ids:
        return False


    host = (parsed.hostname or "").strip().lower().removeprefix("www.")
    for domain in live_domains:
        if host == domain or host.endswith(f".{domain}"):
            return False


    try:
        if find_connector_for_url(url) is not None or native_adapter_for_url(url) is not None:
            return True
    except Exception:
        pass

    try:
        resolved = recent_source(url)
        if resolved and str(resolved).strip():
            return True
    except Exception:
        pass

    return False

async def ensure_watchable_connector_for_url(raw_url: str, source: str = "") -> bool:
    """Zero-config auto-bootstrap: structurally discover an unconfigured URL's connector with per-host dedup & 300s failure cooldown."""
    cleaned = (raw_url or "").strip()
    parsed = urlsplit(cleaned)
    if parsed.scheme not in ("http", "https") or not parsed.netloc or parsed.username or parsed.password:
        return False

    try:
        get_content_safety_service().assert_url_allowed(cleaned)
    except Exception:
        return False

    src = (source or "").strip().lower()
    host = (parsed.hostname or "").strip().lower().removeprefix("www.")
    if not host:
        return False

    live_ids, live_domains = _live_browser_session_sources()
    if src and src in live_ids:
        return False
    for domain in live_domains:
        if host == domain or host.endswith(f".{domain}"):
            return False

    if is_http_watchable_creator({"url": cleaned, "source": src}):
        return True

    now_mono = time.monotonic()
    blocked_until = _AUTODISCOVER_FAIL_COOLDOWN.get(host, 0.0)
    if blocked_until > now_mono:
        return False

    running_loop = asyncio.get_running_loop()
    task = _AUTODISCOVER_INFLIGHT.get(host)
    owns_task = False
    if task is None or task.done() or task.get_loop() is not running_loop:
        from . import connector_autodiscover

        task = asyncio.create_task(connector_autodiscover.autodiscover_connector_for_url(cleaned))
        _AUTODISCOVER_INFLIGHT[host] = task
        owns_task = True

    try:
        result = await asyncio.shield(task) if not owns_task else await task
    except Exception as exc:
        logger.debug("Auto-bootstrap discovery failed for %s: %s", host, exc)
        _AUTODISCOVER_FAIL_COOLDOWN[host] = time.monotonic() + _AUTODISCOVER_FAIL_COOLDOWN_SECONDS
        return False
    finally:
        if owns_task and _AUTODISCOVER_INFLIGHT.get(host) is task:
            _AUTODISCOVER_INFLIGHT.pop(host, None)

    if not isinstance(result, dict) or not result.get("ok"):
        _AUTODISCOVER_FAIL_COOLDOWN[host] = time.monotonic() + _AUTODISCOVER_FAIL_COOLDOWN_SECONDS
        return False

    _AUTODISCOVER_FAIL_COOLDOWN.pop(host, None)
    return is_http_watchable_creator({"url": cleaned, "source": src})



def _is_safe_mode_locked() -> bool:
    try:
        return bool(get_content_safety_service().is_enabled())
    except Exception:
        return False



def _classify_is_nsfw(profile: dict[str, Any]) -> bool:
    try:
        return bool(get_content_safety_service().classify_creator(profile).is_nsfw)
    except Exception:
        return False



def _extract_item_ids_from_manifest(manifest: dict[str, Any]) -> list[str]:
    seen: list[str] = []
    seen_set: set[str] = set()
    sections: list[Any] = [
        manifest.get(key)
        for key in ("canonical_videos", "canonical_albums", "canonical_playlists", "canonical_gifs", "items", "posts")
    ]
    for bag_key in ("videos", "albums", "playlists", "gifs"):
        bag = manifest.get(bag_key)
        if isinstance(bag, dict):
            sections.append(bag.get("items"))

    for section in sections:
        if not isinstance(section, list):
            continue
        for entry in section:
            if isinstance(entry, str) and entry.strip():
                ident = entry.strip()
            elif isinstance(entry, dict):
                ident = str(entry.get("id") or entry.get("originalUrl") or entry.get("url") or "").strip()
            else:
                ident = ""
            if ident and ident not in seen_set:
                seen_set.add(ident)
                seen.append(ident)
    return seen


async def _default_creator_fetcher(url: str) -> list[str]:
    manifest = await read_recent_profile(url)
    if not isinstance(manifest, dict):
        return []
    return _extract_item_ids_from_manifest(manifest)


_WATCH_WINDOW = 40
_CATALOG_WATCH_WINDOW = 250
_BASELINE_LIMIT = 250


def _decode_baseline_ids(raw: str) -> list[str]:
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, list):
            return [str(x) for x in parsed if str(x).strip()]
    except Exception:
        pass
    return [raw]


def _coerce_fetcher_result(raw_result: Any, fallback_url: str, now: datetime) -> CreatorFetchResult:
    if isinstance(raw_result, CreatorFetchResult):
        return raw_result
    items: list[WatchedContentItem] = []
    if isinstance(raw_result, list):
        for entry in raw_result:
            if isinstance(entry, WatchedContentItem):
                items.append(entry)
            elif isinstance(entry, str) and entry.strip():
                items.append(
                    WatchedContentItem(
                        item_id=entry.strip(),
                        title="",
                        url=fallback_url,
                        published_at=None,
                        kind="item",
                        section="default",
                    )
                )
            elif isinstance(entry, dict):
                ident = str(entry.get("item_id") or entry.get("id") or entry.get("url") or "").strip()
                if not ident:
                    continue
                items.append(
                    WatchedContentItem(
                        item_id=ident,
                        title=str(entry.get("title") or "").strip(),
                        url=str(entry.get("url") or fallback_url).strip(),
                        published_at=parse_published_at(entry.get("published_at") or entry.get("publishedAt"), now=now),
                        thumbnail_url=str(entry.get("thumbnail_url") or entry.get("thumbnailUrl") or "").strip(),
                        kind=str(entry.get("kind") or "video"),
                        section=str(entry.get("section") or ""),
                        date_precision=str(entry.get("date_precision") or entry.get("datePrecision") or "unknown"),
                        numeric_id=entry.get("numeric_id") if isinstance(entry.get("numeric_id"), int) else None,
                        is_pinned=bool(entry.get("is_pinned") or entry.get("isPinned")),
                        author_name=str(entry.get("author_name") or entry.get("authorName") or ""),
                        media_count=entry.get("media_count") if isinstance(entry.get("media_count"), int) else None,
                        quality_badge=str(entry.get("quality_badge") or entry.get("qualityBadge") or ""),
                    )
                )
    return CreatorFetchResult(items=items, adapter="custom")


def _safe_store_get_target(store: Any, target_key: str) -> dict[str, Any] | None:
    if store is None or not hasattr(store, "get_target"):
        return None
    try:
        res = store.get_target(target_key)
        return res if isinstance(res, dict) else None
    except Exception:
        return None


def _safe_store_count_seen(store: Any, target_key: str, section: str | None = None) -> int:
    if store is None or not hasattr(store, "count_seen"):
        return 0
    try:
        if section is not None:
            return int(store.count_seen(target_key, section=section) or 0)
        return int(store.count_seen(target_key) or 0)
    except TypeError:
        try:
            return int(store.count_seen(target_key) or 0)
        except Exception:
            return 0
    except Exception:
        return 0


def _safe_store_get_seen_ids(store: Any, target_key: str, section: str | None = None) -> set[str]:
    if store is None or not hasattr(store, "get_seen_ids"):
        return set()
    try:
        return set(store.get_seen_ids(target_key, section=section) or set())
    except Exception:
        return set()


def _safe_store_has_seen(store: Any, target_key: str, item_id: str) -> bool:
    if store is None or not hasattr(store, "has_seen"):
        return False

    try:
        return bool(store.has_seen(target_key, item_id))
    except Exception:
        return False



def _safe_store_mark_seen_batch(store: Any, target_key: str, rows: list[tuple[Any, ...]]) -> None:
    if store is None or not hasattr(store, "mark_seen_batch") or not rows:
        return
    try:
        store.mark_seen_batch(target_key, rows)
    except Exception as exc:
        logger.debug("Store mark_seen_batch skipped for %s: %s", target_key, exc)


def _safe_store_record_event(
    store: Any,
    *,
    target_key: str,
    provider: str,
    event_type: str,
    adapter: str = "",
    section: str = "",
    http_status: int | None = None,
    duration_ms: int | None = None,
    items_scanned: int = 0,
    fresh_count: int = 0,
    detail: str = "",
    created_at: str | None = None,
) -> None:
    if store is None or not hasattr(store, "record_watch_event"):
        return
    try:
        store.record_watch_event(
            target_key=target_key,
            provider=provider or adapter or "unknown",
            event_type=event_type,
            adapter=adapter,
            section=section,
            http_status=http_status,
            duration_ms=duration_ms,
            items_scanned=items_scanned,
            fresh_count=fresh_count,
            detail=detail,
            created_at=created_at,
        )
    except Exception as exc:
        logger.debug("Store record_watch_event skipped for %s: %s", target_key, exc)


def _safe_store_upsert_target(store: Any, target_key: str, **kwargs: Any) -> dict[str, Any] | None:
    if store is None or not hasattr(store, "upsert_target"):
        return None
    try:
        return store.upsert_target(target_key=target_key, **kwargs)
    except TypeError:
        # Fallback for narrow mock stores supporting only v1 kwargs
        v1_keys = {
            "kind", "url_or_id", "display_name", "source", "enabled_at",
            "etag", "last_modified", "last_checked_at", "next_check_at",
            "error_streak", "last_error", "watermark_published_at",
        }
        filtered = {k: v for k, v in kwargs.items() if k in v1_keys}
        try:
            return store.upsert_target(target_key=target_key, **filtered)
        except Exception:
            return None
    except Exception as exc:
        logger.debug("Store upsert_target skipped for %s: %s", target_key, exc)
        return None


def _get_x_session_connected() -> bool:
    try:
        from .x_watch_adapter import get_x_session_status

        stat = get_x_session_status()
        return bool(stat.get("connected") or stat.get("hasSavedProfile"))
    except Exception:
        return False



def _detect_target_metadata(raw_url: str, source: str = "") -> tuple[str, str]:
    adapter = "generic_portal"
    try:
        adapter = detect_creator_adapter(raw_url, source)
    except Exception:
        pass
    has_x = _get_x_session_connected() if adapter == "x_public" else False
    try:
        tier = adapter_honesty_tier(adapter, has_x_session=has_x)
    except Exception:
        tier = "tier_b"
    return adapter, tier


def _round_robin_by_host(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Interleave watch targets across distinct hosts to avoid hammering any single origin."""
    if len(entries) <= 1:
        return entries
    buckets: dict[str, list[dict[str, Any]]] = {}
    for entry in entries:
        raw_url = str(entry.get("url") or entry.get("url_or_id") or "")
        host = (urlsplit(raw_url).hostname or "_unknown").strip().lower().removeprefix("www.")
        buckets.setdefault(host, []).append(entry)
    out: list[dict[str, Any]] = []
    hosts = list(buckets.keys())
    idx = 0
    while True:
        added_any = False
        for host in hosts:
            bucket = buckets[host]
            if idx < len(bucket):
                out.append(bucket[idx])
                added_any = True
        if not added_any:
            break
        idx += 1
    return out


def _compute_next_cadence_seconds(
    tier: str,
    adapter: str,
    *,
    consecutive_304: int = 0,
    got_new_item: bool = False,
    needs_fast_recheck: bool = False,
    base_cadence: int = _DEFAULT_WATCH_CADENCE_SECONDS,
) -> int:
    """Compute adaptive per-target cadence with ±20% jitter (75s fast recheck for Layer 3 pending)."""
    if needs_fast_recheck:
        return 75

    clamped_base = max(_MIN_WATCH_CADENCE_SECONDS, min(_MAX_WATCH_CADENCE_SECONDS, int(base_cadence)))
    eff_tier = (tier or "tier_b").strip().lower()
    if eff_tier == "tier_a" or adapter in ("youtube_atom", "pinterest_rss"):
        floor = max(120, clamped_base)
        cap = max(600, floor)
    elif eff_tier == "tier_c":
        floor = max(600, clamped_base)
        cap = max(1800, floor)
    else:
        floor = max(180, clamped_base)
        cap = max(900, floor)

    if got_new_item:
        raw = floor
    elif consecutive_304 >= 12:
        raw = cap
    elif consecutive_304 >= 6:
        raw = min(cap, int(floor * 1.5))
    elif consecutive_304 >= 3:
        raw = min(cap, int(floor * 1.25))
    else:
        raw = floor

    jittered = int(round(raw * random.uniform(0.8, 1.2)))
    return max(_MIN_WATCH_CADENCE_SECONDS, min(_MAX_WATCH_CADENCE_SECONDS, jittered))


def _format_single_item_message(
    kind: str,
    lead: WatchedContentItem,
    *,
    is_pt: bool,
) -> str:
    title = (lead.title or "").strip()
    media_count = lead.media_count if isinstance(lead.media_count, int) and lead.media_count > 1 else None
    if title:
        if media_count and kind in ("album", "photo", "gallery", "post"):
            suffix = f" ({media_count} fotos)" if is_pt else f" ({media_count} photos)"
            return f"{title}{suffix}"
        return title

    if kind == "forum_post":
        return "1 nova resposta na thread." if is_pt else "1 new reply in thread."
    if kind == "forum_thread":
        return "1 nova thread publicada." if is_pt else "1 new thread posted."
    if kind == "video":
        return "Novo vídeo publicado." if is_pt else "Posted a new video."
    if kind == "short":
        return "Novo short publicado." if is_pt else "Posted a new short."
    if kind == "album":
        if media_count:
            return f"Novo álbum com {media_count} fotos." if is_pt else f"Posted a new album ({media_count} photos)."
        return "Novo álbum publicado." if is_pt else "Posted a new album."
    if kind == "photo":
        return "Nova foto publicada." if is_pt else "Posted a new photo."
    if kind == "pin":
        return "Novo pin publicado." if is_pt else "Saved a new pin."
    if kind == "gif":
        return "Novo GIF publicado." if is_pt else "Posted a new GIF."
    if kind == "post":
        return "Novo post publicado." if is_pt else "Posted a new update."
    return "1 novo item publicado." if is_pt else "Posted 1 new item."


def _load_saved_directory_urls() -> set[str]:
    """Read-only lookup of saved/pinned profile directory URLs so reconciliation never pauses them."""
    dirs_path = get_app_base_dir() / "data" / "saved_profile_directories.json"
    if not dirs_path.exists():
        return set()
    try:
        raw = json.loads(dirs_path.read_text(encoding="utf-8"))
        if not isinstance(raw, list):
            return set()
        out: set[str] = set()
        for entry in raw:
            if isinstance(entry, dict):
                norm = _normalize_url(str(entry.get("url") or ""))
                if norm:
                    out.add(norm)
        return out
    except Exception:
        return set()


def sync_watch_targets_from_favorites(service: NotificationsService) -> int:
    """Reconcile Profile Hub favorites (including hidden NSFW) into SQLite watch_targets."""
    store = getattr(service, "store", None)
    if store is None or not hasattr(store, "upsert_target"):
        return 0
    if hasattr(store, "deduplicate_watch_targets"):
        try:
            store.deduplicate_watch_targets()
        except Exception as exc:
            logger.debug("deduplicate_watch_targets skipped: %s", exc)
    elif hasattr(store, "deduplicate_youtube_watch_targets"):
        try:
            store.deduplicate_youtube_watch_targets()
        except Exception as exc:
            logger.debug("deduplicate_youtube_watch_targets skipped: %s", exc)

    favs_loaded_strict = False
    try:
        favorites = load_favorite_profiles(strict=True, include_hidden=True)
        favs_loaded_strict = True
    except Exception as exc:
        logger.debug("Strict load_favorite_profiles failed; skipping orphan reconciliation: %s", exc)
        favorites = load_favorite_profiles(strict=False, include_hidden=True)

    active_norm_urls: set[str] = set()
    active_channel_ids: set[str] = set()
    synced = 0
    now_iso = datetime.now(timezone.utc).isoformat()
    for profile in favorites:
        if not isinstance(profile, dict):
            continue
        raw_url = str(profile.get("url") or profile.get("profileUrl") or "").strip()
        norm_url = _normalize_url(raw_url)
        if not norm_url or raw_url.startswith("demo:"):
            continue
        active_norm_urls.add(norm_url)
        cid_match = _YOUTUBE_CHANNEL_ID_PATH_RE.search(urlsplit(raw_url).path or "")
        if cid_match:
            active_channel_ids.add(cid_match.group(1))
        if not is_http_watchable_creator(profile):
            continue
        source = str(profile.get("source") or profile.get("platform") or profile.get("site") or "").strip().lower()
        creator_name = str(profile.get("name") or profile.get("handle") or norm_url).strip()
        avatar_url = str(profile.get("avatar_url") or profile.get("avatarUrl") or "").strip()
        is_nsfw = _classify_is_nsfw(profile)
        adapter, tier = _detect_target_metadata(raw_url, source)
        target_key = f"creator:{norm_url}"
        existing = _safe_store_get_target(store, target_key)
        if existing is None and adapter == "youtube_atom" and hasattr(store, "find_youtube_target_by_channel_id"):
            if cid_match:
                try:
                    by_cid = store.find_youtube_target_by_channel_id(cid_match.group(1))
                    if by_cid is not None:
                        target_key = str(by_cid["target_key"])
                        existing = by_cid
                except Exception:
                    pass
        effective_url = raw_url
        if existing is not None and adapter == "youtube_atom":
            existing_url = str(existing.get("url_or_id") or "").strip()
            if existing_url and _normalize_url(existing_url) == target_key.removeprefix("creator:"):
                effective_url = existing_url
        kwargs: dict[str, Any] = {
            "kind": "creator",
            "url_or_id": effective_url,
            "display_name": creator_name,
            "source": source or adapter,
            "adapter": adapter,
            "tier": tier,
            "is_nsfw": is_nsfw,
        }
        if avatar_url:
            kwargs["avatar_url"] = avatar_url
        if existing is None:
            kwargs["enabled_at"] = now_iso
            kwargs["next_check_at"] = now_iso
            kwargs["paused"] = False
            kwargs["last_status"] = "pending"
        elif bool(existing.get("paused")) and str(existing.get("last_status") or "") == "orphaned":
            # Re-favorited previously orphaned target: restore polling cleanly without touching user-muted targets.
            kwargs["paused"] = False
            kwargs["last_status"] = "pending"
            kwargs["last_error"] = ""
            kwargs["next_check_at"] = now_iso
        _safe_store_upsert_target(store, target_key, **kwargs)
        synced += 1

    # Reconcile orphaned creator targets safely (pause instead of deleting seen_items history).
    # Guard against corrupt/empty favorites reads so active targets are never paused accidentally.
    if favs_loaded_strict and active_norm_urls and hasattr(store, "list_targets"):
        saved_dir_urls = _load_saved_directory_urls()
        try:
            for row in store.list_targets(kind="creator"):
                if bool(row.get("paused")):
                    continue
                tk = str(row.get("target_key") or "").strip()
                row_url = str(row.get("url_or_id") or "").strip()
                row_norm = _normalize_url(row_url or tk.removeprefix("creator:"))
                row_cid = str(row.get("resolved_channel_id") or "").strip()
                if (row_norm and row_norm in active_norm_urls) or (row_norm and row_norm in saved_dir_urls):
                    continue
                if row_cid and row_cid in active_channel_ids:
                    continue
                _safe_store_upsert_target(
                    store,
                    tk,
                    paused=True,
                    last_status="orphaned",
                    last_error="favorite_removed",
                    next_check_at="",
                )
                _safe_store_record_event(
                    store,
                    target_key=tk,
                    provider=str(row.get("source") or row.get("adapter") or "unknown"),
                    adapter=str(row.get("adapter") or ""),
                    event_type="orphaned",
                    detail="paused: absent from active favorites",
                    created_at=now_iso,
                )
        except Exception as exc:
            logger.debug("Orphan watch target reconciliation skipped: %s", exc)
    return synced


async def poll_creator_watch(
    service: NotificationsService,
    fetcher: Callable[[str], Awaitable[Any]] | None = None,
    *,
    delay_seconds: float = 0.5,
    now: datetime | None = None,
    target_key: str | None = None,
    due_only: bool = False,
    return_details: bool = False,
) -> int | dict[str, Any]:
    """Check eligible favorited HTTP creators via the 4-layer change detector and adaptive scheduler."""
    cfg = service.get_config(safe_mode_enabled=False)
    is_single_target = bool(target_key and target_key.strip())
    if not is_single_target and not cfg.get("creatorWatchEnabled", False):
        if return_details:
            return {"ok": True, "freshCount": 0, "notifiedCount": 0, "status": "disabled", "durationMs": 0, "target": None}
        return 0

    ref_now = now if now is not None else datetime.now(timezone.utc)
    if ref_now.tzinfo is None:
        ref_now = ref_now.replace(tzinfo=timezone.utc)
    ref_now_iso = ref_now.isoformat()

    safe_locked = _is_safe_mode_locked()
    muted_set = {_normalize_url(u) for u in (cfg.get("mutedCreators") or []) if u}
    x_auth_enabled = bool(cfg.get("xAuthenticatedWatchEnabled", True))
    base_cadence = _resolve_watch_cadence_seconds(cfg)
    language = str(cfg.get("language") or "en-US")
    is_pt = language.lower().startswith("pt")

    poller_state = service.get_poller_state()
    baselines: dict[str, str] = dict(poller_state.get("creatorWatchBaselines") or {})
    store = getattr(service, "store", None)
    governor = get_host_quota_governor(store if hasattr(store, "get_host_quota") else None)

    # Sync favorites -> SQLite on full/due runs when using real HTTP fetcher
    if due_only and fetcher is None and not is_single_target:
        try:
            for profile in load_favorite_profiles(strict=False, include_hidden=not safe_locked):
                if not isinstance(profile, dict):
                    continue
                raw_u = str(profile.get("url") or profile.get("profileUrl") or "").strip()
                norm_u = _normalize_url(raw_u)
                if not norm_u or norm_u in muted_set or raw_u.startswith("demo:"):
                    continue
                if safe_locked and _classify_is_nsfw(profile):
                    continue
                if not is_http_watchable_creator(profile):
                    src = str(profile.get("source") or profile.get("platform") or profile.get("site") or "").strip().lower()
                    await ensure_watchable_connector_for_url(raw_u, src)
        except Exception as exc:
            logger.debug("favorite auto-bootstrap skipped: %s", exc)
        try:
            sync_watch_targets_from_favorites(service)
        except Exception as exc:
            logger.debug("sync_watch_targets_from_favorites skipped: %s", exc)

    # Build candidate worklist
    work_items: list[dict[str, Any]] = []
    if is_single_target:
        clean_tk = target_key.strip()  # type: ignore[union-attr]
        trow = _safe_store_get_target(store, clean_tk)
        if trow is None and not clean_tk.startswith("creator:"):
            trow = _safe_store_get_target(store, f"creator:{_normalize_url(clean_tk)}")
            if trow is not None:
                clean_tk = str(trow["target_key"])
        fav_match: dict[str, Any] | None = None
        for fp in load_favorite_profiles(strict=False, include_hidden=True):
            if not isinstance(fp, dict):
                continue
            fp_url = _normalize_url(str(fp.get("url") or fp.get("profileUrl") or ""))
            if f"creator:{fp_url}" == clean_tk or fp_url == _normalize_url(clean_tk):
                fav_match = fp
                break
        if trow is not None:
            raw_u = str(trow.get("url_or_id") or (fav_match or {}).get("url") or "")
            work_items.append({
                "target_key": str(trow.get("target_key") or clean_tk),
                "url": raw_u,
                "name": str(trow.get("display_name") or (fav_match or {}).get("name") or raw_u),
                "source": str(trow.get("source") or (fav_match or {}).get("source") or ""),
                "avatar_url": str(trow.get("avatar_url") or (fav_match or {}).get("avatar_url") or ""),
                "is_nsfw": bool(trow.get("is_nsfw")) or (bool(fav_match) and _classify_is_nsfw(fav_match)),
                "paused": False,  # Explicit check-one runs even if paused
                "row": trow,
            })
        elif fav_match is not None:
            raw_u = str(fav_match.get("url") or fav_match.get("profileUrl") or "")
            work_items.append({
                "target_key": f"creator:{_normalize_url(raw_u)}",
                "url": raw_u,
                "name": str(fav_match.get("name") or fav_match.get("handle") or raw_u),
                "source": str(fav_match.get("source") or fav_match.get("platform") or ""),
                "avatar_url": str(fav_match.get("avatar_url") or fav_match.get("avatarUrl") or ""),
                "is_nsfw": _classify_is_nsfw(fav_match),
                "paused": False,
                "row": None,
            })
    elif due_only and store is not None and hasattr(store, "list_due_targets"):
        due_rows = store.list_due_targets(now_iso=ref_now_iso, kind="creator")
        for trow in due_rows:
            raw_u = str(trow.get("url_or_id") or "").strip()
            norm_u = _normalize_url(raw_u)
            if not norm_u or norm_u in muted_set:
                continue
            if safe_locked and bool(trow.get("is_nsfw")):
                continue
            work_items.append({
                "target_key": str(trow.get("target_key") or f"creator:{norm_u}"),
                "url": raw_u,
                "name": str(trow.get("display_name") or norm_u),
                "source": str(trow.get("source") or ""),
                "avatar_url": str(trow.get("avatar_url") or ""),
                "is_nsfw": bool(trow.get("is_nsfw")),
                "paused": bool(trow.get("paused")),
                "row": trow,
            })
    else:
        favorites = load_favorite_profiles(strict=False, include_hidden=not safe_locked)
        seen_work_keys: set[str] = set()
        seen_work_channel_ids: set[str] = set()
        for profile in favorites:
            if not isinstance(profile, dict):
                continue
            raw_u = str(profile.get("url") or profile.get("profileUrl") or "").strip()
            norm_u = _normalize_url(raw_u)
            if not norm_u or norm_u in muted_set:
                continue
            if not is_http_watchable_creator(profile):
                if fetcher is None:
                    src = str(profile.get("source") or profile.get("platform") or profile.get("site") or "").strip().lower()
                    if not await ensure_watchable_connector_for_url(raw_u, src):
                        continue
                else:
                    continue
            is_nsfw = _classify_is_nsfw(profile)
            if safe_locked and is_nsfw:
                continue
            tk = f"creator:{norm_u}"
            if tk in seen_work_keys:
                continue
            trow = _safe_store_get_target(store, tk) or _safe_store_get_target(store, norm_u)
            if trow is not None and bool(trow.get("paused")):
                continue
            cid = str((trow or {}).get("resolved_channel_id") or "").strip()
            if not cid:
                cid_match = _YOUTUBE_CHANNEL_ID_PATH_RE.search(urlsplit(raw_u).path or "")
                if cid_match:
                    cid = cid_match.group(1)
            if cid and cid in seen_work_channel_ids:
                continue
            seen_work_keys.add(tk)
            if cid:
                seen_work_channel_ids.add(cid)
            work_items.append({
                "target_key": tk,
                "url": raw_u,
                "name": str(profile.get("name") or profile.get("handle") or norm_u).strip(),
                "source": str(profile.get("source") or profile.get("platform") or profile.get("site") or "").strip().lower(),
                "avatar_url": str(profile.get("avatar_url") or profile.get("avatarUrl") or "").strip(),
                "is_nsfw": is_nsfw,
                "paused": False,
                "row": trow,
            })

    if not is_single_target:
        work_items = _round_robin_by_host(work_items)

    notified_count = 0
    total_fresh_count = 0
    last_status = "idle"
    last_target_row: dict[str, Any] | None = None
    fetched_count = 0
    baselines_dirty = False
    started_all_mono = time.monotonic()
    resolved_cids_this_cycle: set[str] = set()
    removed_or_merged_keys: set[str] = set()

    for entry in work_items:
        raw_url = str(entry["url"] or "").strip()
        norm_url = _normalize_url(raw_url)
        if not norm_url:
            continue
        if safe_locked and bool(entry.get("is_nsfw")):
            last_status = "blocked_safe_mode"
            continue
        if entry.get("paused"):
            continue

        source = str(entry.get("source") or "").strip().lower()
        creator_name = str(entry.get("name") or norm_url).strip()
        avatar_url = str(entry.get("avatar_url") or "").strip()
        is_nsfw = bool(entry.get("is_nsfw"))
        tk = str(entry.get("target_key") or f"creator:{norm_url}")
        if tk in removed_or_merged_keys:
            continue
        fresh_row = _safe_store_get_target(store, tk) or _safe_store_get_target(store, norm_url)
        # Skip stale work_item that was deleted/merged earlier in this same cycle
        if entry.get("row") is not None and fresh_row is None and not is_single_target:
            continue
        target_row = fresh_row if fresh_row is not None else entry.get("row")
        row_cid = str((target_row or {}).get("resolved_channel_id") or "").strip()
        if row_cid and row_cid in resolved_cids_this_cycle and not is_single_target:
            continue

        prev_etag = str((target_row or {}).get("etag") or "")
        prev_lm = str((target_row or {}).get("last_modified") or "")
        prev_channel_id = str((target_row or {}).get("resolved_channel_id") or "")
        prev_feed_url = str((target_row or {}).get("resolved_feed_url") or "")
        prev_last_page = int((target_row or {}).get("last_known_page") or 1)
        prev_head_anchors = dict((target_row or {}).get("head_anchors") or {})
        prev_max_nid = dict((target_row or {}).get("max_numeric_id") or {})
        prev_pending = dict((target_row or {}).get("pending_candidates") or {})
        prev_304 = int((target_row or {}).get("consecutive_304") or 0)
        prev_streak = int((target_row or {}).get("error_streak") or 0)
        watched_sections = list((target_row or {}).get("watched_sections") or [])
        enabled_at_raw = str((target_row or {}).get("enabled_at") or "")
        enabled_at_dt = parse_published_at(enabled_at_raw) if enabled_at_raw else None
        det_adapter, det_tier = _detect_target_metadata(raw_url, source)
        adapter_name = str((target_row or {}).get("adapter") or det_adapter)
        tier_name = str((target_row or {}).get("tier") or det_tier)

        # Skip hosts in HostQuotaGovernor backoff or Imgur low-budget floor (real fetches only)
        if fetcher is None:
            blocked, rem_sec = governor.is_backed_off(raw_url, now=ref_now)
            if blocked:
                next_at = (ref_now + timedelta(seconds=max(60, min(rem_sec, 1800)))).isoformat()
                last_status = "cooldown"
                last_target_row = _safe_store_upsert_target(
                    store,
                    tk,
                    last_status="cooldown",
                    last_checked_at=ref_now_iso,
                    next_check_at=next_at,
                )
                _safe_store_record_event(
                    store,
                    target_key=tk,
                    provider=source or adapter_name,
                    adapter=adapter_name,
                    event_type="cooldown",
                    detail=f"host backoff {rem_sec}s remaining",
                    created_at=ref_now_iso,
                )
                continue
            if adapter_name == "imgur_public":
                allowed_imgur, imgur_reason = governor.allow_imgur_request("low", now=ref_now)
                if not allowed_imgur:
                    next_at = (ref_now + timedelta(seconds=900)).isoformat()
                    last_status = "quota_skip"
                    last_target_row = _safe_store_upsert_target(
                        store,
                        tk,
                        last_status="quota_skip",
                        last_checked_at=ref_now_iso,
                        next_check_at=next_at,
                    )
                    _safe_store_record_event(
                        store,
                        target_key=tk,
                        provider=source or adapter_name,
                        adapter=adapter_name,
                        event_type="quota_skip",
                        detail=imgur_reason,
                        created_at=ref_now_iso,
                    )
                    continue

        if fetched_count > 0 and delay_seconds > 0:
            await asyncio.sleep(delay_seconds)
        fetched_count += 1

        t0_mono = time.monotonic()
        try:
            if fetcher is not None:
                raw_res = await fetcher(raw_url)
                fetch_result = _coerce_fetcher_result(raw_res, raw_url, ref_now)
            else:
                fetch_result = await fetch_creator_recent_items(
                    raw_url,
                    source=source,
                    etag=prev_etag,
                    last_modified=prev_lm,
                    known_channel_id=prev_channel_id,
                    known_feed_url=prev_feed_url,
                    last_known_page=prev_last_page,
                    x_authenticated=x_auth_enabled,
                    now=ref_now,
                )
        except Exception as exc:
            duration_ms = int((time.monotonic() - t0_mono) * 1000)
            logger.debug("Creator watch fetch failed for %s: %s", norm_url, exc)
            backoff_sec = governor.record_error(raw_url, now=ref_now) if fetcher is None else 0
            cadence = max(backoff_sec, _compute_next_cadence_seconds(tier_name, adapter_name, base_cadence=base_cadence))
            next_at = (ref_now + timedelta(seconds=cadence)).isoformat()
            last_status = "error"
            last_target_row = _safe_store_upsert_target(
                store,
                tk,
                kind="creator",
                url_or_id=raw_url,
                display_name=creator_name,
                source=source or adapter_name,
                enabled_at=enabled_at_raw or ref_now_iso,
                etag=prev_etag,
                last_modified=prev_lm,
                last_checked_at=ref_now_iso,
                next_check_at=next_at,
                error_streak=prev_streak + 1,
                last_error=str(exc)[:240],
                watermark_published_at=(target_row or {}).get("watermark_published_at"),
                avatar_url=avatar_url,
                adapter=adapter_name,
                tier=tier_name,
                is_nsfw=is_nsfw,
                last_status="error",
                cadence_seconds=cadence,
            )
            _safe_store_record_event(
                store,
                target_key=tk,
                provider=source or adapter_name,
                adapter=adapter_name,
                event_type="poll_err",
                duration_ms=duration_ms,
                detail=str(exc)[:240],
                created_at=ref_now_iso,
            )
            continue

        duration_ms = int((time.monotonic() - t0_mono) * 1000)
        eff_adapter = str(fetch_result.adapter or adapter_name or det_adapter)
        eff_tier = str(fetch_result.tier or tier_name or det_tier)
        eff_avatar = str(fetch_result.avatar_url or avatar_url or "").strip()
        eff_channel_id = str(fetch_result.resolved_channel_id or prev_channel_id or "").strip()
        eff_feed_url = str(fetch_result.resolved_feed_url or prev_feed_url or "").strip()
        eff_last_page = int(fetch_result.last_known_page) if fetch_result.last_known_page else prev_last_page
        http_status = int(getattr(fetch_result, "http_status", 200) or 0)

        if getattr(fetch_result, "auth_required", False):
            cadence = _compute_next_cadence_seconds("tier_c", eff_adapter, base_cadence=base_cadence)
            next_at = (ref_now + timedelta(seconds=cadence)).isoformat()
            last_status = "auth_required"
            last_target_row = _safe_store_upsert_target(
                store,
                tk,
                kind="creator",
                url_or_id=raw_url,
                display_name=creator_name,
                source=source or eff_adapter,
                enabled_at=enabled_at_raw or ref_now_iso,
                etag=fetch_result.etag or prev_etag,
                last_modified=fetch_result.last_modified or prev_lm,
                last_checked_at=ref_now_iso,
                next_check_at=next_at,
                error_streak=0,
                last_error="auth_required",
                avatar_url=eff_avatar,
                adapter=eff_adapter,
                tier=eff_tier,
                is_nsfw=is_nsfw,
                resolved_channel_id=eff_channel_id,
                resolved_feed_url=eff_feed_url,
                last_known_page=eff_last_page,
                last_status="auth_required",
                cadence_seconds=cadence,
            )
            _safe_store_record_event(
                store,
                target_key=tk,
                provider=source or eff_adapter,
                adapter=eff_adapter,
                event_type="auth_required",
                http_status=http_status or None,
                duration_ms=duration_ms,
                detail=str(getattr(fetch_result, "error_detail", "") or "login required")[:240],
                created_at=ref_now_iso,
            )
            continue

        if fetch_result.not_modified:
            if fetcher is None:
                governor.record_success(raw_url, status_code=304)
            new_304 = prev_304 + 1
            cadence = _compute_next_cadence_seconds(
                eff_tier, eff_adapter, consecutive_304=new_304, base_cadence=base_cadence
            )
            next_at = (ref_now + timedelta(seconds=cadence)).isoformat()
            last_status = "304"
            last_target_row = _safe_store_upsert_target(
                store,
                tk,
                kind="creator",
                url_or_id=raw_url,
                display_name=creator_name,
                source=source or eff_adapter,
                enabled_at=enabled_at_raw or ref_now_iso,
                etag=fetch_result.etag or prev_etag,
                last_modified=fetch_result.last_modified or prev_lm,
                last_checked_at=ref_now_iso,
                next_check_at=next_at,
                error_streak=0,
                last_error="",
                watermark_published_at=(target_row or {}).get("watermark_published_at"),
                avatar_url=eff_avatar,
                adapter=eff_adapter,
                tier=eff_tier,
                is_nsfw=is_nsfw,
                resolved_channel_id=eff_channel_id,
                resolved_feed_url=eff_feed_url,
                last_known_page=eff_last_page,
                consecutive_304=new_304,
                last_status="304",
                cadence_seconds=cadence,
            )
            _safe_store_record_event(
                store,
                target_key=tk,
                provider=source or eff_adapter,
                adapter=eff_adapter,
                event_type="poll_304",
                http_status=304,
                duration_ms=duration_ms,
                created_at=ref_now_iso,
            )
            continue

        if http_status >= 400:
            err_detail = str(getattr(fetch_result, "error_detail", "") or "").strip()
            is_yt_not_found = eff_adapter == "youtube_atom" and (
                http_status in (404, 410)
                or err_detail in ("channel_lookup_http_404", "channel_lookup_http_410")
            )
            new_streak = prev_streak + 1
            if is_yt_not_found:
                # 404/410 on YouTube is per-channel, NEVER host-wide (do not poison www.youtube.com circuit breaker).
                # Only count consecutive 404/410 failures toward channel_not_found.
                prev_err_code = str((target_row or {}).get("last_error") or "").strip().lower()
                prev_status_code = str((target_row or {}).get("last_status") or "").strip().lower()
                prev_was_not_found = (
                    prev_err_code in ("channel_lookup_http_404", "channel_lookup_http_410")
                    or prev_status_code == "channel_not_found"
                )
                new_streak = (prev_streak + 1) if prev_was_not_found else 1
                cadence = _youtube_not_found_backoff_seconds(new_streak)
                last_status = "channel_not_found" if new_streak >= 3 else "error"
                err_msg = (err_detail or f"channel_lookup_http_{http_status}")[:240]
                event_type = "channel_not_found" if new_streak >= 3 else "poll_err"
            else:
                if fetcher is None:
                    if getattr(fetch_result, "error_recorded", False):
                        _, backoff_sec = governor.is_backed_off(raw_url, now=ref_now)
                    else:
                        backoff_sec = governor.record_error(raw_url, status_code=http_status, now=ref_now)
                else:
                    backoff_sec = 0
                cadence = max(backoff_sec, _compute_next_cadence_seconds(eff_tier, eff_adapter, base_cadence=base_cadence))
                last_status = "error"
                err_msg = (err_detail or f"HTTP {http_status}")[:240]
                event_type = "poll_err"
            next_at = (ref_now + timedelta(seconds=cadence)).isoformat()
            last_target_row = _safe_store_upsert_target(
                store,
                tk,
                kind="creator",
                url_or_id=raw_url,
                display_name=creator_name,
                source=source or eff_adapter,
                enabled_at=enabled_at_raw or ref_now_iso,
                etag=prev_etag,
                last_modified=prev_lm,
                last_checked_at=ref_now_iso,
                next_check_at=next_at,
                error_streak=new_streak,
                last_error=err_msg,
                avatar_url=eff_avatar,
                adapter=eff_adapter,
                tier=eff_tier,
                is_nsfw=is_nsfw,
                last_status=last_status,
                cadence_seconds=cadence,
            )
            _safe_store_record_event(
                store,
                target_key=tk,
                provider=source or eff_adapter,
                adapter=eff_adapter,
                event_type=event_type,
                http_status=http_status,
                duration_ms=duration_ms,
                detail=err_msg,
                created_at=ref_now_iso,
            )
            continue

        if fetcher is None and http_status == 200:
            governor.record_success(raw_url, status_code=200)

        # Apply watch window PER SECTION (250 for catalog_entity so non-chronological grids are fully indexed)
        win_limit = _CATALOG_WATCH_WINDOW if eff_adapter == "catalog_entity" else _WATCH_WINDOW
        per_section_buckets: dict[str, list[WatchedContentItem]] = {}
        recent_items: list[WatchedContentItem] = []
        for it in fetch_result.items:
            sec_k = it.effective_section()
            bucket = per_section_buckets.setdefault(sec_k, [])
            if len(bucket) < win_limit:
                bucket.append(it)
                recent_items.append(it)
        is_catalog_truncated = eff_adapter == "catalog_entity" and any(
            len(b) >= _CATALOG_WATCH_WINDOW for b in per_section_buckets.values()
        )

        # Treat http_status == 0 (no not_modified and no items) as error/deferral, NEVER HTTP 200 / poll_ok!
        if not recent_items and http_status == 0:
            err_msg = str(getattr(fetch_result, "error_detail", "") or "empty_or_deferred_fetch")[:240]
            is_deferred = err_msg in ("deferred", "redirected_to_listing", "syndication_rate_limited")
            if fetcher is None and not is_deferred:
                if getattr(fetch_result, "error_recorded", False):
                    _, backoff_sec = governor.is_backed_off(raw_url, now=ref_now)
                else:
                    backoff_sec = governor.record_error(raw_url, status_code=None, now=ref_now)
            elif err_msg == "syndication_rate_limited":
                prev_err_msg = str((target_row or {}).get("last_error") or "").strip()
                prev_cadence = int((target_row or {}).get("cadence_seconds") or 0)
                _, syn_rem = (
                    governor.is_backed_off("https://syndication.twitter.com/", now=ref_now)
                    if fetcher is None
                    else (False, 0)
                )
                escalated = min(3600, max(900, prev_cadence * 2)) if prev_err_msg == "syndication_rate_limited" else 900
                backoff_sec = max(int(syn_rem or 0), escalated)
            else:
                backoff_sec = 0
            cadence = max(backoff_sec, _compute_next_cadence_seconds(eff_tier, eff_adapter, base_cadence=base_cadence))
            next_at = (ref_now + timedelta(seconds=cadence)).isoformat()
            last_status = "deferred" if is_deferred else "error"
            last_target_row = _safe_store_upsert_target(
                store,
                tk,
                kind="creator",
                url_or_id=raw_url,
                display_name=creator_name,
                source=source or eff_adapter,
                enabled_at=enabled_at_raw or ref_now_iso,
                etag=prev_etag,
                last_modified=prev_lm,
                last_checked_at=ref_now_iso,
                next_check_at=next_at,
                error_streak=prev_streak if is_deferred else (prev_streak + 1),
                last_error=err_msg,
                avatar_url=eff_avatar,
                adapter=eff_adapter,
                tier=eff_tier,
                is_nsfw=is_nsfw,
                resolved_channel_id=eff_channel_id,
                resolved_feed_url=eff_feed_url,
                last_known_page=eff_last_page,
                last_status=last_status,
                cadence_seconds=cadence,
            )
            _safe_store_record_event(
                store,
                target_key=tk,
                provider=source or eff_adapter,
                adapter=eff_adapter,
                event_type="deferred" if is_deferred else "poll_err",
                http_status=0,
                duration_ms=duration_ms,
                items_scanned=0,
                fresh_count=0,
                detail=err_msg,
                created_at=ref_now_iso,
            )
            logger.info(
                "[NOTIF-WATCH] target=%s adapter=%s action=%s http_status=0 detail=%s",
                creator_name,
                eff_adapter,
                last_status,
                err_msg,
            )
            continue

        if not recent_items:
            prev_status = str((target_row or {}).get("last_status") or "").strip().lower()
            prev_cadence = int((target_row or {}).get("cadence_seconds") or 0)
            prev_seen_total = _safe_store_count_seen(store, tk)
            if prev_status == "empty" or (prev_status == "ok" and prev_seen_total == 0):
                cadence = min(3600, max(900, prev_cadence * 2)) if prev_status == "empty" else 900
                last_status = "empty"
            else:
                cadence = _compute_next_cadence_seconds(eff_tier, eff_adapter, base_cadence=base_cadence)
                last_status = "ok"
            next_at = (ref_now + timedelta(seconds=cadence)).isoformat()
            last_target_row = _safe_store_upsert_target(
                store,
                tk,
                kind="creator",
                url_or_id=raw_url,
                display_name=creator_name,
                source=source or eff_adapter,
                enabled_at=enabled_at_raw or ref_now_iso,
                etag=fetch_result.etag or prev_etag,
                last_modified=fetch_result.last_modified or prev_lm,
                last_checked_at=ref_now_iso,
                next_check_at=next_at,
                error_streak=0,
                last_error="",
                avatar_url=eff_avatar,
                adapter=eff_adapter,
                tier=eff_tier,
                is_nsfw=is_nsfw,
                resolved_channel_id=eff_channel_id,
                resolved_feed_url=eff_feed_url,
                last_known_page=eff_last_page,
                consecutive_304=0,
                last_status=last_status,
                cadence_seconds=cadence,
            )
            _safe_store_record_event(
                store,
                target_key=tk,
                provider=source or eff_adapter,
                adapter=eff_adapter,
                event_type="poll_ok",
                http_status=http_status or 200,
                duration_ms=duration_ms,
                items_scanned=0,
                fresh_count=0,
                detail="empty channel" if last_status == "empty" else "",
                created_at=ref_now_iso,
            )
            continue

        # If a YouTube target just resolved its UC... channel_id for the first time,
        # merge any existing duplicate BEFORE evaluating fresh_items so seen_items are unified
        # and stale sibling rows cannot trigger duplicate alerts or be re-inserted in this cycle.
        if eff_adapter == "youtube_atom" and eff_channel_id:
            if not prev_channel_id and store is not None and hasattr(store, "deduplicate_youtube_watch_targets"):
                try:
                    existing_peer = (
                        store.find_youtube_target_by_channel_id(eff_channel_id)
                        if hasattr(store, "find_youtube_target_by_channel_id")
                        else None
                    )
                    if existing_peer is not None and str(existing_peer.get("target_key") or "") != tk:
                        # Record channel_id on this row first so Union-Find links both rows together
                        _safe_store_upsert_target(
                            store,
                            tk,
                            kind="creator",
                            url_or_id=raw_url,
                            display_name=creator_name,
                            source=source or eff_adapter,
                            adapter=eff_adapter,
                            resolved_channel_id=eff_channel_id,
                        )
                        store.deduplicate_youtube_watch_targets()
                        survivor = store.find_youtube_target_by_channel_id(eff_channel_id)
                        if survivor is not None:
                            old_tk = tk
                            peer_tk = str(existing_peer.get("target_key") or "")
                            tk = str(survivor.get("target_key") or tk)
                            if old_tk != tk:
                                removed_or_merged_keys.add(old_tk)
                            if peer_tk and peer_tk != tk:
                                removed_or_merged_keys.add(peer_tk)
                            target_row = survivor
                            prev_etag = str(survivor.get("etag") or prev_etag)
                            prev_lm = str(survivor.get("last_modified") or prev_lm)
                            prev_head_anchors = dict(survivor.get("head_anchors") or prev_head_anchors)
                            prev_max_nid = dict(survivor.get("max_numeric_id") or prev_max_nid)
                            prev_pending = dict(survivor.get("pending_candidates") or prev_pending)
                            enabled_at_raw = str(survivor.get("enabled_at") or enabled_at_raw)
                            enabled_at_dt = parse_published_at(enabled_at_raw) if enabled_at_raw else enabled_at_dt
                            raw_url = str(survivor.get("url_or_id") or raw_url)
                            norm_url = _normalize_url(raw_url)
                except Exception as exc:
                    logger.debug("Pre-eval YouTube dedup skipped for %s: %s", creator_name, exc)
            resolved_cids_this_cycle.add(eff_channel_id)

        # Gather section-scoped seen IDs.
        # Do NOT resurrect legacy JSON creatorWatchBaselines for targets already managed in SQLite v2!
        sqlite_has_target = target_row is not None
        sqlite_total_seen = _safe_store_count_seen(store, tk) + _safe_store_count_seen(store, norm_url)
        use_legacy_json = (not sqlite_has_target) and (sqlite_total_seen == 0)
        previous_ids = _decode_baseline_ids(baselines.get(norm_url, "")) if use_legacy_json else []
        legacy_seen_set = set(previous_ids)
        active_sections = {it.effective_section() for it in recent_items}
        seen_ids_by_section: dict[str, set[str]] = {}
        section_seen_counts: dict[str, int] = {}
        for sec in active_sections:
            sec_seen = _safe_store_get_seen_ids(store, tk, section=sec)
            sec_seen |= _safe_store_get_seen_ids(store, norm_url, section=sec)
            if use_legacy_json:
                sec_seen |= legacy_seen_set
            seen_ids_by_section[sec] = sec_seen
            section_seen_counts[sec] = max(
                _safe_store_count_seen(store, tk, section=sec) + _safe_store_count_seen(store, norm_url, section=sec),
                len(sec_seen),
            )

        # One-time silent, scoped, transactional re-seed (reseed_v5_done per target_key in SQLite)
        # Only triggers on HTTP 200 with >= 1 valid item and never resurrects legacy JSON baselines.
        reseed_meta_key = f"reseed_v5_done:{tk}"
        has_get_meta = store is not None and hasattr(store, "get_meta")
        reseed_done = bool(has_get_meta and store.get_meta(reseed_meta_key))
        sort_marker_key = f"{norm_url}#sort_latest_v2"
        had_any_history = (norm_url in baselines and use_legacy_json) or any(c > 0 for c in section_seen_counts.values())
        # One-time silent cleanup of spurious random 8-digit max_numeric_id on catalog_entity targets
        if (
            eff_adapter == "catalog_entity"
            and store is not None
            and hasattr(store, "get_meta")
            and hasattr(store, "set_meta")
            and not store.get_meta("cleanup_catalog_monotonic_v1")
        ):
            try:
                if hasattr(store, "list_targets"):
                    for c_row in store.list_targets(kind="creator"):
                        if str(c_row.get("adapter") or "") == "catalog_entity" and c_row.get("max_numeric_id"):
                            _safe_store_upsert_target(
                                store,
                                str(c_row.get("target_key") or ""),
                                max_numeric_id={},
                            )
                store.set_meta("cleanup_catalog_monotonic_v1", ref_now_iso)
            except Exception as exc:
                logger.debug("cleanup_catalog_monotonic_v1 skipped: %s", exc)
        if eff_adapter == "catalog_entity":
            prev_max_nid = {}

        # Guard first-time upgrade to /recent/ on existing catalog_entity targets against backfill bursts
        recent_upgrade_reseed = (
            eff_adapter == "catalog_entity"
            and sqlite_has_target
            and not prev_feed_url
            and "/recent" in eff_feed_url.lower()
            and "/recent" not in raw_url.lower()
            and http_status == 200
            and len(recent_items) >= 1
        )
        if recent_upgrade_reseed:
            logger.info("[NOTIF-WATCH] target=%s action=reseed_recent reason=catalog_recent_feed_resolved", creator_name)

        force_reseed = (
            eff_adapter == "generic_portal"
            and http_status == 200
            and len(recent_items) >= 1
            and had_any_history
            and not prev_head_anchors
            and not reseed_done
            and (sort_marker_key not in baselines or not sqlite_has_target)
        ) or recent_upgrade_reseed
        if force_reseed and not recent_upgrade_reseed:
            logger.info("[NOTIF-WATCH] target=%s action=reseed_v5 reason=sort_mode_upgraded_to_latest", creator_name)

        # Pre-evaluation CDN HEAD Last-Modified probe for unseen catalog_entity candidates (non-first-scan only)
        has_prior_seen = any(bool(s) for s in seen_ids_by_section.values()) or any(c > 0 for c in section_seen_counts.values())
        if eff_adapter == "catalog_entity" and fetcher is None and has_prior_seen and not force_reseed:
            unseen_candidates = [
                it
                for it in recent_items
                if str(it.item_id).strip() not in seen_ids_by_section.get(it.effective_section(), set())
                and (it.published_at is None or str(it.date_precision or "").lower() not in ("exact", "day", "rss", "api"))
                and bool(it.thumbnail_url)
            ]
            if unseen_candidates:
                try:
                    probed = await probe_thumbnail_last_modified(
                        unseen_candidates,
                        entity_url=eff_feed_url or raw_url,
                        now=ref_now,
                        max_checks=8,
                    )
                    probed_by_key = {
                        (it.effective_section(), str(it.item_id).strip()): it
                        for it in probed
                    }
                    recent_items = [
                        probed_by_key.get((it.effective_section(), str(it.item_id).strip()), it)
                        for it in recent_items
                    ]
                except Exception as exc:
                    logger.debug("Catalog CDN HEAD Last-Modified probe skipped for %s: %s", creator_name, exc)

        report = evaluate_target_changes(
            recent_items,
            seen_ids_by_section=seen_ids_by_section,
            section_seen_counts=section_seen_counts,
            section_orders=getattr(fetch_result, "section_orders", None) or None,
            previous_head_anchors=prev_head_anchors,
            previous_max_numeric_id=prev_max_nid,
            previous_pending_candidates=prev_pending,
            watched_sections=watched_sections or None,
            enabled_at=enabled_at_dt,
            now=ref_now,
            force_first_scan=force_reseed,
            max_age_exact=timedelta(days=14) if eff_adapter == "catalog_entity" else timedelta(hours=24),
            allow_monotonic_id=(eff_adapter != "catalog_entity"),
            is_truncated=is_catalog_truncated,
        )

        if eff_adapter == "generic_portal" and use_legacy_json:
            baselines[sort_marker_key] = "1"
            baselines_dirty = True

        fresh_items = report.fresh_items
        total_fresh_count += len(fresh_items)

        logger.info(
            "[NOTIF-WATCH] target=%s adapter=%s first_scan=%s reseed=%s items=%d fresh=%d fast_recheck=%s drift=%s",
            creator_name,
            eff_adapter,
            report.is_first_scan,
            force_reseed,
            len(recent_items),
            len(fresh_items),
            report.needs_fast_recheck,
            report.drift_guard_triggered,
        )

        # Persist confirmed seen items into SQLite (transactional for reseed_v5_done)
        if force_reseed and store is not None and hasattr(store, "commit_reseed_v5_atomic"):
            try:
                store.commit_reseed_v5_atomic(tk, report.items_to_mark_seen)
            except Exception as exc:
                logger.debug("Store commit_reseed_v5_atomic skipped for %s: %s", tk, exc)
                _safe_store_mark_seen_batch(store, tk, report.items_to_mark_seen)
        else:
            _safe_store_mark_seen_batch(store, tk, report.items_to_mark_seen)
            if (
                http_status == 200
                and len(recent_items) >= 1
                and report.is_first_scan
                and store is not None
                and hasattr(store, "set_meta")
            ):
                try:
                    store.set_meta(reseed_meta_key, ref_now_iso)
                except Exception:
                    pass
        if _safe_store_count_seen(store, tk) > 2200 and hasattr(store, "prune_seen_items"):
            try:
                store.prune_seen_items(tk, max_per_section=2000)
            except Exception:
                pass

        # Maintain legacy baselines map ONLY for legacy non-SQLite targets
        if use_legacy_json:
            confirmed_ids = [row[0] for row in report.items_to_mark_seen if row and row[0]]
            if confirmed_ids:
                merged = list(dict.fromkeys(confirmed_ids + previous_ids))[:_BASELINE_LIMIT]
                baselines[norm_url] = json.dumps(merged)
                baselines_dirty = True

        latest_pub = max(
            (item.published_at for item in recent_items if item.published_at is not None),
            default=None,
        )
        prev_wm = (target_row or {}).get("watermark_published_at")
        wm_iso = latest_pub.isoformat() if latest_pub is not None else prev_wm
        cadence = _compute_next_cadence_seconds(
            eff_tier,
            eff_adapter,
            consecutive_304=0,
            got_new_item=bool(fresh_items),
            needs_fast_recheck=report.needs_fast_recheck,
            base_cadence=base_cadence,
        )
        next_at = (ref_now + timedelta(seconds=cadence)).isoformat()
        if report.is_first_scan:
            event_type = "baseline_seeded"
            last_status = "seeded"
        elif report.drift_guard_triggered:
            event_type = "drift_guard"
            last_status = "drift_guard"
        elif fresh_items:
            event_type = "new_item"
            last_status = "ok"
        elif report.needs_fast_recheck:
            event_type = "candidate_pending"
            last_status = "pending_confirm"
        else:
            event_type = "poll_ok"
            last_status = "ok"

        last_target_row = _safe_store_upsert_target(
            store,
            tk,
            kind="creator",
            url_or_id=raw_url,
            display_name=creator_name,
            source=source or eff_adapter,
            enabled_at=enabled_at_raw or ref_now_iso,
            etag=fetch_result.etag or prev_etag,
            last_modified=fetch_result.last_modified or prev_lm,
            last_checked_at=ref_now_iso,
            next_check_at=next_at,
            error_streak=0,
            last_error="",
            watermark_published_at=wm_iso,
            avatar_url=eff_avatar,
            adapter=eff_adapter,
            tier=eff_tier,
            is_nsfw=is_nsfw,
            resolved_channel_id=eff_channel_id,
            resolved_feed_url=eff_feed_url,
            last_known_page=eff_last_page,
            head_anchors=report.updated_head_anchors,
            max_numeric_id=report.updated_max_numeric_id,
            pending_candidates=report.updated_pending_candidates,
            consecutive_304=0,
            cadence_seconds=cadence,
            last_new_item_at=ref_now_iso if fresh_items else (target_row or {}).get("last_new_item_at"),
            last_status=last_status,
        )
        _safe_store_record_event(
            store,
            target_key=tk,
            provider=source or eff_adapter,
            adapter=eff_adapter,
            event_type=event_type,
            http_status=http_status or 200,
            duration_ms=duration_ms,
            items_scanned=len(recent_items),
            fresh_count=len(fresh_items),
            detail=(
                "drift guard held alerts"
                if report.drift_guard_triggered
                else ("pending 2-scan confirmation" if report.needs_fast_recheck and not fresh_items else "")
            ),
            created_at=ref_now_iso,
        )

        if not fresh_items:
            continue

        # Upgrade day/unknown precision to exact timestamps ONLY for confirmed fresh items before notifying
        if fetcher is None and any(
            it.url.startswith("https://")
            and (it.published_at is None or it.date_precision == "day")
            for it in fresh_items
        ):
            try:
                fresh_items = await verify_unknown_candidate_dates(
                    fresh_items,
                    client=None,
                    now=ref_now,
                    max_checks=min(len(fresh_items), 3),
                    upgrade_day_precision=True,
                )
            except Exception as exc:
                logger.debug("Fresh item date upgrade skipped for %s: %s", creator_name, exc)

        # Group fresh items by contentKind so videos and albums produce crisp typed notifications
        by_kind: dict[str, list[WatchedContentItem]] = {}
        for item in fresh_items:
            k = str(item.kind or "item").strip().lower() or "item"
            by_kind.setdefault(k, []).append(item)

        for content_kind, group_items in by_kind.items():
            lead = group_items[0]
            count = len(group_items)
            if count == 1:
                msg = _format_single_item_message(content_kind, lead, is_pt=is_pt)
            elif content_kind == "item":
                msg = f"{count} novos itens publicados." if is_pt else f"Posted {count} new items."
            else:
                msg = format_digest_message(content_kind, count, lead.title, language)

            grouped_dicts: list[dict[str, str]] = []
            for gi in group_items[:10]:
                gd: dict[str, str] = {
                    "id": str(gi.item_id),
                    "title": str(gi.title or ""),
                    "url": str(gi.url or raw_url),
                    "kind": content_kind,
                }
                if gi.thumbnail_url:
                    gd["thumbnailUrl"] = gi.thumbnail_url
                if gi.published_at is not None:
                    gd["publishedAt"] = gi.published_at.isoformat()
                    gi_prec = str(getattr(gi, "date_precision", "") or "").strip()
                    if gi_prec:
                        gd["publishedAtPrecision"] = gi_prec
                grouped_dicts.append(gd)

            notif_payload: dict[str, Any] = {
                "title": creator_name,
                "message": msg,
                "category": "creator",
                "type": "info",
                "linkViewId": "profile-hub",
                "creatorUrl": raw_url,
                "creatorName": creator_name,
                "sourceId": source or eff_adapter,
                "contentKind": content_kind,
                "itemCount": count,
                "groupedItems": grouped_dicts,
                "isNsfw": is_nsfw,
            }
            if eff_avatar:
                notif_payload["creatorAvatarUrl"] = eff_avatar
            if lead.title:
                notif_payload["itemTitle"] = lead.title
            if isinstance(lead.media_count, int) and lead.media_count > 0:
                notif_payload["mediaCount"] = lead.media_count
            if lead.quality_badge:
                notif_payload["qualityBadge"] = lead.quality_badge
            if lead.url:
                notif_payload["watchUrl"] = lead.url
            if lead.thumbnail_url:
                notif_payload["thumbnailUrl"] = lead.thumbnail_url
            if lead.published_at is not None:
                notif_payload["publishedAt"] = lead.published_at.isoformat()
                lead_prec = str(getattr(lead, "date_precision", "") or "").strip()
                if lead_prec:
                    notif_payload["publishedAtPrecision"] = lead_prec

            await service.publish_notification(notif_payload)
            notified_count += 1

    if baselines_dirty:
        service.update_poller_state(creatorWatchBaselines=baselines)

    if return_details:
        return {
            "ok": last_status not in ("error", "channel_not_found"),
            "target": last_target_row,
            "freshCount": total_fresh_count,
            "notifiedCount": notified_count,
            "status": last_status,
            "durationMs": int((time.monotonic() - started_all_mono) * 1000),
        }
    return notified_count


def _resolve_watch_cadence_seconds(cfg: dict[str, Any]) -> int:
    raw = cfg.get("watchCadenceSeconds")
    if isinstance(raw, (int, float)) and raw > 0:
        return max(_MIN_WATCH_CADENCE_SECONDS, min(_MAX_WATCH_CADENCE_SECONDS, int(raw)))
    legacy_min = cfg.get("creatorWatchIntervalMinutes")
    if isinstance(legacy_min, (int, float)) and legacy_min > 0:
        return max(_MIN_WATCH_CADENCE_SECONDS, min(_MAX_WATCH_CADENCE_SECONDS, int(legacy_min) * 60))
    return _DEFAULT_WATCH_CADENCE_SECONDS


def _build_podcast_provider(service: NotificationsService) -> Any:
    try:
        from .music_library import MusicLibrary
        from .music_notifications_poller import _resolve_music_db_path
        from .music_sources.podcast_rss import PodcastRssCatalogProvider

        music_dir = service.data_dir / "music"
        db_path = _resolve_music_db_path(music_dir) or (music_dir / "catalogue.sqlite3")
        return PodcastRssCatalogProvider(lambda: MusicLibrary(db_path), seed_defaults=False)
    except Exception as exc:
        logger.debug("PodcastRssCatalogProvider init skipped: %s", exc)
        return None


class NotificationsScheduler:
    """Lifecycle-managed asyncio background scheduler running on dedicated imagex-bg-loop."""

    def __init__(self, service: NotificationsService, current_version: str):
        self.service = service
        self.current_version = current_version
        self._state_lock = threading.Lock()
        self._tasks: list[asyncio.Task[Any]] = []
        self._creator_inner_task: asyncio.Task[Any] | None = None
        self._stop_event: asyncio.Event | None = None
        self._wakeup_event: asyncio.Event | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._started: bool = False
        self._stopping: bool = False
        self._safety_epoch: int = 0
        self._start_epoch: int = 0
        self._start_future: Any = None
        self._start_loop: asyncio.AbstractEventLoop | None = None

    def trigger_wakeup(self, _reason: str = "") -> None:
        """Thread-safe wakeup signal so enabling a bell triggers an immediate check."""
        with self._state_lock:
            loop = self._loop
            ev = self._wakeup_event
        if loop is not None and not loop.is_closed() and ev is not None:
            try:
                loop.call_soon_threadsafe(ev.set)
            except RuntimeError:
                pass

    def cancel_creator_watch_on_safe_mode(self) -> None:
        """Abort any in-flight creator watch cycle on bg_loop when Safe Mode is enabled."""
        with self._state_lock:
            self._safety_epoch += 1
            epoch = self._safety_epoch
            loop = self._loop
        if loop is not None and not loop.is_closed():
            def _cancel_on_bg(expected_epoch: int = epoch) -> None:
                with self._state_lock:
                    if expected_epoch != self._safety_epoch:
                        return
                    inner = self._creator_inner_task
                if inner is not None and not inner.done():
                    inner.cancel()

            try:
                loop.call_soon_threadsafe(_cancel_on_bg)
            except RuntimeError:
                pass

    def start(self) -> None:
        with self._state_lock:
            if self._started:
                return
            self._started = True
            self._stopping = False
            self._start_epoch += 1
            start_epoch = self._start_epoch

        try:
            self.service.ensure_welcome_announcement_notice()
        except Exception as exc:
            logger.debug("Welcome notice failed: %s", exc)
        if hasattr(self.service, "register_wakeup_callback"):
            try:
                self.service.register_wakeup_callback(self.trigger_wakeup)
            except Exception as exc:
                logger.debug("Wakeup callback registration skipped: %s", exc)

        try:
            from .event_loop_watchdog import get_event_loop_watchdog
            from .runtime_lanes import start_background_event_loop

            bg_loop = start_background_event_loop()
            wd = get_event_loop_watchdog()
            if wd is not None:
                wd.register_loop("bg", bg_loop)
            fut = asyncio.run_coroutine_threadsafe(
                self._start_on_bg_loop(start_epoch), bg_loop
            )
        except Exception:
            with self._state_lock:
                if self._start_epoch == start_epoch:
                    self._started = False
            raise

        def _on_start_done(done_fut: Any) -> None:
            try:
                exc = done_fut.exception()
            except Exception:
                return
            if exc is not None:
                logger.warning("NotificationsScheduler bg start failed: %s", exc)

        fut.add_done_callback(_on_start_done)
        with self._state_lock:
            if self._start_epoch == start_epoch:
                self._start_future = fut
                self._start_loop = bg_loop

    async def _supervise_creator_watch(self) -> None:
        """Run creator watch loop; if cancelled by Safe Mode epoch bump, stay alive for later unlock."""
        stop_ev = self._stop_event
        while stop_ev is not None and not stop_ev.is_set():
            inner = asyncio.create_task(self._run_creator_watch(), name="imagex-notif-creators-inner")
            with self._state_lock:
                self._creator_inner_task = inner
            try:
                await inner
                return
            except asyncio.CancelledError:
                if stop_ev.is_set() or self._stop_event is not stop_ev:
                    if not inner.done():
                        inner.cancel()
                    raise
                # Cancelled due to Safe Mode activation: yield briefly and resume sleeping loop.
                if await self._sleep_or_wake(2.0):
                    return
            finally:
                with self._state_lock:
                    if self._creator_inner_task is inner:
                        self._creator_inner_task = None

    async def _start_on_bg_loop(self, expected_epoch: int | None = None) -> None:
        loop = asyncio.get_running_loop()
        with self._state_lock:
            if self._stopping or (expected_epoch is not None and expected_epoch != self._start_epoch):
                return
            self._loop = loop
            self._stop_event = asyncio.Event()
            self._wakeup_event = asyncio.Event()
            tasks = [
                asyncio.create_task(self._run_announcements_and_updates(), name="imagex-notif-meta"),
                asyncio.create_task(self._supervise_creator_watch(), name="imagex-notif-creators"),
            ]
            if poll_music_watches is not None:
                tasks.append(
                    asyncio.create_task(self._run_music_watch(), name="imagex-notif-music")
                )
            self._tasks = tasks

    async def _stop_on_bg_loop(self) -> None:
        with self._state_lock:
            stop_event = self._stop_event
            wakeup_event = self._wakeup_event
            tasks = list(self._tasks)
            inner = self._creator_inner_task
            self._tasks = []
            self._creator_inner_task = None

        if stop_event is not None:
            stop_event.set()
        if wakeup_event is not None:
            wakeup_event.set()
        if inner is not None and not inner.done():
            inner.cancel()
        for task in tasks:
            if not task.done():
                task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

        with self._state_lock:
            self._loop = None
            self._stop_event = None
            self._wakeup_event = None
            self._started = False
            self._start_future = None
            self._start_loop = None

    async def stop(self) -> None:
        from .event_loop_watchdog import get_event_loop_watchdog

        with self._state_lock:
            self._stopping = True
            self._start_epoch += 1
            start_fut = self._start_future
            target_loop = self._loop or self._start_loop
            was_started = self._started
            self._start_future = None
            self._start_loop = None

        if start_fut is not None and not start_fut.done():
            try:
                await asyncio.wait_for(asyncio.wrap_future(start_fut), timeout=2.0)
            except (TimeoutError, asyncio.TimeoutError, asyncio.CancelledError, Exception):
                try:
                    start_fut.cancel()
                except Exception:
                    pass

        with self._state_lock:
            if target_loop is None:
                target_loop = self._loop

        current_loop = asyncio.get_running_loop()
        if target_loop is not None and target_loop is not current_loop:
            if not target_loop.is_closed():
                try:
                    stop_fut = asyncio.run_coroutine_threadsafe(
                        self._stop_on_bg_loop(), target_loop
                    )
                    await asyncio.wait_for(asyncio.wrap_future(stop_fut), timeout=5.0)
                except (TimeoutError, asyncio.TimeoutError, RuntimeError):
                    pass
        elif was_started:
            await self._stop_on_bg_loop()

        with self._state_lock:
            self._started = False
            self._loop = None
            self._stop_event = None
            self._wakeup_event = None

        wd = get_event_loop_watchdog()
        if wd is not None:
            wd.unregister_loop("bg")

    async def _sleep_or_stop(self, seconds: float) -> bool:
        stop_ev = self._stop_event
        if stop_ev is None:
            return True
        try:
            await asyncio.wait_for(stop_ev.wait(), timeout=max(1.0, seconds))
            return True
        except asyncio.TimeoutError:
            return False

    async def _sleep_or_wake(self, seconds: float) -> bool:
        """Sleep up to `seconds`, returning True if stopped, False if timed out or woken."""
        stop_ev = self._stop_event
        wake_ev = self._wakeup_event
        if stop_ev is None or wake_ev is None:
            return True
        stop_wait = asyncio.create_task(stop_ev.wait())
        wake_wait = asyncio.create_task(wake_ev.wait())
        try:
            done, pending = await asyncio.wait(
                {stop_wait, wake_wait},
                timeout=max(1.0, seconds),
                return_when=asyncio.FIRST_COMPLETED,
            )
            for task in pending:
                task.cancel()
            if pending:
                await asyncio.gather(*pending, return_exceptions=True)
        except asyncio.CancelledError:
            stop_wait.cancel()
            wake_wait.cancel()
            raise
        if stop_ev.is_set():
            return True
        if wake_ev.is_set():
            wake_ev.clear()
        return False


    async def _run_announcements_and_updates(self) -> None:
        if await self._sleep_or_stop(_STARTUP_DELAY_SECONDS):
            return
        try:
            self.service.ensure_welcome_announcement_notice()
        except Exception as exc:
            logger.debug("Welcome notice failed: %s", exc)

        stop_ev = self._stop_event
        if stop_ev is None or stop_ev.is_set():
            return
        while not stop_ev.is_set():
            try:
                await poll_announcements(self.service, self.current_version)
            except Exception as exc:
                logger.debug("Announcements loop error: %s", exc)
            try:
                await poll_app_updates(self.service, self.current_version)
            except Exception as exc:
                logger.debug("Updates loop error: %s", exc)
            if await self._sleep_or_stop(min(_ANNOUNCEMENTS_INTERVAL_SECONDS, _UPDATES_INTERVAL_SECONDS)):
                return

    def _compute_creator_sleep_seconds(self, cfg: dict[str, Any]) -> float:
        base_seconds = float(_resolve_watch_cadence_seconds(cfg))
        fallback = max(15.0, min(300.0, base_seconds * random.uniform(0.9, 1.1)))
        if not cfg.get("creatorWatchEnabled", False):
            return fallback
        store = getattr(self.service, "store", None)
        if store is None or not hasattr(store, "list_targets"):
            return fallback
        try:
            targets = store.list_targets(kind="creator")
        except Exception:
            return fallback
        muted_set = {_normalize_url(u) for u in (cfg.get("mutedCreators") or []) if u}
        safe_locked = _is_safe_mode_locked()
        now = datetime.now(timezone.utc)
        earliest_delta: float | None = None
        for trow in targets:
            if bool(trow.get("paused")):
                continue
            raw_url = str(trow.get("url_or_id") or "").strip()
            norm_u = _normalize_url(raw_url)
            if not norm_u or norm_u in muted_set:
                continue
            if safe_locked and bool(trow.get("is_nsfw")):
                continue
            raw_next = str(trow.get("next_check_at") or "").strip()
            if not raw_next:
                # Eligible target without schedule -> check soon, never spin when muted/NSFW/disabled
                return max(15.0, min(fallback, 60.0))
            dt = parse_published_at(raw_next)
            if dt is None:
                continue
            delta = (dt - now).total_seconds()
            if delta <= 0:
                # Avoid 15s tight spin if a target failed/deferred/empty/orphaned and remained overdue
                if str(trow.get("last_status") or "") in (
                    "error",
                    "channel_not_found",
                    "deferred",
                    "cooldown",
                    "quota_skip",
                    "auth_required",
                    "empty",
                    "orphaned",
                ):
                    continue
                delta = 60.0
            if earliest_delta is None or delta < earliest_delta:
                earliest_delta = delta
        if earliest_delta is None:
            return fallback
        return max(15.0, min(300.0, earliest_delta))

    async def _run_creator_watch(self) -> None:
        stop_ev = self._stop_event
        if stop_ev is None or stop_ev.is_set():
            return
        if await self._sleep_or_wake(_STARTUP_DELAY_SECONDS + 3.0):
            return
        while not stop_ev.is_set():
            cfg = self.service.get_config(safe_mode_enabled=False)
            if cfg.get("creatorWatchEnabled", False):
                try:
                    await poll_creator_watch(self.service, due_only=True)
                except Exception as exc:
                    logger.debug("Creator watch loop error: %s", exc)
            sleep_seconds = self._compute_creator_sleep_seconds(cfg)
            if await self._sleep_or_wake(sleep_seconds):
                return

    async def _run_music_watch(self) -> None:
        if poll_music_watches is None:
            return
        stop_ev = self._stop_event
        if stop_ev is None or stop_ev.is_set():
            return
        if await self._sleep_or_wake(_STARTUP_DELAY_SECONDS + 8.0):
            return
        podcast_provider = _build_podcast_provider(self.service)
        while not stop_ev.is_set():
            cfg = self.service.get_config(safe_mode_enabled=False)
            if cfg.get("musicPodcastsEnabled", False) or cfg.get("musicReleasesEnabled", False):
                try:
                    await poll_music_watches(
                        self.service,
                        refresh_feeds=True,
                        podcast_provider=podcast_provider,
                    )
                except Exception as exc:
                    logger.debug("Music watch loop error: %s", exc)
            if await self._sleep_or_wake(1800.0):
                return
