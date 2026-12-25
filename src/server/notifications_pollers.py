"""Background pollers for Developer Announcements, App Updates, and HTTP-only Creator Watch."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import json
import logging
import os
import random
from typing import Any, Awaitable, Callable
from urllib.parse import urlsplit

import httpx

from src.updater.updater import check_for_updates, get_repo_name, parse_version
from .connector_registry import find_connector_for_url, native_adapter_for_url
from .content_safety_service import get_content_safety_service
from .creator_watch_adapters import (
    CreatorFetchResult,
    WatchedContentItem,
    fetch_creator_recent_items,
    filter_fresh_new_items,
    is_adapter_supported_url,
    parse_published_at,
)
from .integrated_sources_service import _BUILTIN_PLATFORMS
from .notifications_service import NotificationsService
from .profile_favorites_service import load_favorite_profiles
from .profile_hub_recent import read_recent_profile, recent_source
from .timeline_search_providers import list_search_providers

try:
    from .music_notifications_poller import poll_music_watches
except Exception:  # pragma: no cover - optional music subsystem
    poll_music_watches = None  # type: ignore[assignment]

logger = logging.getLogger("imagex_notifications")

_ANNOUNCEMENTS_INTERVAL_SECONDS = 6 * 3600
_UPDATES_INTERVAL_SECONDS = 6 * 3600
_STARTUP_DELAY_SECONDS = 5.0
_DEFAULT_WATCH_CADENCE_SECONDS = 120
_MIN_WATCH_CADENCE_SECONDS = 60
_MAX_WATCH_CADENCE_SECONDS = 1800


def get_announcements_url() -> str:
    """Return the static public announcements.json URL (env-overridable for local tests)."""
    override = (os.environ.get("IMAGEX_ANNOUNCEMENTS_URL") or "").strip()
    if override:
        return override
    repo = get_repo_name()
    return f"https://raw.githubusercontent.com/{repo}/main/announcements.json"


def _normalize_url(url: str) -> str:
    value = (url or "").strip()
    parts = urlsplit(value)
    if parts.scheme in ("http", "https") and parts.netloc:
        return f"{parts.scheme}://{parts.netloc.lower()}{parts.path.rstrip('/')}" + (
            f"?{parts.query}" if parts.query else ""
        )
    return value.rstrip("/")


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


def _safe_store_count_seen(store: Any, target_key: str) -> int:
    if store is None or not hasattr(store, "count_seen"):
        return 0
    try:
        return int(store.count_seen(target_key) or 0)
    except Exception:
        return 0


def _safe_store_has_seen(store: Any, target_key: str, item_id: str) -> bool:
    if store is None or not hasattr(store, "has_seen"):
        return False
    try:
        return bool(store.has_seen(target_key, item_id))
    except Exception:
        return False


def _safe_store_mark_seen_batch(store: Any, target_key: str, items: list[WatchedContentItem]) -> None:
    if store is None or not hasattr(store, "mark_seen_batch") or not items:
        return
    batch = [
        (item.item_id, item.published_at.isoformat() if item.published_at is not None else None)
        for item in items
        if item.item_id
    ]
    if not batch:
        return
    try:
        store.mark_seen_batch(target_key, batch)
    except Exception as exc:
        logger.debug("Store mark_seen_batch skipped for %s: %s", target_key, exc)


def _safe_store_upsert_target(
    store: Any,
    *,
    target_key: str,
    url_or_id: str,
    display_name: str,
    source: str,
    enabled_at: str,
    etag: str,
    last_modified: str,
    last_checked_at: str,
    error_streak: int = 0,
    last_error: str = "",
    watermark_published_at: str | None = None,
) -> None:
    if store is None or not hasattr(store, "upsert_target"):
        return
    try:
        store.upsert_target(
            target_key=target_key,
            kind="creator",
            url_or_id=url_or_id,
            display_name=display_name,
            source=source,
            enabled_at=enabled_at,
            etag=etag,
            last_modified=last_modified,
            last_checked_at=last_checked_at,
            error_streak=error_streak,
            last_error=last_error,
            watermark_published_at=watermark_published_at,
        )
    except Exception as exc:
        logger.debug("Store upsert_target skipped for %s: %s", target_key, exc)


async def poll_creator_watch(
    service: NotificationsService,
    fetcher: Callable[[str], Awaitable[Any]] | None = None,
    *,
    delay_seconds: float = 0.5,
    now: datetime | None = None,
) -> int:
    """Check eligible favorited HTTP creators sequentially with strict freshness gating."""
    cfg = service.get_config(safe_mode_enabled=False)
    if not cfg.get("creatorWatchEnabled", False):
        return 0

    ref_now = now if now is not None else datetime.now(timezone.utc)
    if ref_now.tzinfo is None:
        ref_now = ref_now.replace(tzinfo=timezone.utc)

    safe_locked = _is_safe_mode_locked()
    muted_set = {_normalize_url(u) for u in (cfg.get("mutedCreators") or []) if u}
    favorites = load_favorite_profiles(strict=False, include_hidden=not safe_locked)
    poller_state = service.get_poller_state()
    baselines: dict[str, str] = dict(poller_state.get("creatorWatchBaselines") or {})
    store = getattr(service, "store", None)

    language = str(cfg.get("language") or "en-US")
    is_pt = language.lower().startswith("pt")
    notified_count = 0
    fetched_count = 0
    baselines_dirty = False

    for profile in favorites:
        if not isinstance(profile, dict):
            continue
        raw_url = str(profile.get("url") or profile.get("profileUrl") or "").strip()
        norm_url = _normalize_url(raw_url)
        if not norm_url or norm_url in muted_set:
            continue
        if not is_http_watchable_creator(profile):
            continue

        is_nsfw = _classify_is_nsfw(profile)
        if safe_locked and is_nsfw:
            continue

        if fetched_count > 0 and delay_seconds > 0:
            await asyncio.sleep(delay_seconds)
        fetched_count += 1

        source = str(profile.get("source") or profile.get("platform") or profile.get("site") or "").strip().lower()
        creator_name = str(profile.get("name") or profile.get("handle") or norm_url).strip()
        target_key = f"creator:{norm_url}"
        target_row = _safe_store_get_target(store, target_key) or _safe_store_get_target(store, norm_url)
        prev_etag = str((target_row or {}).get("etag") or "")
        prev_lm = str((target_row or {}).get("last_modified") or "")
        enabled_at_raw = str((target_row or {}).get("enabled_at") or "")
        enabled_at_dt = parse_published_at(enabled_at_raw) if enabled_at_raw else None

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
                    now=ref_now,
                )
        except Exception as exc:
            logger.debug("Creator watch fetch failed for %s: %s", norm_url, exc)
            prev_streak = int((target_row or {}).get("error_streak") or 0)
            _safe_store_upsert_target(
                store,
                target_key=target_key,
                url_or_id=raw_url,
                display_name=creator_name,
                source=source,
                enabled_at=enabled_at_raw or ref_now.isoformat(),
                etag=prev_etag,
                last_modified=prev_lm,
                last_checked_at=ref_now.isoformat(),
                error_streak=prev_streak + 1,
                last_error=str(exc)[:240],
                watermark_published_at=(target_row or {}).get("watermark_published_at"),
            )
            continue

        if fetch_result.not_modified:
            _safe_store_upsert_target(
                store,
                target_key=target_key,
                url_or_id=raw_url,
                display_name=creator_name,
                source=source or fetch_result.adapter,
                enabled_at=enabled_at_raw or ref_now.isoformat(),
                etag=fetch_result.etag or prev_etag,
                last_modified=fetch_result.last_modified or prev_lm,
                last_checked_at=ref_now.isoformat(),
                error_streak=0,
                last_error="",
                watermark_published_at=(target_row or {}).get("watermark_published_at"),
            )
            continue

        recent_items = fetch_result.items[:_WATCH_WINDOW]
        if not recent_items:
            continue

        previous_ids = _decode_baseline_ids(baselines.get(norm_url, ""))
        seen_set: set[str] = set(previous_ids)
        store_seen_count = _safe_store_count_seen(store, target_key) + _safe_store_count_seen(store, norm_url)
        if store is not None and store_seen_count > 0:
            for item in recent_items:
                if _safe_store_has_seen(store, target_key, item.item_id) or _safe_store_has_seen(
                    store, norm_url, item.item_id
                ):
                    seen_set.add(item.item_id)

        is_first_scan = (norm_url not in baselines) and (store_seen_count == 0)

        fresh_items = filter_fresh_new_items(
            recent_items,
            seen_ids=seen_set,
            is_first_scan=is_first_scan,
            enabled_at=enabled_at_dt,
            now=ref_now,
        )

        # Always persist all observed items into baseline/store
        recent_ids = [item.item_id for item in recent_items if item.item_id]
        merged = list(dict.fromkeys(recent_ids + previous_ids))[:_BASELINE_LIMIT]
        baselines[norm_url] = json.dumps(merged)
        baselines_dirty = True
        _safe_store_mark_seen_batch(store, target_key, recent_items)

        latest_pub = max(
            (item.published_at for item in recent_items if item.published_at is not None),
            default=None,
        )
        prev_wm = (target_row or {}).get("watermark_published_at")
        wm_iso = latest_pub.isoformat() if latest_pub is not None else prev_wm
        _safe_store_upsert_target(
            store,
            target_key=target_key,
            url_or_id=raw_url,
            display_name=creator_name,
            source=source or fetch_result.adapter,
            enabled_at=enabled_at_raw or ref_now.isoformat(),
            etag=fetch_result.etag or prev_etag,
            last_modified=fetch_result.last_modified or prev_lm,
            last_checked_at=ref_now.isoformat(),
            error_streak=0,
            last_error="",
            watermark_published_at=wm_iso,
        )

        if not fresh_items:
            continue

        lead = fresh_items[0]
        count = len(fresh_items)
        if count == 1:
            if lead.title:
                msg = lead.title
            else:
                msg = "1 novo item publicado." if is_pt else "Posted 1 new item."
        else:
            msg = (
                f"{count} novos itens publicados."
                if is_pt
                else f"Posted {count} new items."
            )

        notif_payload: dict[str, Any] = {
            "title": creator_name,
            "message": msg,
            "category": "creator",
            "type": "info",
            "linkViewId": "profile-hub",
            "creatorUrl": raw_url,
            "isNsfw": is_nsfw,
        }
        if lead.url:
            notif_payload["watchUrl"] = lead.url
        if lead.thumbnail_url:
            notif_payload["thumbnailUrl"] = lead.thumbnail_url
        if lead.published_at is not None:
            notif_payload["publishedAt"] = lead.published_at.isoformat()

        await service.publish_notification(notif_payload)
        notified_count += 1

    if baselines_dirty:
        service.update_poller_state(creatorWatchBaselines=baselines)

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
        from .music_sources.podcast_rss import PodcastRssCatalogProvider

        db_path = service.data_dir / "music" / "library.sqlite"
        return PodcastRssCatalogProvider(lambda: MusicLibrary(db_path), seed_defaults=False)
    except Exception as exc:
        logger.debug("PodcastRssCatalogProvider init skipped: %s", exc)
        return None


class NotificationsScheduler:
    """Lifecycle-managed asyncio background scheduler for local notification pollers."""

    def __init__(self, service: NotificationsService, current_version: str):
        self.service = service
        self.current_version = current_version
        self._tasks: list[asyncio.Task[Any]] = []
        self._stop_event = asyncio.Event()
        self._wakeup_event = asyncio.Event()
        self._loop: asyncio.AbstractEventLoop | None = None

    def trigger_wakeup(self, _reason: str = "") -> None:
        """Thread-safe wakeup signal so enabling a bell triggers an immediate check."""
        loop = self._loop
        if loop is not None and loop.is_running():
            try:
                loop.call_soon_threadsafe(self._wakeup_event.set)
                return
            except RuntimeError:
                pass
        self._wakeup_event.set()

    def start(self) -> None:
        if self._tasks:
            return
        try:
            self._loop = asyncio.get_running_loop()
        except RuntimeError:
            self._loop = None
        try:
            self.service.ensure_welcome_announcement_notice()
        except Exception as exc:
            logger.debug("Welcome notice failed: %s", exc)
        if hasattr(self.service, "register_wakeup_callback"):
            try:
                self.service.register_wakeup_callback(self.trigger_wakeup)
            except Exception as exc:
                logger.debug("Wakeup callback registration skipped: %s", exc)

        self._stop_event.clear()
        self._wakeup_event.clear()
        self._tasks = [
            asyncio.create_task(self._run_announcements_and_updates(), name="imagex-notif-meta"),
            asyncio.create_task(self._run_creator_watch(), name="imagex-notif-creators"),
        ]
        if poll_music_watches is not None:
            self._tasks.append(
                asyncio.create_task(self._run_music_watch(), name="imagex-notif-music")
            )

    async def stop(self) -> None:
        self._stop_event.set()
        self._wakeup_event.set()
        for task in self._tasks:
            task.cancel()
        if self._tasks:
            await asyncio.gather(*self._tasks, return_exceptions=True)
        self._tasks.clear()

    async def _sleep_or_stop(self, seconds: float) -> bool:
        try:
            await asyncio.wait_for(self._stop_event.wait(), timeout=max(1.0, seconds))
            return True
        except asyncio.TimeoutError:
            return False

    async def _sleep_or_wake(self, seconds: float) -> bool:
        """Sleep up to `seconds`, returning True if stopped, False if timed out or woken."""
        stop_wait = asyncio.create_task(self._stop_event.wait())
        wake_wait = asyncio.create_task(self._wakeup_event.wait())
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
        if self._stop_event.is_set():
            return True
        if self._wakeup_event.is_set():
            self._wakeup_event.clear()
        return False

    async def _run_announcements_and_updates(self) -> None:
        if await self._sleep_or_stop(_STARTUP_DELAY_SECONDS):
            return
        try:
            self.service.ensure_welcome_announcement_notice()
        except Exception as exc:
            logger.debug("Welcome notice failed: %s", exc)

        while not self._stop_event.is_set():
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

    async def _run_creator_watch(self) -> None:
        if await self._sleep_or_wake(_STARTUP_DELAY_SECONDS + 3.0):
            return
        while not self._stop_event.is_set():
            cfg = self.service.get_config(safe_mode_enabled=False)
            base_seconds = _resolve_watch_cadence_seconds(cfg)
            jittered_seconds = max(30.0, base_seconds * random.uniform(0.9, 1.1))
            if cfg.get("creatorWatchEnabled", False):
                try:
                    await poll_creator_watch(self.service)
                except Exception as exc:
                    logger.debug("Creator watch loop error: %s", exc)
            if await self._sleep_or_wake(jittered_seconds):
                return

    async def _run_music_watch(self) -> None:
        if poll_music_watches is None:
            return
        if await self._sleep_or_wake(_STARTUP_DELAY_SECONDS + 8.0):
            return
        podcast_provider = _build_podcast_provider(self.service)
        while not self._stop_event.is_set():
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
