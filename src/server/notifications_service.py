"""Self-hosted notifications config, synced feed, subscription store, and Safe Mode guard."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import base64
import json
import os
from pathlib import Path
import tempfile
import threading
from typing import Any, Callable
from urllib.parse import urlsplit
import uuid

from cryptography.hazmat.primitives.asymmetric import ec
import httpx

from src.core.runtime_paths import get_app_base_dir
from .content_safety_service import get_content_safety_service
from .desktop_background_service import get_desktop_background_service
from .notifications_store import NotificationsStore
from .push_dispatchers import build_external_push_payload, send_ntfy, send_web_push
from .web_push_crypto import VapidKeyPair, load_or_create_vapid_keys

_FEED_LIMIT = 100
_VALID_INTERVALS = {15, 30, 60}
_MIN_WATCH_CADENCE_SECONDS = 60
_MAX_WATCH_CADENCE_SECONDS = 1800
_DEFAULT_WATCH_CADENCE_SECONDS = 120
_VALID_LANGUAGES = {"pt-BR", "en-US"}
_VALID_TYPES = {"info", "success", "warning", "error"}
_VALID_CATEGORIES = {"creator", "announcement", "update", "local", "music"}


def _default_config() -> dict[str, Any]:
    return {
        "creatorWatchEnabled": False,
        "announcementsEnabled": True,
        "updateAlertsEnabled": True,
        "creatorWatchIntervalMinutes": 30,
        "watchCadenceSeconds": _DEFAULT_WATCH_CADENCE_SECONDS,
        "discreetLockScreen": False,
        "ntfyEnabled": False,
        "ntfyServerUrl": "https://ntfy.sh",
        "ntfyTopic": "",
        "ntfyToken": "",
        "language": "en-US",
        "mutedCreators": [],
        # Opt-in Music Hub N1 notification preferences (Phase 8 / F4)
        "musicReleasesEnabled": False,
        "musicPodcastsEnabled": False,
        "musicImportsEnabled": True,
        "musicQuietUntil": None,
    }


def _default_state() -> dict[str, Any]:
    return {
        "feed": [],
        "subscriptions": [],
        "seenAnnouncementIds": [],
        "announcementsEtag": "",
        "lastNotifiedAppVersion": "",
        "creatorWatchBaselines": {},
        "musicWatchBaselines": {},
        "welcomeAnnouncementNoticeShown": False,
    }


def _normalize_url(url: str) -> str:
    value = (url or "").strip()
    parts = urlsplit(value)
    if parts.scheme in ("http", "https") and parts.netloc:
        return f"{parts.scheme}://{parts.netloc.lower()}{parts.path.rstrip('/')}" + (
            f"?{parts.query}" if parts.query else ""
        )
    return value.rstrip("/")


def _validate_https_url(url: str) -> str:
    cleaned = (url or "").strip()
    if not cleaned:
        return ""
    parts = urlsplit(cleaned)
    if parts.scheme != "https" or not parts.netloc:
        raise ValueError("URL must use https://")
    return cleaned.rstrip("/")


def _atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".notif_", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, indent=2, ensure_ascii=False)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_name, path)
    finally:
        if os.path.exists(tmp_name):
            try:
                os.remove(tmp_name)
            except OSError:
                pass


def _load_json_dict(path: Path, defaults: dict[str, Any]) -> dict[str, Any]:
    merged = dict(defaults)
    if not path.exists():
        return merged
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            merged.update(raw)
    except Exception:
        pass
    return merged


class NotificationsService:
    """Manages local notification settings, synced Notification Center feed, and push channels."""

    def __init__(self, data_dir: Path | None = None):
        self._lock = threading.RLock()
        self.data_dir = Path(data_dir) if data_dir is not None else (get_app_base_dir() / "data")
        self.config_path = self.data_dir / "notifications_config.json"
        self.state_path = self.data_dir / "notifications_state.json"
        self.vapid_path = self.data_dir / "vapid_keys.json"
        self._config = self._sanitize_loaded_config(_load_json_dict(self.config_path, _default_config()))
        self._state = self._sanitize_loaded_state(_load_json_dict(self.state_path, _default_state()))
        self.store = NotificationsStore(self.data_dir / "notifications.sqlite3")
        self._sse_subscribers: list[tuple[asyncio.AbstractEventLoop | None, asyncio.Queue[dict[str, Any]]]] = []
        self._wakeup_callbacks: list[Callable[..., Any]] = []

    def subscribe_sse(self, maxsize: int = 100) -> asyncio.Queue[dict[str, Any]]:
        """Register an async queue to receive live notification hub events."""
        try:
            loop: asyncio.AbstractEventLoop | None = asyncio.get_running_loop()
        except RuntimeError:
            loop = None
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=max(1, int(maxsize)))
        with self._lock:
            self._sse_subscribers.append((loop, queue))
        return queue

    def unsubscribe_sse(self, queue: asyncio.Queue[dict[str, Any]]) -> None:
        """Remove a previously registered SSE subscriber queue."""
        with self._lock:
            self._sse_subscribers = [
                (loop, q) for (loop, q) in self._sse_subscribers if q is not queue
            ]

    def _broadcast_sse(self, event_type: str, payload: dict[str, Any]) -> None:
        with self._lock:
            subscribers = list(self._sse_subscribers)
        if not subscribers:
            return

        envelope = {
            "event": event_type,
            "data": payload,
            "ts": datetime.now(timezone.utc).isoformat(),
        }

        for loop, queue in subscribers:
            def _deliver(target_q: asyncio.Queue[dict[str, Any]] = queue, msg: dict[str, Any] = envelope) -> None:
                if target_q.full():
                    try:
                        target_q.get_nowait()
                    except asyncio.QueueEmpty:
                        pass
                try:
                    target_q.put_nowait(msg)
                except asyncio.QueueFull:
                    pass

            if loop is not None and not loop.is_closed():
                try:
                    loop.call_soon_threadsafe(_deliver)
                except RuntimeError:
                    pass
            else:
                _deliver()

    def register_wakeup_callback(self, cb: Callable[..., Any]) -> None:
        """Register a scheduler wakeup hook invoked when watch config or targets change."""
        with self._lock:
            if cb not in self._wakeup_callbacks:
                self._wakeup_callbacks.append(cb)

    def unregister_wakeup_callback(self, cb: Callable[..., Any]) -> None:
        """Remove a previously registered scheduler wakeup hook."""
        with self._lock:
            self._wakeup_callbacks = [item for item in self._wakeup_callbacks if item is not cb]

    def trigger_scheduler_wakeup(self, reason: str = "") -> None:
        """Notify all registered scheduler callbacks to re-evaluate watch cadence immediately."""
        with self._lock:
            callbacks = list(self._wakeup_callbacks)
        for cb in callbacks:
            try:
                cb(reason)
            except TypeError:
                try:
                    cb()
                except Exception:
                    pass
            except Exception:
                pass

    def get_health(self) -> dict[str, Any]:
        """Return non-sensitive health and status metrics for the notification engine."""
        with self._lock:
            creator_enabled = bool(self._config.get("creatorWatchEnabled", False))
            music_releases = bool(self._config.get("musicReleasesEnabled", False))
            music_podcasts = bool(self._config.get("musicPodcastsEnabled", False))
            cadence = int(self._config.get("watchCadenceSeconds", _DEFAULT_WATCH_CADENCE_SECONDS))
            active_subs = len(self._state.get("subscriptions") or [])
            ntfy_configured = bool(self._config.get("ntfyEnabled") and self._config.get("ntfyTopic"))
        return {
            "creatorWatchEnabled": creator_enabled,
            "musicReleasesEnabled": music_releases,
            "musicPodcastsEnabled": music_podcasts,
            "watchCadenceSeconds": cadence,
            "activeSubscriptions": active_subs,
            "ntfyConfigured": ntfy_configured,
            "targets": self.store.get_health_summary(),
        }

    @staticmethod
    def _sanitize_loaded_config(raw: dict[str, Any]) -> dict[str, Any]:
        cfg = _default_config()
        cfg["creatorWatchEnabled"] = bool(raw.get("creatorWatchEnabled", False))
        cfg["announcementsEnabled"] = bool(raw.get("announcementsEnabled", True))
        cfg["updateAlertsEnabled"] = bool(raw.get("updateAlertsEnabled", True))
        interval = raw.get("creatorWatchIntervalMinutes", 30)
        cfg["creatorWatchIntervalMinutes"] = interval if interval in _VALID_INTERVALS else 30
        try:
            cadence = int(raw.get("watchCadenceSeconds", _DEFAULT_WATCH_CADENCE_SECONDS))
        except (TypeError, ValueError):
            cadence = _DEFAULT_WATCH_CADENCE_SECONDS
        if _MIN_WATCH_CADENCE_SECONDS <= cadence <= _MAX_WATCH_CADENCE_SECONDS:
            cfg["watchCadenceSeconds"] = cadence
        else:
            cfg["watchCadenceSeconds"] = _DEFAULT_WATCH_CADENCE_SECONDS
        cfg["discreetLockScreen"] = bool(raw.get("discreetLockScreen", False))
        cfg["ntfyEnabled"] = bool(raw.get("ntfyEnabled", False))
        try:
            ntfy_url = _validate_https_url(str(raw.get("ntfyServerUrl") or "https://ntfy.sh"))
        except ValueError:
            ntfy_url = "https://ntfy.sh"
        cfg["ntfyServerUrl"] = ntfy_url or "https://ntfy.sh"
        cfg["ntfyTopic"] = str(raw.get("ntfyTopic") or "").strip()
        cfg["ntfyToken"] = str(raw.get("ntfyToken") or "").strip()
        lang = str(raw.get("language") or "en-US")
        cfg["language"] = lang if lang in _VALID_LANGUAGES else "en-US"
        muted = raw.get("mutedCreators")
        if isinstance(muted, list):
            cfg["mutedCreators"] = list(dict.fromkeys(_normalize_url(str(u)) for u in muted if str(u).strip()))
        cfg["musicReleasesEnabled"] = bool(raw.get("musicReleasesEnabled", False))
        cfg["musicPodcastsEnabled"] = bool(raw.get("musicPodcastsEnabled", False))
        cfg["musicImportsEnabled"] = bool(raw.get("musicImportsEnabled", True))
        quiet_until = raw.get("musicQuietUntil")
        cfg["musicQuietUntil"] = str(quiet_until).strip() if isinstance(quiet_until, str) and quiet_until.strip() else None
        return cfg

    @staticmethod
    def _sanitize_loaded_state(raw: dict[str, Any]) -> dict[str, Any]:
        st = _default_state()
        if isinstance(raw.get("feed"), list):
            st["feed"] = [dict(item) for item in raw["feed"] if isinstance(item, dict)][:_FEED_LIMIT]
        if isinstance(raw.get("subscriptions"), list):
            st["subscriptions"] = [dict(sub) for sub in raw["subscriptions"] if isinstance(sub, dict)]
        if isinstance(raw.get("seenAnnouncementIds"), list):
            st["seenAnnouncementIds"] = [str(x) for x in raw["seenAnnouncementIds"] if str(x).strip()]
        st["announcementsEtag"] = str(raw.get("announcementsEtag") or "")
        st["lastNotifiedAppVersion"] = str(raw.get("lastNotifiedAppVersion") or "")
        if isinstance(raw.get("creatorWatchBaselines"), dict):
            st["creatorWatchBaselines"] = {
                str(k): str(v) for k, v in raw["creatorWatchBaselines"].items() if str(k).strip()
            }
        if isinstance(raw.get("musicWatchBaselines"), dict):
            st["musicWatchBaselines"] = {
                str(k): str(v) for k, v in raw["musicWatchBaselines"].items() if str(k).strip()
            }
        st["welcomeAnnouncementNoticeShown"] = bool(raw.get("welcomeAnnouncementNoticeShown", False))
        return st

    def _save_config(self) -> None:
        _atomic_write_json(self.config_path, self._config)

    def _save_state(self) -> None:
        _atomic_write_json(self.state_path, self._state)

    def _is_safe_mode_locked(self, override: bool | None = None) -> bool:
        if override is not None:
            return bool(override)
        try:
            return bool(get_content_safety_service().is_enabled())
        except Exception:
            return False

    def _is_music_safe_mode_locked(self, safe_mode_enabled: bool | None = None) -> bool:
        if safe_mode_enabled is not None:
            return bool(safe_mode_enabled)
        try:
            return bool(get_content_safety_service().is_music_hub_blocked())
        except Exception:
            return False

    def _is_creator_url_nsfw(self, url: str) -> bool:
        if not url:
            return False
        try:
            return bool(get_content_safety_service().classify_url(url).is_nsfw)
        except Exception:
            return False

    def _raw_ntfy_token(self) -> str:
        with self._lock:
            return str(self._config.get("ntfyToken") or "")

    def get_vapid_keys(self) -> VapidKeyPair:
        with self._lock:
            return load_or_create_vapid_keys(self.vapid_path)

    def get_config(self, safe_mode_enabled: bool | None = None) -> dict[str, Any]:
        with self._lock:
            locked = self._is_safe_mode_locked(safe_mode_enabled)
            muted = list(self._config.get("mutedCreators") or [])
            if locked:
                muted = [url for url in muted if not self._is_creator_url_nsfw(url)]
            return {
                "creatorWatchEnabled": bool(self._config["creatorWatchEnabled"]),
                "announcementsEnabled": bool(self._config["announcementsEnabled"]),
                "updateAlertsEnabled": bool(self._config["updateAlertsEnabled"]),
                "creatorWatchIntervalMinutes": int(self._config["creatorWatchIntervalMinutes"]),
                "watchCadenceSeconds": int(self._config.get("watchCadenceSeconds", _DEFAULT_WATCH_CADENCE_SECONDS)),
                "discreetLockScreen": bool(self._config["discreetLockScreen"]),
                "ntfyEnabled": bool(self._config["ntfyEnabled"]),
                "ntfyServerUrl": str(self._config["ntfyServerUrl"]),
                "ntfyTopic": str(self._config["ntfyTopic"]),
                "ntfyTokenConfigured": bool(self._config.get("ntfyToken")),
                "language": str(self._config["language"]),
                "mutedCreators": muted,
                "musicReleasesEnabled": bool(self._config.get("musicReleasesEnabled", False)),
                "musicPodcastsEnabled": bool(self._config.get("musicPodcastsEnabled", False)),
                "musicImportsEnabled": bool(self._config.get("musicImportsEnabled", True)),
                "musicQuietUntil": self._config.get("musicQuietUntil"),
            }

    def update_config(self, updates: dict[str, Any], safe_mode_enabled: bool | None = None) -> dict[str, Any]:
        with self._lock:
            locked = self._is_safe_mode_locked(safe_mode_enabled)
            for key in (
                "creatorWatchEnabled",
                "announcementsEnabled",
                "updateAlertsEnabled",
                "discreetLockScreen",
                "ntfyEnabled",
                "musicReleasesEnabled",
                "musicPodcastsEnabled",
                "musicImportsEnabled",
            ):
                if key in updates and updates[key] is not None:
                    self._config[key] = bool(updates[key])

            if "musicQuietUntil" in updates:
                qval = updates.get("musicQuietUntil")
                self._config["musicQuietUntil"] = str(qval).strip() if isinstance(qval, str) and qval.strip() else None

            if "creatorWatchIntervalMinutes" in updates and updates["creatorWatchIntervalMinutes"] is not None:
                val = int(updates["creatorWatchIntervalMinutes"])
                if val not in _VALID_INTERVALS:
                    raise ValueError("creatorWatchIntervalMinutes must be 15, 30, or 60")
                self._config["creatorWatchIntervalMinutes"] = val

            if "watchCadenceSeconds" in updates and updates["watchCadenceSeconds"] is not None:
                try:
                    cadence = int(updates["watchCadenceSeconds"])
                except (TypeError, ValueError) as exc:
                    raise ValueError("watchCadenceSeconds must be an integer between 60 and 1800") from exc
                if cadence < _MIN_WATCH_CADENCE_SECONDS or cadence > _MAX_WATCH_CADENCE_SECONDS:
                    raise ValueError("watchCadenceSeconds must be between 60 and 1800")
                self._config["watchCadenceSeconds"] = cadence

            if "ntfyServerUrl" in updates and updates["ntfyServerUrl"] is not None:
                validated = _validate_https_url(str(updates["ntfyServerUrl"]))
                self._config["ntfyServerUrl"] = validated or "https://ntfy.sh"

            if "ntfyTopic" in updates and updates["ntfyTopic"] is not None:
                topic = str(updates["ntfyTopic"]).strip().strip("/")
                if "/" in topic:
                    raise ValueError("ntfyTopic cannot contain '/'")
                self._config["ntfyTopic"] = topic

            if "ntfyToken" in updates and updates["ntfyToken"] is not None:
                self._config["ntfyToken"] = str(updates["ntfyToken"]).strip()

            if "language" in updates and updates["language"] is not None:
                lang = str(updates["language"])
                if lang not in _VALID_LANGUAGES:
                    raise ValueError("Unsupported language")
                self._config["language"] = lang

            if "mutedCreators" in updates and isinstance(updates["mutedCreators"], list):
                incoming = list(
                    dict.fromkeys(_normalize_url(str(u)) for u in updates["mutedCreators"] if str(u).strip())
                )
                if locked:
                    preserved_nsfw = [
                        url for url in self._config.get("mutedCreators", []) if self._is_creator_url_nsfw(url)
                    ]
                    incoming = list(dict.fromkeys(preserved_nsfw + incoming))
                self._config["mutedCreators"] = incoming

            self._save_config()
            result = self.get_config(safe_mode_enabled=locked)
        self.trigger_scheduler_wakeup("config_updated")
        return result

    def toggle_creator_muted(self, creator_url: str, muted: bool, safe_mode_enabled: bool | None = None) -> dict[str, Any]:
        normalized = _normalize_url(creator_url)
        if not normalized:
            raise ValueError("creatorUrl is required")
        with self._lock:
            current = list(self._config.get("mutedCreators") or [])
            if muted:
                if normalized not in current:
                    current.append(normalized)
            else:
                current = [u for u in current if u != normalized]
            self._config["mutedCreators"] = current
            self._save_config()
            result = self.get_config(safe_mode_enabled=safe_mode_enabled)
        self.trigger_scheduler_wakeup("creator_muted_toggled")
        return result

    def ensure_welcome_announcement_notice(self) -> dict[str, Any] | None:
        with self._lock:
            if not self._config.get("announcementsEnabled", True):
                return None
            if self._state.get("welcomeAnnouncementNoticeShown"):
                return None

            is_pt = str(self._config.get("language") or "pt-BR").lower().startswith("pt")
            item = {
                "id": f"welcome-announcements-{uuid.uuid4().hex[:8]}",
                "title": "Avisos do desenvolvedor ativados" if is_pt else "Developer announcements are on",
                "message": (
                    "Você recebe avisos ocasionais diretamente no app sem coleta de dados. Clique aqui para desativar em Configurações."
                    if is_pt
                    else "You receive occasional release notes directly in the app with zero data collected. Click here to turn them off in Settings."
                ),
                "category": "announcement",
                "type": "info",
                "linkViewId": "settings",
                "settingsSection": "notifications",
                "isNsfw": False,
            }
            self._state["welcomeAnnouncementNoticeShown"] = True
            return self._append_feed_item_locked(item)

    def _append_feed_item_locked(self, item: dict[str, Any]) -> dict[str, Any]:
        now = datetime.now(timezone.utc)
        category = str(item.get("category") or "local")
        if category not in _VALID_CATEGORIES:
            category = "local"
        notif_type = str(item.get("type") or "info")
        if notif_type not in _VALID_TYPES:
            notif_type = "info"

        entry: dict[str, Any] = {
            "id": str(item.get("id") or uuid.uuid4().hex[:12]),
            "title": str(item.get("title") or "ImageX"),
            "message": str(item.get("message") or ""),
            "timestamp": str(item.get("timestamp") or now.astimezone().strftime("%H:%M")),
            "createdAt": str(item.get("createdAt") or now.isoformat()),
            "type": notif_type,
            "category": category,
            "isRead": bool(item.get("isRead", False)),
            "isNsfw": bool(item.get("isNsfw", False)),
            "serverManaged": True,
        }
        for optional_key in (
            "linkViewId",
            "linkAlbumId",
            "filePath",
            "actionLabel",
            "actionUrl",
            "creatorUrl",
            "watchUrl",
            "thumbnailUrl",
            "publishedAt",
            "settingsSection",
            "version",
            "musicRoute",
            "i18nKey",
            "ownerScope",
            "tag",
        ):
            val = item.get(optional_key)
            if isinstance(val, str) and val.strip():
                entry[optional_key] = val.strip()
        if isinstance(item.get("i18nParams"), dict):
            entry["i18nParams"] = dict(item["i18nParams"])

        feed = [existing for existing in self._state["feed"] if existing.get("id") != entry["id"]]
        feed.insert(0, entry)
        self._state["feed"] = feed[:_FEED_LIMIT]
        self._save_state()
        stored_copy = dict(entry)
        self._broadcast_sse("notification", {"notification": stored_copy})
        return stored_copy

    def add_notification(self, item: dict[str, Any], dispatch_push: bool = False) -> dict[str, Any]:
        """Store a notification in the synced local feed (use publish_notification for async push)."""
        with self._lock:
            return self._append_feed_item_locked(item)

    async def publish_notification(
        self,
        item: dict[str, Any],
        channel: str = "all",
        client: httpx.AsyncClient | None = None,
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        """Persist a notification to the feed and dispatch external push channels when safe."""
        stored = self.add_notification(item, dispatch_push=False)
        dispatch_summary = await self.dispatch_to_channels(stored, channel=channel, client=client)
        return stored, dispatch_summary

    def get_feed(self, safe_mode_enabled: bool | None = None, *, category: str | None = None) -> list[dict[str, Any]]:
        with self._lock:
            locked = self._is_safe_mode_locked(safe_mode_enabled)
            music_locked = self._is_music_safe_mode_locked(safe_mode_enabled)
            items = self._state.get("feed") or []
            out: list[dict[str, Any]] = []
            for item in items:
                if (locked and item.get("isNsfw")) or (music_locked and item.get("category") == "music"):
                    continue
                if category and item.get("category") != category:
                    continue
                out.append(dict(item))
            return out

    def mark_all_read(self, safe_mode_enabled: bool | None = None, *, category: str | None = None) -> int:
        with self._lock:
            locked = self._is_safe_mode_locked(safe_mode_enabled)
            music_locked = self._is_music_safe_mode_locked(safe_mode_enabled)
            updated = 0
            for item in self._state.get("feed") or []:
                if (locked and item.get("isNsfw")) or (music_locked and item.get("category") == "music"):
                    continue
                if category and item.get("category") != category:
                    continue
                if not item.get("isRead"):
                    item["isRead"] = True
                    updated += 1
            if updated:
                self._save_state()
        if updated:
            self._broadcast_sse("mark_read", {"updated": updated, "category": category})
        return updated

    def dismiss_notification(self, notification_id: str) -> bool:
        with self._lock:
            before = len(self._state.get("feed") or [])
            self._state["feed"] = [
                item for item in (self._state.get("feed") or []) if item.get("id") != notification_id
            ]
            removed = len(self._state["feed"]) != before
            if removed:
                self._save_state()
        if removed:
            self._broadcast_sse("dismiss", {"id": notification_id})
        return removed

    def clear_feed(self, safe_mode_enabled: bool | None = None, *, category: str | None = None) -> int:
        """Clear notifications from the feed while preserving Safe Mode-hidden items and poller baselines."""
        with self._lock:
            locked = self._is_safe_mode_locked(safe_mode_enabled)
            music_locked = self._is_music_safe_mode_locked(safe_mode_enabled)
            existing = self._state.get("feed") or []
            kept: list[dict[str, Any]] = []
            removed = 0
            for item in existing:
                hidden_by_safe_mode = (locked and item.get("isNsfw")) or (
                    music_locked and item.get("category") == "music"
                )
                category_mismatch = bool(category and item.get("category") != category)
                if hidden_by_safe_mode or category_mismatch:
                    kept.append(item)
                else:
                    removed += 1
            if removed:
                self._state["feed"] = kept
                self._save_state()
        if removed:
            self._broadcast_sse("clear", {"removed": removed, "category": category})
        return removed

    def add_subscription(self, subscription: dict[str, Any], device_label: str = "") -> dict[str, Any]:
        endpoint = str(subscription.get("endpoint") or "").strip()
        parts = urlsplit(endpoint)
        keys = subscription.get("keys") if isinstance(subscription.get("keys"), dict) else {}
        p256dh = str(keys.get("p256dh") or "").strip()
        auth = str(keys.get("auth") or "").strip()
        if parts.scheme != "https" or not parts.netloc or parts.username or parts.password or not p256dh or not auth:
            raise ValueError("Invalid Web Push subscription")
        try:
            p256dh_bytes = base64.urlsafe_b64decode(p256dh + "=" * (-len(p256dh) % 4))
            auth_bytes = base64.urlsafe_b64decode(auth + "=" * (-len(auth) % 4))
            if len(p256dh_bytes) != 65 or len(auth_bytes) < 16:
                raise ValueError("Invalid Web Push subscription keys")
            ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), p256dh_bytes)
        except Exception as exc:
            raise ValueError("Invalid Web Push subscription encryption keys") from exc

        record = {
            "endpoint": endpoint,
            "keys": {"p256dh": p256dh, "auth": auth},
            "deviceLabel": (device_label or "Browser").strip()[:80],
            "createdAt": datetime.now(timezone.utc).isoformat(),
        }
        with self._lock:
            subs = [s for s in (self._state.get("subscriptions") or []) if s.get("endpoint") != endpoint]
            subs.insert(0, record)
            self._state["subscriptions"] = subs[:25]
            self._save_state()
            return {"endpoint": record["endpoint"], "deviceLabel": record["deviceLabel"], "createdAt": record["createdAt"]}

    def remove_subscription(self, endpoint: str) -> bool:
        target = (endpoint or "").strip()
        with self._lock:
            before = len(self._state.get("subscriptions") or [])
            self._state["subscriptions"] = [
                s for s in (self._state.get("subscriptions") or []) if s.get("endpoint") != target
            ]
            removed = len(self._state["subscriptions"]) != before
            if removed:
                self._save_state()
            return removed

    def list_subscriptions(self) -> list[dict[str, Any]]:
        with self._lock:
            return [
                {
                    "endpoint": s.get("endpoint", ""),
                    "deviceLabel": s.get("deviceLabel", "Browser"),
                    "createdAt": s.get("createdAt", ""),
                }
                for s in (self._state.get("subscriptions") or [])
            ]

    def get_poller_state(self) -> dict[str, Any]:
        with self._lock:
            return {
                "seenAnnouncementIds": list(self._state.get("seenAnnouncementIds") or []),
                "announcementsEtag": str(self._state.get("announcementsEtag") or ""),
                "lastNotifiedAppVersion": str(self._state.get("lastNotifiedAppVersion") or ""),
                "creatorWatchBaselines": dict(self._state.get("creatorWatchBaselines") or {}),
                "musicWatchBaselines": dict(self._state.get("musicWatchBaselines") or {}),
            }

    def update_poller_state(self, **updates: Any) -> None:
        with self._lock:
            for key in (
                "seenAnnouncementIds",
                "announcementsEtag",
                "lastNotifiedAppVersion",
                "creatorWatchBaselines",
                "musicWatchBaselines",
            ):
                if key in updates and updates[key] is not None:
                    self._state[key] = updates[key]
            self._save_state()

    async def dispatch_to_channels(
        self,
        item: dict[str, Any],
        channel: str = "all",
        client: httpx.AsyncClient | None = None,
    ) -> dict[str, Any]:
        """Dispatch external Web Push and/or ntfy alerts for an item, pruning expired subscriptions."""
        with self._lock:
            locked = self._is_safe_mode_locked()
            music_locked = self._is_music_safe_mode_locked()
            if (locked and item.get("isNsfw")) or (music_locked and item.get("category") == "music"):
                return {
                    "webPushSent": 0,
                    "webPushPruned": 0,
                    "ntfySent": False,
                    "desktopOsSent": False,
                    "skipped": "safe_mode",
                }
            discreet = bool(self._config.get("discreetLockScreen", False)) or bool(locked)
            language = str(self._config.get("language") or "pt-BR")
            subscriptions = list(self._state.get("subscriptions") or [])
            ntfy_enabled = bool(self._config.get("ntfyEnabled", False))
            ntfy_server = str(self._config.get("ntfyServerUrl") or "https://ntfy.sh")
            ntfy_topic = str(self._config.get("ntfyTopic") or "")
            ntfy_token = str(self._config.get("ntfyToken") or "")

        payload = build_external_push_payload(item, discreet=discreet, language=language)
        web_sent = 0
        web_pruned = 0
        ntfy_sent = False
        errors: list[str] = []

        if channel in ("all", "web_push") and subscriptions:
            vapid = self.get_vapid_keys()
            expired_endpoints: list[str] = []
            for sub in subscriptions:
                result = await send_web_push(sub, payload, vapid, client=client)
                if result.ok:
                    web_sent += 1
                elif result.expired:
                    expired_endpoints.append(str(sub.get("endpoint") or ""))
                elif result.error:
                    errors.append(result.error)
            if expired_endpoints:
                with self._lock:
                    exp_set = set(expired_endpoints)
                    self._state["subscriptions"] = [
                        s for s in (self._state.get("subscriptions") or []) if s.get("endpoint") not in exp_set
                    ]
                    self._save_state()
                web_pruned = len(expired_endpoints)

        if channel in ("all", "ntfy") and (channel == "ntfy" or ntfy_enabled) and ntfy_topic:
            ntfy_res = await send_ntfy(
                server_url=ntfy_server,
                topic=ntfy_topic,
                title=payload["title"],
                body=payload["body"],
                token=ntfy_token or None,
                client=client,
            )
            ntfy_sent = ntfy_res.ok
            if not ntfy_res.ok and ntfy_res.error:
                errors.append(ntfy_res.error)

        desktop_os_sent = False
        if channel in ("all", "desktop_os"):
            try:
                desktop_os_sent = get_desktop_background_service().send_desktop_notification(
                    payload["title"],
                    payload["body"],
                    target_url=payload.get("url"),
                )
            except TypeError:
                desktop_os_sent = get_desktop_background_service().send_desktop_notification(
                    payload["title"],
                    payload["body"],
                )
            except Exception:
                desktop_os_sent = False

        return {
            "webPushSent": web_sent,
            "webPushPruned": web_pruned,
            "ntfySent": ntfy_sent,
            "desktopOsSent": desktop_os_sent,
            "errors": errors,
        }

    async def dispatch_client_event(
        self,
        *,
        title: str,
        message: str = "",
        type: str = "info",
        category: str = "local",
        tag: str | None = None,
        link_view_id: str | None = None,
        is_nsfw: bool = False,
        persist_feed: bool = False,
        channel: str = "all",
        client: httpx.AsyncClient | None = None,
    ) -> dict[str, Any]:
        """Dispatch a client-originated notification event with Safe Mode and discreet guards."""
        clean_title = (title or "").strip()
        clean_message = (message or "").strip()
        clean_type = type if type in _VALID_TYPES else "info"
        clean_category = category if category in _VALID_CATEGORIES else "local"
        clean_tag = tag.strip() if isinstance(tag, str) and tag.strip() else None
        clean_link_view_id = (
            link_view_id.strip() if isinstance(link_view_id, str) and link_view_id.strip() else None
        )

        with self._lock:
            locked = self._is_safe_mode_locked()
            music_locked = self._is_music_safe_mode_locked()

        if (locked and bool(is_nsfw)) or (music_locked and clean_category == "music"):
            return {
                "ok": True,
                "webPushSent": 0,
                "webPushPruned": 0,
                "ntfySent": False,
                "desktopOsSent": False,
                "skipped": "safe_mode",
            }

        item: dict[str, Any] = {
            "title": clean_title,
            "message": clean_message,
            "type": clean_type,
            "category": clean_category,
            "isNsfw": bool(is_nsfw),
        }
        if clean_tag:
            item["tag"] = clean_tag
        if clean_link_view_id:
            item["linkViewId"] = clean_link_view_id

        target_item = self.add_notification(item, dispatch_push=False) if persist_feed else item
        result = await self.dispatch_to_channels(target_item, channel=channel, client=client)
        result.setdefault("desktopOsSent", False)
        return {"ok": True, **result}


_service_singleton: NotificationsService | None = None
_service_lock = threading.Lock()


def get_notifications_service() -> NotificationsService:
    global _service_singleton
    with _service_lock:
        if _service_singleton is None:
            _service_singleton = NotificationsService()
        return _service_singleton
