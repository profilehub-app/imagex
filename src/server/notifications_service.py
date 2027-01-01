"""Self-hosted notifications config, synced feed, subscription store, and Safe Mode guard."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import base64
import json
import logging
import os
from pathlib import Path
import re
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

logger = logging.getLogger("imagex_notifications")

_FEED_LIMIT = 100
_VALID_INTERVALS = {15, 30, 60}
_MIN_WATCH_CADENCE_SECONDS = 60
_MAX_WATCH_CADENCE_SECONDS = 1800
_DEFAULT_WATCH_CADENCE_SECONDS = 1800
_VALID_LANGUAGES = {"pt-BR", "en-US"}
_VALID_TYPES = {"info", "success", "warning", "error"}
_VALID_CATEGORIES = {"creator", "announcement", "update", "local", "music"}
_VALID_DATE_PRECISIONS = {"exact", "day", "approx_relative", "unknown"}
_HHMM_RE = re.compile(r"^(?:[01]\d|2[0-3]):[0-5]\d$")
_DIGEST_WINDOW_SECONDS = 600.0
_MAX_GROUPED_ITEMS = 10


def _validate_hhmm(value: Any, field_name: str) -> str:
    cleaned = str(value or "").strip()
    if not _HHMM_RE.match(cleaned):
        raise ValueError(f"{field_name} must use HH:MM format (00:00-23:59)")
    return cleaned


def _parse_hhmm_minutes(value: str, fallback: int) -> int:
    cleaned = str(value or "").strip()
    if not _HHMM_RE.match(cleaned):
        return fallback
    hh, mm = cleaned.split(":", 1)
    return int(hh) * 60 + int(mm)


def _parse_iso_utc(raw: Any) -> datetime | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    text = raw.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
        return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt.astimezone(timezone.utc)
    except ValueError:
        return None


def _sanitize_grouped_item(raw: Any, fallback_kind: str = "") -> dict[str, str] | None:
    if not isinstance(raw, dict):
        return None
    item_id = str(raw.get("id") or "").strip()
    url = str(raw.get("url") or "").strip()
    title = str(raw.get("title") or "").strip()
    if not (item_id or url or title):
        return None
    out: dict[str, str] = {
        "id": item_id or url or uuid.uuid4().hex[:10],
        "title": title,
        "url": url,
    }
    thumb = str(raw.get("thumbnailUrl") or "").strip()
    if thumb:
        out["thumbnailUrl"] = thumb
    kind = str(raw.get("kind") or fallback_kind or "").strip()
    if kind:
        out["kind"] = kind
    pub = str(raw.get("publishedAt") or "").strip()
    if pub:
        out["publishedAt"] = pub
    pub_prec = str(raw.get("publishedAtPrecision") or "").strip()
    if pub_prec in _VALID_DATE_PRECISIONS:
        out["publishedAtPrecision"] = pub_prec
    return out


def format_digest_message(
    content_kind: str,
    count: int,
    lead_title: str,
    language: str,
) -> str:
    """Format YouTube-grade bilingual notification digest summary."""
    is_pt = str(language or "en-US").lower().startswith("pt")
    kind = (content_kind or "item").strip().lower()
    title = (lead_title or "").strip()
    n = max(1, int(count))

    pt_nouns: dict[str, tuple[str, str]] = {
        "video": ("novo vídeo", "novos vídeos"),
        "short": ("novo short", "novos shorts"),
        "album": ("novo álbum", "novos álbuns"),
        "photo": ("nova foto", "novas fotos"),
        "pin": ("novo pin", "novos pins"),
        "gif": ("novo GIF", "novos GIFs"),
        "post": ("novo post", "novos posts"),
        "forum_thread": ("nova thread", "novas threads"),
        "forum_post": ("nova resposta", "novas respostas"),
        "music_release": ("novo lançamento", "novos lançamentos"),
        "podcast_episode": ("novo episódio", "novos episódios"),
        "item": ("novo item", "novos itens"),
    }
    en_nouns: dict[str, tuple[str, str]] = {
        "video": ("new video", "new videos"),
        "short": ("new short", "new shorts"),
        "album": ("new album", "new albums"),
        "photo": ("new photo", "new photos"),
        "pin": ("new pin", "new pins"),
        "gif": ("new GIF", "new GIFs"),
        "post": ("new post", "new posts"),
        "forum_thread": ("new thread", "new threads"),
        "forum_post": ("new reply", "new replies"),
        "music_release": ("new release", "new releases"),
        "podcast_episode": ("new episode", "new episodes"),
        "item": ("new item", "new items"),
    }

    if is_pt:
        sg, pl = pt_nouns.get(kind, pt_nouns["item"])
        if n == 1:
            return title if title else f"Publicou 1 {sg}"
        if title:
            return f"Publicou {n} {pl}: {title} e mais {n - 1}"
        return f"Publicou {n} {pl}"

    sg, pl = en_nouns.get(kind, en_nouns["item"])
    if n == 1:
        return title if title else f"Posted 1 {sg}"
    if title:
        return f"Posted {n} {pl}: {title} and {n - 1} more"
    return f"Posted {n} {pl}"


def _default_config() -> dict[str, Any]:
    return {
        "creatorWatchEnabled": False,
        "creatorWatchExplicitlyConfigured": False,
        "announcementsEnabled": True,
        "updateAlertsEnabled": True,
        "creatorWatchIntervalMinutes": 30,
        "watchCadenceSeconds": _DEFAULT_WATCH_CADENCE_SECONDS,
        "discreetLockScreen": False,
        "quietHoursEnabled": False,
        "quietHoursStart": "23:00",
        "quietHoursEnd": "07:00",
        "xAuthenticatedWatchEnabled": True,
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


_LOCALE_SUBDOMAIN_RE = re.compile(r"^(?:www|m|mobile|pt|es|fr|de|it|ru|ja|ko|pl|nl|en)\.", re.IGNORECASE)
_YOUTUBE_CHANNEL_ID_PATH_RE = re.compile(r"/channel/(UC[A-Za-z0-9_-]{20,})(?:/|$)")
_YOUTUBE_HOSTS = frozenset({"youtube.com", "www.youtube.com", "m.youtube.com", "mobile.youtube.com", "music.youtube.com"})
_YOUTUBE_CHANNEL_TABS = frozenset({
    "videos",
    "shorts",
    "streams",
    "live",
    "playlists",
    "featured",
    "community",
    "about",
    "releases",
    "podcasts",
    "courses",
    "store",
    "channels",
    "posts",
    "search",
})


def canonicalize_youtube_channel_url(url: str) -> str:
    """Return canonical https://youtube.com channel URL, or '' for non-channel URLs."""
    value = (url or "").strip()
    if not value:
        return ""
    parts = urlsplit(value)
    if parts.scheme.lower() not in ("http", "https") or not parts.netloc:
        return ""
    host = (parts.hostname or "").lower()
    if host not in _YOUTUBE_HOSTS:
        return ""
    segs = [s for s in parts.path.split("/") if s]
    if not segs:
        return ""
    first = segs[0]
    first_lower = first.lower()
    if first.startswith("@") and len(first) > 1:
        if len(segs) == 1 or (len(segs) == 2 and segs[1].lower() in _YOUTUBE_CHANNEL_TABS):
            return f"https://youtube.com/{first_lower}"
        return ""
    if first_lower == "channel" and len(segs) >= 2:
        if len(segs) == 2 or (len(segs) == 3 and segs[2].lower() in _YOUTUBE_CHANNEL_TABS):
            return f"https://youtube.com/channel/{segs[1]}"
        return ""
    if first_lower in ("c", "user") and len(segs) >= 2:
        if len(segs) == 2 or (len(segs) == 3 and segs[2].lower() in _YOUTUBE_CHANNEL_TABS):
            return f"https://youtube.com/{first_lower}/{segs[1].lower()}"
        return ""
    return ""


_LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "::1", "[::1]"})


def _strip_subdomains(hostname: str) -> str:
    host = hostname.strip().lower()
    while host.count(".") >= 2:
        stripped = _LOCALE_SUBDOMAIN_RE.sub("", host, count=1)
        if stripped == host:
            break
        host = stripped
    return host


def _normalize_url(url: str) -> str:
    value = (url or "").strip()
    yt_canon = canonicalize_youtube_channel_url(value)
    if yt_canon:
        return yt_canon
    parts = urlsplit(value)
    scheme = parts.scheme.lower()
    if scheme in ("http", "https") and parts.netloc:
        hostname = (parts.hostname or "").lower()
        if not hostname:
            return value.rstrip("/")
        if hostname not in _LOOPBACK_HOSTS and not re.match(r"^\d+\.\d+\.\d+\.\d+$", hostname):
            hostname = _strip_subdomains(hostname)
            if hostname == "twitter.com":
                hostname = "x.com"
        port = parts.port
        host_with_port = f"[{hostname}]" if ":" in hostname else hostname
        if port and not ((scheme == "http" and port == 80) or (scheme == "https" and port == 443)):
            host_with_port = f"{host_with_port}:{port}"
        path = parts.path.rstrip("/")
        if hostname == "x.com" and path:
            segs = path.split("/")
            if len(segs) >= 2 and segs[1]:
                segs[1] = segs[1].lstrip("@").lower()
                path = "/".join(segs)
        elif hostname in ("youtube.com", "pinterest.com") and path:
            segs = path.split("/")
            if len(segs) >= 2 and segs[1].startswith("@"):
                segs[1] = segs[1].lower()
                path = "/".join(segs)
        return f"{scheme}://{host_with_port}{path}" + (
            f"?{parts.query}" if parts.query else ""
        )
    return value.rstrip("/")


