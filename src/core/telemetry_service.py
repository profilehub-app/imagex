"""Privacy-first anonymous install, update, and daily active user telemetry (PostHog HTTP)."""
from __future__ import annotations

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import platform
import sys
import tempfile
import threading
from typing import Any
import urllib.request
import uuid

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


class TelemetryService:
    """Tracks anonymous unique installs, version upgrades, and daily activity without personal data."""

    def __init__(
        self,
        data_dir: Path | None = None,
        api_key: str | None = None,
        host: str | None = None,
    ) -> None:
        self._lock = threading.RLock()
        self.data_dir = Path(data_dir) if data_dir is not None else (get_app_base_dir() / "data")
        self.state_path = self.data_dir / "telemetry.json"
        self._explicit_api_key = api_key
        self._explicit_host = host
        self._state = self._load_or_init_state()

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
                return {
                    "install_id": install_id,
                    "enabled": bool(raw.get("enabled", True)),
                    "first_seen_at": str(raw.get("first_seen_at") or default_state["first_seen_at"]),
                    "last_reported_version": raw.get("last_reported_version") or None,
                    "last_active_date": raw.get("last_active_date") or None,
                }
        except Exception:
            pass
        return default_state

    def _save_state(self) -> None:
        _atomic_write_json(self.state_path, self._state)

    def is_configured(self) -> bool:
        return bool(self._get_api_key())

    def get_config(self) -> dict[str, Any]:
        with self._lock:
            return {
                "enabled": bool(self._state.get("enabled", True)),
                "configured": self.is_configured(),
                "installMode": _detect_install_mode(),
            }

    def set_enabled(self, enabled: bool) -> dict[str, Any]:
        with self._lock:
            self._state["enabled"] = bool(enabled)
            self._save_state()
            return self.get_config()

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
        with urllib.request.urlopen(req, timeout=4) as response:
            status = getattr(response, "status", 200)
            if status is not None and int(status) >= 400:
                raise RuntimeError(f"Telemetry HTTP status {status}")

    def ping_on_startup(self, current_version: str, today_utc: str | None = None) -> list[str]:
        """Synchronously emit due telemetry events, persisting state only when delivery succeeds."""
        today = today_utc or _utc_today_str()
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


_TELEMETRY_SERVICE: TelemetryService | None = None
_TELEMETRY_LOCK = threading.Lock()


def get_telemetry_service() -> TelemetryService:
    global _TELEMETRY_SERVICE
    with _TELEMETRY_LOCK:
        if _TELEMETRY_SERVICE is None:
            _TELEMETRY_SERVICE = TelemetryService()
        return _TELEMETRY_SERVICE
