"""Background pollers for Developer Announcements, App Updates, and HTTP-only Creator Watch."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import json
import logging
import os
from typing import Any, Awaitable, Callable
from urllib.parse import urlsplit

import httpx

from src.updater.updater import check_for_updates, get_repo_name, parse_version
from .connector_registry import find_connector_for_url, native_adapter_for_url
from .content_safety_service import get_content_safety_service
from .integrated_sources_service import _BUILTIN_PLATFORMS
from .notifications_service import NotificationsService
from .music_notifications_poller import poll_music_watches
from .profile_favorites_service import load_favorite_profiles
from .profile_hub_recent import read_recent_profile, recent_source
from .timeline_search_providers import list_search_providers

logger = logging.getLogger("imagex_notifications")

_ANNOUNCEMENTS_INTERVAL_SECONDS = 6 * 3600
_UPDATES_INTERVAL_SECONDS = 6 * 3600
_STARTUP_DELAY_SECONDS = 5.0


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
    """Return True only if a creator profile has positive lightweight HTTP watch support."""
    if not isinstance(profile, dict):
        return False
    if profile.get("requiresBrowserSession") or profile.get("browserOnly"):
        return False

    url = str(profile.get("url") or profile.get("profileUrl") or "").strip()
    parsed = urlsplit(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc or parsed.username or parsed.password:
        return False

    source = str(profile.get("source") or profile.get("platform") or profile.get("site") or "").strip().lower()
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


async def poll_creator_watch(
    service: NotificationsService,
    fetcher: Callable[[str], Awaitable[list[str]]] | None = None,
    *,
    delay_seconds: float = 0.5,
) -> int:
    """Check eligible favorited HTTP creators sequentially and consolidate new-post alerts."""
    cfg = service.get_config(safe_mode_enabled=False)
    if not cfg.get("creatorWatchEnabled", False):
        return 0

    safe_locked = _is_safe_mode_locked()
    muted_set = {_normalize_url(u) for u in (cfg.get("mutedCreators") or []) if u}
    favorites = load_favorite_profiles(strict=False, include_hidden=not safe_locked)
    poller_state = service.get_poller_state()
    baselines: dict[str, str] = dict(poller_state.get("creatorWatchBaselines") or {})

    active_fetcher = fetcher or _default_creator_fetcher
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

        try:
            current_ids = [str(item).strip() for item in await active_fetcher(raw_url) if str(item).strip()]
        except Exception as exc:
            logger.debug("Creator watch fetch failed for %s: %s", norm_url, exc)
            continue

        if not current_ids:
            continue

        recent_ids = current_ids[:_WATCH_WINDOW]
        if norm_url not in baselines:
            baselines[norm_url] = json.dumps(recent_ids)
            baselines_dirty = True
            continue

        previous_ids = _decode_baseline_ids(baselines[norm_url])
        previous_set = set(previous_ids)
        new_ids = [item_id for item_id in recent_ids if item_id not in previous_set]

        merged = list(dict.fromkeys(recent_ids + previous_ids))[:_BASELINE_LIMIT]
        baselines[norm_url] = json.dumps(merged)
        baselines_dirty = True

        if not new_ids:
            continue

        creator_name = str(profile.get("name") or profile.get("handle") or norm_url).strip()
        count = len(new_ids)
        if is_pt:
            msg = (
                "1 novo item publicado."
                if count == 1
                else f"{count} novos itens publicados."
            )
        else:
            msg = (
                "Posted 1 new item."
                if count == 1
                else f"Posted {count} new items."
            )

        await service.publish_notification(
            {
                "title": creator_name,
                "message": msg,
                "category": "creator",
                "type": "info",
                "linkViewId": "profile-hub",
                "creatorUrl": raw_url,
                "isNsfw": is_nsfw,
            }
        )
        notified_count += 1

    if baselines_dirty:
        service.update_poller_state(creatorWatchBaselines=baselines)

    return notified_count


class NotificationsScheduler:
    """Lifecycle-managed asyncio background scheduler for local notification pollers."""

    def __init__(self, service: NotificationsService, current_version: str):
        self.service = service
        self.current_version = current_version
        self._tasks: list[asyncio.Task[Any]] = []
        self._stop_event = asyncio.Event()

    def start(self) -> None:
        if self._tasks:
            return
        try:
            self.service.ensure_welcome_announcement_notice()
        except Exception as exc:
            logger.debug("Welcome notice failed: %s", exc)
        self._stop_event.clear()
        self._tasks = [
            asyncio.create_task(self._run_announcements_and_updates(), name="imagex-notif-meta"),
            asyncio.create_task(self._run_creator_watch(), name="imagex-notif-creators"),
        ]
        if os.environ.get("IMAGEX_MUSIC_LAB", "").strip() == "1":
            self._tasks.append(
                asyncio.create_task(self._run_music_watch(), name="imagex-notif-music")
            )

    async def stop(self) -> None:
        self._stop_event.set()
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
        if await self._sleep_or_stop(_STARTUP_DELAY_SECONDS + 5.0):
            return
        while not self._stop_event.is_set():
            cfg = self.service.get_config(safe_mode_enabled=False)
            interval_seconds = max(15, int(cfg.get("creatorWatchIntervalMinutes") or 30)) * 60
            if cfg.get("creatorWatchEnabled", False):
                try:
                    await poll_creator_watch(self.service)
                except Exception as exc:
                    logger.debug("Creator watch loop error: %s", exc)
            if await self._sleep_or_stop(interval_seconds):
                return

    async def _run_music_watch(self) -> None:
        if await self._sleep_or_stop(_STARTUP_DELAY_SECONDS + 10.0):
            return
        while not self._stop_event.is_set():
            cfg = self.service.get_config(safe_mode_enabled=False)
            if cfg.get("musicPodcastsEnabled", False) or cfg.get("musicReleasesEnabled", False):
                try:
                    await poll_music_watches(self.service, refresh_feeds=True)
                except Exception as exc:
                    logger.debug("Music watch loop error: %s", exc)
            if await self._sleep_or_stop(1800.0):
                return