def canonicalize_watch_target_url(url: str) -> str:
    """Canonicalize any HTTP(S) watch target URL across all sources, preserving case-sensitive path IDs."""
    norm = _normalize_url(url)
    if not norm:
        return ""
    parts = urlsplit(norm)
    scheme = parts.scheme.lower()
    if scheme not in ("http", "https") or not parts.netloc:
        return ""
    hostname = (parts.hostname or "").lower()
    if scheme == "http" and hostname not in _LOOPBACK_HOSTS and not re.match(r"^\d+\.\d+\.\d+\.\d+$", hostname):
        return f"https://{parts.netloc}{parts.path}" + (f"?{parts.query}" if parts.query else "")
    return norm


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
        try:
            self.store.deduplicate_watch_targets(canonicalizer=canonicalize_watch_target_url)
        except Exception as exc:
            logger.debug("Initial watch target deduplication skipped: %s", exc)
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

        dead_subscribers: list[tuple[asyncio.AbstractEventLoop | None, asyncio.Queue[dict[str, Any]]]] = []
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

            if loop is not None:
                if loop.is_closed():
                    dead_subscribers.append((loop, queue))
                    continue
                try:
                    loop.call_soon_threadsafe(_deliver)
                except RuntimeError:
                    dead_subscribers.append((loop, queue))
            else:
                _deliver()

        if dead_subscribers:
            dead_queues = {q for _, q in dead_subscribers}
            with self._lock:
                self._sse_subscribers = [
                    (loop, q) for (loop, q) in self._sse_subscribers if q not in dead_queues
                ]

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
        locked = self._is_safe_mode_locked()
        return {
            "creatorWatchEnabled": creator_enabled,
            "musicReleasesEnabled": music_releases,
            "musicPodcastsEnabled": music_podcasts,
            "watchCadenceSeconds": cadence,
            "activeSubscriptions": active_subs,
            "ntfyConfigured": ntfy_configured,
            "targets": self.store.get_health_summary(exclude_nsfw=locked),
        }

    @staticmethod
    def _sanitize_loaded_config(raw: dict[str, Any]) -> dict[str, Any]:
        cfg = _default_config()
        cfg["creatorWatchEnabled"] = bool(raw.get("creatorWatchEnabled", False))
        cfg["creatorWatchExplicitlyConfigured"] = bool(raw.get("creatorWatchExplicitlyConfigured", False))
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
        cfg["quietHoursEnabled"] = bool(raw.get("quietHoursEnabled", False))
        raw_qs = str(raw.get("quietHoursStart") or "23:00").strip()
        cfg["quietHoursStart"] = raw_qs if _HHMM_RE.match(raw_qs) else "23:00"
        raw_qe = str(raw.get("quietHoursEnd") or "07:00").strip()
        cfg["quietHoursEnd"] = raw_qe if _HHMM_RE.match(raw_qe) else "07:00"
        cfg["xAuthenticatedWatchEnabled"] = bool(raw.get("xAuthenticatedWatchEnabled", True))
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
                "creatorWatchExplicitlyConfigured": bool(
                    self._config.get("creatorWatchExplicitlyConfigured", False)
                ),
                "announcementsEnabled": bool(self._config["announcementsEnabled"]),
                "updateAlertsEnabled": bool(self._config["updateAlertsEnabled"]),
                "creatorWatchIntervalMinutes": int(self._config["creatorWatchIntervalMinutes"]),
                "watchCadenceSeconds": int(self._config.get("watchCadenceSeconds", _DEFAULT_WATCH_CADENCE_SECONDS)),
                "discreetLockScreen": bool(self._config["discreetLockScreen"]),
                "quietHoursEnabled": bool(self._config.get("quietHoursEnabled", False)),
                "quietHoursStart": str(self._config.get("quietHoursStart") or "23:00"),
                "quietHoursEnd": str(self._config.get("quietHoursEnd") or "07:00"),
                "xAuthenticatedWatchEnabled": bool(self._config.get("xAuthenticatedWatchEnabled", True)),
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

    def _is_quiet_hours_active_locked(self, now_local: datetime | None = None) -> bool:
        if not self._config.get("quietHoursEnabled", False):
            return False
        start_str = str(self._config.get("quietHoursStart") or "23:00")
        end_str = str(self._config.get("quietHoursEnd") or "07:00")
        start_m = _parse_hhmm_minutes(start_str, 23 * 60)
        end_m = _parse_hhmm_minutes(end_str, 7 * 60)
        if start_m == end_m:
            return False
        ref = now_local if now_local is not None else datetime.now()
        cur_m = ref.hour * 60 + ref.minute
        if start_m < end_m:
            return start_m <= cur_m < end_m
        return cur_m >= start_m or cur_m < end_m

    def is_quiet_hours_active(self, now_local: datetime | None = None) -> bool:
        """Return True if Quiet Hours are enabled and now_local falls inside the configured window."""
        with self._lock:
            return self._is_quiet_hours_active_locked(now_local=now_local)

    def update_config(self, updates: dict[str, Any], safe_mode_enabled: bool | None = None) -> dict[str, Any]:
        with self._lock:
            locked = self._is_safe_mode_locked(safe_mode_enabled)
            for key in (
                "creatorWatchEnabled",
                "announcementsEnabled",
                "updateAlertsEnabled",
                "discreetLockScreen",
                "quietHoursEnabled",
                "xAuthenticatedWatchEnabled",
                "ntfyEnabled",
                "musicReleasesEnabled",
                "musicPodcastsEnabled",
                "musicImportsEnabled",
            ):
                if key in updates and updates[key] is not None:
                    self._config[key] = bool(updates[key])

            if "creatorWatchEnabled" in updates and updates["creatorWatchEnabled"] is not None:
                self._config["creatorWatchExplicitlyConfigured"] = True
            if "creatorWatchExplicitlyConfigured" in updates and updates["creatorWatchExplicitlyConfigured"] is not None:
                self._config["creatorWatchExplicitlyConfigured"] = bool(updates["creatorWatchExplicitlyConfigured"])

            if "quietHoursStart" in updates and updates["quietHoursStart"] is not None:
                self._config["quietHoursStart"] = _validate_hhmm(updates["quietHoursStart"], "quietHoursStart")
            if "quietHoursEnd" in updates and updates["quietHoursEnd"] is not None:
                self._config["quietHoursEnd"] = _validate_hhmm(updates["quietHoursEnd"], "quietHoursEnd")

            if "musicQuietUntil" in updates:
                qval = updates.get("musicQuietUntil")
                self._config["musicQuietUntil"] = str(qval).strip() if isinstance(qval, str) and qval.strip() else None

            if "creatorWatchIntervalMinutes" in updates and updates["creatorWatchIntervalMinutes"] is not None:
                val = int(updates["creatorWatchIntervalMinutes"])
                if val not in _VALID_INTERVALS:
                    raise ValueError("creatorWatchIntervalMinutes must be 15, 30, or 60")
                self._config["creatorWatchIntervalMinutes"] = val

            cadence_changed = False
            new_cadence = _DEFAULT_WATCH_CADENCE_SECONDS
            if "watchCadenceSeconds" in updates and updates["watchCadenceSeconds"] is not None:
                try:
                    cadence = int(updates["watchCadenceSeconds"])
                except (TypeError, ValueError) as exc:
                    raise ValueError("watchCadenceSeconds must be an integer between 60 and 1800") from exc
                if cadence < _MIN_WATCH_CADENCE_SECONDS or cadence > _MAX_WATCH_CADENCE_SECONDS:
                    raise ValueError("watchCadenceSeconds must be between 60 and 1800")
                self._config["watchCadenceSeconds"] = cadence
                cadence_changed = True
                new_cadence = cadence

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
            if cadence_changed:
                try:
                    self.store.apply_cadence_to_active_targets(new_cadence)
                except Exception as exc:
                    logger.debug("Failed to propagate watchCadenceSeconds to active targets: %s", exc)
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
                current = [u for u in current if _normalize_url(u) != normalized]
            self._config["mutedCreators"] = current
            self._save_config()
            result = self.get_config(safe_mode_enabled=safe_mode_enabled)
        # Keep watch_targets.paused synchronized with mutedCreators
        for tk_cand in (f"creator:{normalized}", normalized):
            try:
                existing = self.store.get_target(tk_cand)
                if existing is not None:
                    self.store.upsert_target(tk_cand, paused=bool(muted))
            except Exception:
                pass
        try:
            for row in self.store.list_targets(kind="creator"):
                if _normalize_url(str(row.get("url_or_id") or "")) == normalized:
                    self.store.upsert_target(str(row["target_key"]), paused=bool(muted))
        except Exception:
            pass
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
            "contentKind",
            "sourceId",
            "creatorName",
            "creatorAvatarUrl",
            "itemTitle",
            "qualityBadge",
        ):
            val = item.get(optional_key)
            if isinstance(val, str) and val.strip():
                entry[optional_key] = val.strip()
        raw_prec = str(item.get("publishedAtPrecision") or "").strip()
        if raw_prec in _VALID_DATE_PRECISIONS:
            entry["publishedAtPrecision"] = raw_prec
        for int_key in ("mediaCount", "itemCount"):
            ival = item.get(int_key)
            if isinstance(ival, int) and not isinstance(ival, bool) and ival >= 0:
                entry[int_key] = ival
        if isinstance(item.get("silent"), bool):
            entry["silent"] = item["silent"]
        if isinstance(item.get("groupedItems"), list):
            sanitized_group: list[dict[str, str]] = []
            fallback_kind = str(entry.get("contentKind") or "")
            for g in item["groupedItems"]:
                sg = _sanitize_grouped_item(g, fallback_kind=fallback_kind)
                if sg is not None:
                    sanitized_group.append(sg)
                if len(sanitized_group) >= _MAX_GROUPED_ITEMS:
                    break
            if sanitized_group:
                entry["groupedItems"] = sanitized_group
        if isinstance(item.get("i18nParams"), dict):
            entry["i18nParams"] = dict(item["i18nParams"])

        # 10-minute smart digest grouping for unread creator notifications of same (creatorUrl, contentKind)
        feed = list(self._state.get("feed") or [])
        norm_creator = _normalize_url(str(entry.get("creatorUrl") or ""))
        content_kind = str(entry.get("contentKind") or "").strip().lower()
        if (
            category == "creator"
            and norm_creator
            and content_kind
            and not entry.get("isRead")
        ):
            entry_dt = _parse_iso_utc(entry.get("createdAt")) or now
            match_idx = -1
            for idx, existing in enumerate(feed):
                if existing.get("id") == entry["id"]:
                    match_idx = -1
                    break
                if (
                    existing.get("category") != "creator"
                    or bool(existing.get("isRead"))
                    or _normalize_url(str(existing.get("creatorUrl") or "")) != norm_creator
                    or str(existing.get("contentKind") or "").strip().lower() != content_kind
                ):
                    continue
                ex_dt = _parse_iso_utc(existing.get("createdAt"))
                if ex_dt is None:
                    continue
                if abs((entry_dt - ex_dt).total_seconds()) <= _DIGEST_WINDOW_SECONDS:
                    match_idx = idx
                    break

            if match_idx >= 0:
                existing = dict(feed.pop(match_idx))
                existing_group = [
                    g for g in (
                        _sanitize_grouped_item(x, fallback_kind=content_kind)
                        for x in (existing.get("groupedItems") or [])
                    )
                    if g is not None
                ]
                if not existing_group:
                    synth = _sanitize_grouped_item(
                        {
                            "id": existing.get("id"),
                            "title": existing.get("itemTitle") or existing.get("message") or "",
                            "url": existing.get("watchUrl") or existing.get("creatorUrl") or "",
                            "thumbnailUrl": existing.get("thumbnailUrl") or "",
                            "kind": content_kind,
                            "publishedAt": existing.get("publishedAt") or "",
                            "publishedAtPrecision": existing.get("publishedAtPrecision") or "",
                        },
                        fallback_kind=content_kind,
                    )
                    if synth is not None:
                        existing_group = [synth]

                incoming_group = list(entry.get("groupedItems") or [])
                if not incoming_group:
                    synth_in = _sanitize_grouped_item(
                        {
                            "id": entry.get("id"),
                            "title": entry.get("itemTitle") or entry.get("message") or "",
                            "url": entry.get("watchUrl") or entry.get("creatorUrl") or "",
                            "thumbnailUrl": entry.get("thumbnailUrl") or "",
                            "kind": content_kind,
                            "publishedAt": entry.get("publishedAt") or "",
                            "publishedAtPrecision": entry.get("publishedAtPrecision") or "",
                        },
                        fallback_kind=content_kind,
                    )
                    if synth_in is not None:
                        incoming_group = [synth_in]

                def _gkey(g: dict[str, str]) -> str:
                    return (g.get("url") or g.get("id") or "").strip().lower()

                existing_keys = {_gkey(g) for g in existing_group if _gkey(g)}
                novel_incoming: list[dict[str, str]] = []
                for g in incoming_group:
                    gk = _gkey(g)
                    if gk and gk in existing_keys:
                        continue
                    if gk:
                        existing_keys.add(gk)
                    novel_incoming.append(g)

                merged_group = (novel_incoming + existing_group)[:_MAX_GROUPED_ITEMS]
                prev_count = int(existing.get("itemCount") or len(existing_group) or 1)
                in_count = int(entry.get("itemCount") or len(incoming_group) or 1)
                if novel_incoming:
                    add_n = max(len(novel_incoming), in_count) if len(novel_incoming) == len(incoming_group) else len(novel_incoming)
                    total_count = max(len(merged_group), prev_count + add_n)
                else:
                    total_count = max(len(merged_group), prev_count)

                lead_title = str(
                    entry.get("itemTitle")
                    or (merged_group[0].get("title") if merged_group else "")
                    or existing.get("itemTitle")
                    or ""
                ).strip()
                language = str(self._config.get("language") or "en-US")

                existing["timestamp"] = entry["timestamp"]
                existing["createdAt"] = entry["createdAt"]
                existing["itemCount"] = total_count
                existing["groupedItems"] = merged_group
                existing["message"] = format_digest_message(content_kind, total_count, lead_title, language)
                if lead_title:
                    existing["itemTitle"] = lead_title
                for copy_key in ("watchUrl", "thumbnailUrl", "creatorAvatarUrl", "creatorName", "sourceId", "qualityBadge"):
                    if entry.get(copy_key):
                        existing[copy_key] = entry[copy_key]
                if entry.get("publishedAt"):
                    existing["publishedAt"] = entry["publishedAt"]
                    if entry.get("publishedAtPrecision"):
                        existing["publishedAtPrecision"] = entry["publishedAtPrecision"]
                    else:
                        existing.pop("publishedAtPrecision", None)
                if "mediaCount" in entry:
                    existing["mediaCount"] = entry["mediaCount"]
                if "silent" in entry:
                    existing["silent"] = entry["silent"]
                if entry.get("isNsfw"):
                    existing["isNsfw"] = True

                feed.insert(0, existing)
                self._state["feed"] = feed[:_FEED_LIMIT]
                self._save_state()
                stored_copy = dict(existing)
                self._broadcast_sse("notification", {"notification": stored_copy})
                return stored_copy

        feed = [existing for existing in feed if existing.get("id") != entry["id"]]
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
        effective_item = dict(item)
        if "silent" not in effective_item and self.is_quiet_hours_active():
            effective_item["silent"] = True
        stored = self.add_notification(effective_item, dispatch_push=False)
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

    def mark_read(
        self,
        notification_id: str,
        is_read: bool = True,
        safe_mode_enabled: bool | None = None,
    ) -> int:
        target_id = str(notification_id or "").strip()
        if not target_id:
            return 0
        updated = 0
        with self._lock:
            locked = self._is_safe_mode_locked(safe_mode_enabled)
            music_locked = self._is_music_safe_mode_locked(safe_mode_enabled)
            for item in self._state.get("feed") or []:
                if item.get("id") != target_id:
                    continue
                if (locked and item.get("isNsfw")) or (music_locked and item.get("category") == "music"):
                    return 0
                if bool(item.get("isRead")) != bool(is_read):
                    item["isRead"] = bool(is_read)
                    updated = 1
                    self._save_state()
                break
        if updated:
            self._broadcast_sse("mark_read", {"id": target_id, "isRead": bool(is_read)})
        return updated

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

    def clear_read_only(self, safe_mode_enabled: bool | None = None, *, category: str | None = None) -> int:
        """Remove only read notifications visible under current Safe Mode, preserving unread items."""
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
                if hidden_by_safe_mode or category_mismatch or not item.get("isRead"):
                    kept.append(item)
                else:
                    removed += 1
            if removed:
                self._state["feed"] = kept
                self._save_state()
        if removed:
            self._broadcast_sse("clear", {"removed": removed, "category": category, "readOnly": True})
        return removed

    def on_favorite_changed(
        self,
        url: str,
        favorited: bool,
        profile_data: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Keep SQLite watch_targets synchronized with Profile Hub favorites and wake scheduler."""
        raw_url = str(url or "").strip()
        if not raw_url or raw_url.startswith("demo:"):
            return {"ok": True, "action": "ignored"}
        norm_url = _normalize_url(raw_url)
        if not norm_url:
            return {"ok": True, "action": "ignored"}
        target_key = f"creator:{norm_url}"
        cid_match = _YOUTUBE_CHANNEL_ID_PATH_RE.search(urlsplit(raw_url).path or "")
        yt_cid = cid_match.group(1) if cid_match else ""

        if not favorited:
            deleted = False
            try:
                deleted = self.store.delete_target(target_key, delete_seen=False)
                if not deleted:
                    deleted = self.store.delete_target(norm_url, delete_seen=False)
                if yt_cid and hasattr(self.store, "find_youtube_target_by_channel_id"):
                    by_cid = self.store.find_youtube_target_by_channel_id(yt_cid)
                    if by_cid is not None:
                        other_key = str(by_cid.get("target_key") or "")
                        if other_key and self.store.delete_target(other_key, delete_seen=False):
                            deleted = True
                            target_key = other_key
            except Exception:
                deleted = False
            return {"ok": True, "action": "deleted" if deleted else "absent", "targetKey": target_key}

        existing = None
        try:
            existing = self.store.get_target(target_key)
            if existing is None and yt_cid and hasattr(self.store, "find_youtube_target_by_channel_id"):
                existing = self.store.find_youtube_target_by_channel_id(yt_cid)
                if existing is not None:
                    target_key = str(existing.get("target_key") or target_key)
        except Exception:
            existing = None

        profile = dict(profile_data) if isinstance(profile_data, dict) else {}
        source = str(profile.get("source") or profile.get("platform") or profile.get("site") or "").strip().lower()
        display_name = str(profile.get("name") or profile.get("handle") or norm_url).strip()
        avatar_url = str(profile.get("avatar_url") or profile.get("avatarUrl") or "").strip()

        adapter = "generic_portal"
        tier = "tier_b"
        try:
            from .creator_watch_adapters import adapter_honesty_tier, detect_creator_adapter
            from .x_watch_adapter import get_x_session_status

            adapter = detect_creator_adapter(raw_url, source)
            has_x_session = False
            if adapter == "x_public":
                try:
                    x_stat = get_x_session_status()
                    has_x_session = bool(x_stat.get("connected") or x_stat.get("hasSavedProfile"))
                except Exception:
                    has_x_session = False
            tier = adapter_honesty_tier(adapter, has_x_session=has_x_session)
        except Exception:
            pass

        is_nsfw = False
        try:
            safety = get_content_safety_service()
            cand = {**profile, "url": raw_url, "source": source}
            is_nsfw = bool(safety.classify_creator(cand).is_nsfw)
        except Exception:
            is_nsfw = self._is_creator_url_nsfw(raw_url)

        effective_url = raw_url
        if existing is not None and adapter == "youtube_atom":
            ex_url = str(existing.get("url_or_id") or "").strip()
            if ex_url and _normalize_url(ex_url) == target_key.removeprefix("creator:"):
                effective_url = ex_url

        now_iso = datetime.now(timezone.utc).isoformat()
        try:
            self.store.upsert_target(
                target_key=target_key,
                kind="creator",
                url_or_id=effective_url,
                display_name=display_name,
                source=source or adapter,
                avatar_url=avatar_url,
                adapter=adapter,
                tier=tier,
                is_nsfw=is_nsfw,
                paused=False,
                next_check_at=now_iso,
            )
        except Exception:
            pass

        auto_enabled = False
        with self._lock:
            if not self._config.get("creatorWatchExplicitlyConfigured", False) and not self._config.get(
                "creatorWatchEnabled", False
            ):
                self._config["creatorWatchEnabled"] = True
                self._save_config()
                auto_enabled = True

        self.trigger_scheduler_wakeup("favorite_added")
        return {
            "ok": True,
            "action": "upserted",
            "targetKey": target_key,
            "autoEnabled": auto_enabled,
        }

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
        *,
        ignore_quiet_hours: bool = False,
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
            quiet_active = (not ignore_quiet_hours) and (bool(item.get("silent")) or self._is_quiet_hours_active_locked())
            if quiet_active:
                return {
                    "webPushSent": 0,
                    "webPushPruned": 0,
                    "ntfySent": False,
                    "desktopOsSent": False,
                    "skipped": "quiet_hours",
                    "errors": [],
                }
            discreet = bool(self._config.get("discreetLockScreen", False)) or bool(locked)
            language = str(self._config.get("language") or "pt-BR")
            subscriptions = list(self._state.get("subscriptions") or [])
            ntfy_enabled = bool(self._config.get("ntfyEnabled", False))
            ntfy_server = str(self._config.get("ntfyServerUrl") or "https://ntfy.sh")
            ntfy_topic = str(self._config.get("ntfyTopic") or "")
            ntfy_token = str(self._config.get("ntfyToken") or "")

        # Compute unread visible badgeCount for OS app badge when not discreet
        effective_item = dict(item)
        if not discreet and "badgeCount" not in effective_item:
            with self._lock:
                unread = sum(
                    1
                    for f_it in (self._state.get("feed") or [])
                    if not f_it.get("isRead")
                    and not (locked and f_it.get("isNsfw"))
                    and not (music_locked and f_it.get("category") == "music")
                )
            effective_item["badgeCount"] = unread

        payload = build_external_push_payload(effective_item, discreet=discreet, language=language)
        web_sent = 0
        web_pruned = 0
        ntfy_sent = False
        errors: list[str] = []

        if channel in ("all", "web_push") and subscriptions:
            vapid = self.get_vapid_keys()
            expired_endpoints: list[str] = []
            results = await asyncio.gather(
                *(send_web_push(sub, payload, vapid, client=client) for sub in subscriptions),
                return_exceptions=True,
            )
            for sub, result in zip(subscriptions, results):
                if isinstance(result, BaseException):
                    errors.append(str(result))
                elif result.ok:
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
