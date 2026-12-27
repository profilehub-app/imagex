"""Privacy-first anonymous install, update, and daily active user telemetry (PostHog HTTP)."""
from __future__ import annotations

from datetime import datetime, timezone
import json
import logging
import os
from pathlib import Path
import platform
import ssl
import sys
import tempfile
import threading
from typing import Any
import urllib.error
import urllib.request
import uuid

try:
    import certifi
except ImportError:  # pragma: no cover - fallback only if certifi missing
    certifi = None


def _build_ssl_context() -> ssl.SSLContext:
    if certifi is not None:
        try:
            cafile = certifi.where()
            if cafile and os.path.isfile(cafile):
                return ssl.create_default_context(cafile=cafile)
        except (OSError, ssl.SSLError) as exc:
            logging.getLogger(__name__).debug("Falling back to system SSL certs for telemetry: %s", exc)
    return ssl.create_default_context()

from src.core.runtime_paths import get_app_base_dir, is_installed_app

DEFAULT_POSTHOG_API_KEY = "phc_Ba9K6aABq5NRbozcjvqk8XizKA6gwoyjoGS8LWq6nERA"
DEFAULT_POSTHOG_HOST = "https://us.i.posthog.com"


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def _utc_today_str() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


def _detect_install_mode() -> str:
    if is_installed_app():
        return "installed"
    if getattr(sys, "frozen", False):
        return "portable"
    return "source"


def _atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".telemetry_", suffix=".tmp", dir=str(path.parent))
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


ALLOWED_CLIENT_PLATFORMS = frozenset({
    "windows_desktop",
    "web_desktop",
    "android_apk",
    "android_pwa",
    "android_web",
    "ios_pwa",
    "ios_web",
    "unknown",
})
MAX_TRACKED_CLIENT_ENTRIES = 64


def _normalize_client_platform(raw: str | None) -> str:
    value = str(raw or "").strip().lower()
    return value if value in ALLOWED_CLIENT_PLATFORMS else "unknown"


def _sanitize_client_id(raw: str | None, fallback: str) -> str:
    candidate = str(raw or "").strip()
    if 8 <= len(candidate) <= 64 and all(c.isalnum() or c in "-_" for c in candidate):
        return candidate
    return fallback


class TelemetryService:
    """Tracks anonymous unique installs, version upgrades, opt-outs, and daily per-platform activity without personal data."""

    def __init__(
        self,
        data_dir: Path | None = None,
        api_key: str | None = None,
        host: str | None = None,
        allow_source_mode: bool | None = None,
    ) -> None:
        self._lock = threading.RLock()
        self._in_flight_client_pings: set[tuple[str, str]] = set()
        self.data_dir = Path(data_dir) if data_dir is not None else (get_app_base_dir() / "data")
        self.state_path = self.data_dir / "telemetry.json"
        self._explicit_api_key = api_key
        self._explicit_host = host
        self._explicit_allow_source_mode = allow_source_mode
        self._state = self._load_or_init_state()

    def _allow_source_mode(self) -> bool:
        if self._explicit_allow_source_mode is not None:
            return bool(self._explicit_allow_source_mode)
        raw = (os.environ.get("IMAGEX_TELEMETRY_ALLOW_SOURCE") or "").strip().lower()
        return raw in ("1", "true", "yes", "on")

    def _get_api_key(self) -> str:
        if self._explicit_api_key is not None:
            return self._explicit_api_key.strip()
        env_key = os.environ.get("IMAGEX_POSTHOG_API_KEY")
        if env_key is not None:
            return env_key.strip()
        return DEFAULT_POSTHOG_API_KEY.strip()

    def _get_host(self) -> str:
        if self._explicit_host is not None:
            raw = self._explicit_host.strip()
        else:
            raw = (os.environ.get("IMAGEX_POSTHOG_HOST") or DEFAULT_POSTHOG_HOST).strip()
        return (raw or DEFAULT_POSTHOG_HOST).rstrip("/")

    def _load_or_init_state(self) -> dict[str, Any]:
        default_state: dict[str, Any] = {
            "install_id": str(uuid.uuid4()),
            "enabled": True,
            "first_seen_at": _utc_now_iso(),
            "last_reported_version": None,
            "last_active_date": None,
            "client_last_active": {},
            "pending_disabled_event": None,
        }
        if not self.state_path.exists():
            try:
                _atomic_write_json(self.state_path, default_state)
            except Exception:
                pass
            return default_state

        try:
            raw = json.loads(self.state_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                install_id = str(raw.get("install_id") or "").strip()
                if not install_id:
                    install_id = default_state["install_id"]
                raw_clients = raw.get("client_last_active")
                client_last_active: dict[str, str] = {}
                if isinstance(raw_clients, dict):
                    for k, v in raw_clients.items():
                        if isinstance(k, str) and isinstance(v, str) and k and v:
                            client_last_active[k] = v
                raw_pending = raw.get("pending_disabled_event")
                pending_disabled = raw_pending if isinstance(raw_pending, dict) else None
                return {
                    "install_id": install_id,
                    "enabled": bool(raw.get("enabled", True)),
                    "first_seen_at": str(raw.get("first_seen_at") or default_state["first_seen_at"]),
                    "last_reported_version": raw.get("last_reported_version") or None,
                    "last_active_date": raw.get("last_active_date") or None,
                    "client_last_active": client_last_active,
                    "pending_disabled_event": pending_disabled,
                }
        except Exception:
            pass
        return default_state

    def _save_state(self) -> None:
        _atomic_write_json(self.state_path, self._state)

    def _prune_client_last_active(self) -> None:
        entries = self._state.get("client_last_active")
        if not isinstance(entries, dict) or len(entries) <= MAX_TRACKED_CLIENT_ENTRIES:
            return
        # Keep the newest entries by ISO date string
        sorted_items = sorted(entries.items(), key=lambda kv: str(kv[1]), reverse=True)
        self._state["client_last_active"] = dict(sorted_items[:MAX_TRACKED_CLIENT_ENTRIES])

    def is_configured(self) -> bool:
        if _detect_install_mode() == "source" and not self._allow_source_mode():
            return False
        return bool(self._get_api_key())

    def get_config(self) -> dict[str, Any]:
        with self._lock:
            return {
                "enabled": bool(self._state.get("enabled", True)),
                "configured": self.is_configured(),
                "installMode": _detect_install_mode(),
            }

    def set_enabled(
        self,
        enabled: bool,
        current_version: str | None = None,
        client_platform: str | None = None,
        *,
        emit_change_event: bool = True,
        async_emit: bool = True,
    ) -> dict[str, Any]:
        event_to_emit: tuple[str, str, dict[str, Any]] | None = None
        with self._lock:
            was_enabled = bool(self._state.get("enabled", True))
            new_enabled = bool(enabled)
            self._state["enabled"] = new_enabled

            if emit_change_event and self.is_configured() and was_enabled != new_enabled:
                event_name = "telemetry_disabled" if not new_enabled else "telemetry_enabled"
                props: dict[str, Any] = {
                    "$ip": None,
                    "$process_person_profile": False,
                    "version": str(current_version or self._state.get("last_reported_version") or "unknown"),
                    "install_mode": _detect_install_mode(),
                    "os": platform.system().lower(),
                }
                if client_platform is not None:
                    props["client_platform"] = _normalize_client_platform(client_platform)
                if not new_enabled:
                    self._state["pending_disabled_event"] = dict(props)
                else:
                    self._state["pending_disabled_event"] = None
                event_to_emit = (event_name, str(self._state["install_id"]), props)
            elif new_enabled:
                self._state["pending_disabled_event"] = None

            self._save_state()
            config = self.get_config()

        if event_to_emit is not None:
            event_name, distinct_id, props = event_to_emit

            def _deliver() -> None:
                try:
                    self._send_event(event_name, distinct_id, props)
                    if event_name == "telemetry_disabled":
                        with self._lock:
                            if (
                                not self._state.get("enabled", True)
                                and self._state.get("pending_disabled_event") == props
                            ):
                                self._state["pending_disabled_event"] = None
                                try:
                                    self._save_state()
                                except Exception:
                                    pass
                except Exception:
                    # Keep pending_disabled_event on disk for a single future retry if offline.
                    pass

            if async_emit:
                thread = threading.Thread(
                    target=_deliver,
                    name=f"imagex-{event_name}",
                    daemon=True,
                )
                thread.start()
            else:
                _deliver()

        return config

    def determine_events(
        self,
        current_version: str,
        today_utc: str | None = None,
    ) -> list[tuple[str, dict[str, Any]]]:
        """Compute which anonymous lifecycle events should be emitted for this startup."""
        with self._lock:
            if not self._state.get("enabled", True) or not self.is_configured():
                return []

            today = today_utc or _utc_today_str()
            base_props = {
                "$ip": None,
                "$process_person_profile": False,
                "version": current_version,
                "install_mode": _detect_install_mode(),
                "os": platform.system().lower(),
            }

            events: list[tuple[str, dict[str, Any]]] = []
            last_version = self._state.get("last_reported_version")
            if last_version is None:
                events.append(("app_installed", dict(base_props)))
            elif last_version != current_version:
                events.append(
                    (
                        "app_updated",
                        {
                            **base_props,
                            "previous_version": str(last_version),
                        },
                    )
                )

            if self._state.get("last_active_date") != today:
                events.append(("app_active", dict(base_props)))

            return events

    def _send_event(self, event_name: str, distinct_id: str, properties: dict[str, Any]) -> None:
        api_key = self._get_api_key()
        if not api_key:
            return
        url = f"{self._get_host()}/capture/"
        body = json.dumps(
            {
                "api_key": api_key,
                "event": event_name,
                "distinct_id": distinct_id,
                "properties": properties,
            },
            ensure_ascii=False,
        ).encode("utf-8")
        req = urllib.request.Request(
            url,
            data=body,
            headers={
                "Content-Type": "application/json",
                "User-Agent": "IMAGEX-Desktop-Telemetry",
            },
            method="POST",
        )
        try:
            response_ctx = urllib.request.urlopen(req, timeout=4, context=_build_ssl_context())
        except urllib.error.URLError as exc:
            if isinstance(getattr(exc, "reason", None), ssl.SSLCertVerificationError) and certifi is not None:
                response_ctx = urllib.request.urlopen(req, timeout=4, context=ssl.create_default_context())
            else:
                raise
        except ssl.SSLCertVerificationError:
            if certifi is not None:
                response_ctx = urllib.request.urlopen(req, timeout=4, context=ssl.create_default_context())
            else:
                raise
        with response_ctx as response:
            status = getattr(response, "status", 200)
            if status is not None and int(status) >= 400:
                raise RuntimeError(f"Telemetry HTTP status {status}")

    def ping_on_startup(self, current_version: str, today_utc: str | None = None) -> list[str]:
        """Synchronously emit due telemetry events, persisting state only when delivery succeeds."""
        today = today_utc or _utc_today_str()

        # If telemetry was disabled while offline, flush the single pending opt-out signal once.
        pending_disabled: tuple[str, dict[str, Any]] | None = None
        with self._lock:
            if (
                not self._state.get("enabled", True)
                and self.is_configured()
                and isinstance(self._state.get("pending_disabled_event"), dict)
            ):
                pending_disabled = (
                    str(self._state["install_id"]),
                    dict(self._state["pending_disabled_event"]),
                )

        if pending_disabled is not None:
            distinct_id, props = pending_disabled
            try:
                self._send_event("telemetry_disabled", distinct_id, props)
                with self._lock:
                    self._state["pending_disabled_event"] = None
                    try:
                        self._save_state()
                    except Exception:
                        pass
                return ["telemetry_disabled"]
            except Exception:
                return []

        events = self.determine_events(current_version, today_utc=today)
        if not events:
            return []

        with self._lock:
            distinct_id = str(self._state["install_id"])

        sent: list[str] = []
        state_dirty = False
        for event_name, props in events:
            try:
                self._send_event(event_name, distinct_id, props)
                sent.append(event_name)
                with self._lock:
                    if event_name in ("app_installed", "app_updated"):
                        self._state["last_reported_version"] = current_version
                        state_dirty = True
                    elif event_name == "app_active":
                        self._state["last_active_date"] = today
                        state_dirty = True
            except Exception:
                # Fail silently: never block startup or surface network noise to the user.
                continue

        if state_dirty:
            with self._lock:
                try:
                    self._save_state()
                except Exception:
                    pass
        return sent

    def ping_on_startup_async(self, current_version: str) -> None:
        """Fire-and-forget daemon thread so server startup never waits on network telemetry."""
        thread = threading.Thread(
            target=self.ping_on_startup,
            args=(current_version,),
            name="imagex-telemetry-ping",
            daemon=True,
        )
        thread.start()

    def ping_client_activity(
        self,
        client_id: str,
        client_platform: str,
        current_version: str,
        *,
        is_standalone: bool = False,
        used_offline: bool = False,
        today_utc: str | None = None,
    ) -> list[str]:
        """Emit at most one anonymous daily `client_active` event per device/platform (concurrency-safe)."""
        today = today_utc or _utc_today_str()
        with self._lock:
            if not self._state.get("enabled", True) or not self.is_configured():
                return []
            install_id = str(self._state["install_id"])
            safe_platform = _normalize_client_platform(client_platform)
            safe_client_id = _sanitize_client_id(client_id, fallback=install_id)
            dedup_key = f"{safe_client_id}:{safe_platform}"
            in_flight_key = (dedup_key, today)
            clients = self._state.setdefault("client_last_active", {})
            if clients.get(dedup_key) == today or in_flight_key in self._in_flight_client_pings:
                return []

            self._in_flight_client_pings.add(in_flight_key)
            props: dict[str, Any] = {
                "$ip": None,
                "$process_person_profile": False,
                "version": str(current_version),
                "install_mode": _detect_install_mode(),
                "server_os": platform.system().lower(),
                "client_platform": safe_platform,
                "is_standalone": bool(is_standalone),
                "used_offline": bool(used_offline),
                "server_install_id": install_id,
            }

        try:
            self._send_event("client_active", safe_client_id, props)
        except Exception:
            return []
        finally:
            with self._lock:
                self._in_flight_client_pings.discard(in_flight_key)

        with self._lock:
            clients = self._state.setdefault("client_last_active", {})
            clients[dedup_key] = today
            self._prune_client_last_active()
            try:
                self._save_state()
            except Exception:
                pass
        return ["client_active"]

    def ping_client_activity_async(
        self,
        client_id: str,
        client_platform: str,
        current_version: str,
        *,
        is_standalone: bool = False,
        used_offline: bool = False,
    ) -> dict[str, Any]:
        """Non-blocking client platform ping for HTTP endpoints."""
        with self._lock:
            enabled = bool(self._state.get("enabled", True))
            configured = self.is_configured()
            safe_platform = _normalize_client_platform(client_platform)

        if enabled and configured:
            thread = threading.Thread(
                target=self.ping_client_activity,
                kwargs={
                    "client_id": client_id,
                    "client_platform": safe_platform,
                    "current_version": current_version,
                    "is_standalone": bool(is_standalone),
                    "used_offline": bool(used_offline),
                },
                name="imagex-telemetry-client-ping",
                daemon=True,
            )
            thread.start()

        return {
            "accepted": bool(enabled and configured),
            "enabled": enabled,
            "configured": configured,
            "client_platform": safe_platform,
        }


_TELEMETRY_SERVICE: TelemetryService | None = None
_TELEMETRY_LOCK = threading.Lock()


def get_telemetry_service() -> TelemetryService:
    global _TELEMETRY_SERVICE
    with _TELEMETRY_LOCK:
        if _TELEMETRY_SERVICE is None:
            _TELEMETRY_SERVICE = TelemetryService()
        return _TELEMETRY_SERVICE
