"""Windows background tray config, per-user Startup registration, and desktop window hooks."""

from __future__ import annotations

import json
import os
from pathlib import Path
import sys
import tempfile
import threading
from typing import Any, Callable

from src.core.runtime_paths import get_app_base_dir

_VALID_CLOSE_BEHAVIORS = {"ask", "minimize_to_tray", "quit"}
_RUN_REG_PATH = r"Software\Microsoft\Windows\CurrentVersion\Run"
_RUN_VALUE_NAME = "ImageX"


def _default_config() -> dict[str, Any]:
    return {
        "closeBehavior": "ask",
        "startWithWindows": False,
        "desktopOsNotificationsEnabled": True,
        "trayHintShown": False,
    }


def _atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".deskbg_", suffix=".tmp", dir=str(path.parent))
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


def build_windows_startup_command() -> str:
    """Build the command line used by HKCU Run to launch ImageX silently in the tray."""
    if getattr(sys, "frozen", False):
        return f'"{sys.executable}" --background'
    py_exe = Path(sys.executable)
    pythonw = py_exe.with_name("pythonw.exe")
    launcher = str(pythonw if pythonw.exists() else py_exe)
    main_script = str((get_app_base_dir() / "src" / "main.py").resolve())
    return f'"{launcher}" "{main_script}" --background'


def sync_windows_startup_registry(enabled: bool) -> bool:
    """Create or delete the per-user Windows Startup registry entry (no admin rights needed)."""
    if sys.platform != "win32":
        return False
    try:
        import winreg

        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, _RUN_REG_PATH, 0, winreg.KEY_SET_VALUE) as key:
            if enabled:
                winreg.SetValueEx(key, _RUN_VALUE_NAME, 0, winreg.REG_SZ, build_windows_startup_command())
            else:
                try:
                    winreg.DeleteValue(key, _RUN_VALUE_NAME)
                except FileNotFoundError:
                    pass
        return True
    except Exception:
        return False


class DesktopBackgroundService:
    """Manages Windows close-to-tray behavior, Startup toggle, and runtime desktop controller."""

    def __init__(
        self,
        data_dir: Path | None = None,
        startup_sync_fn: Callable[[bool], bool] | None = None,
    ):
        self._lock = threading.RLock()
        self.data_dir = Path(data_dir) if data_dir is not None else (get_app_base_dir() / "data")
        self.config_path = self.data_dir / "desktop_background_config.json"
        self._startup_sync_fn = startup_sync_fn or sync_windows_startup_registry
        self._config = self._load_config()
        self._show_window: Callable[[], Any] | None = None
        self._hide_to_tray: Callable[[], Any] | None = None
        self._quit_app: Callable[[], Any] | None = None
        self._send_notification: Callable[[str, str], Any] | None = None

    def _load_config(self) -> dict[str, Any]:
        cfg = _default_config()
        if not self.config_path.exists():
            return cfg
        try:
            raw = json.loads(self.config_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                cb = str(raw.get("closeBehavior") or "ask")
                cfg["closeBehavior"] = cb if cb in _VALID_CLOSE_BEHAVIORS else "ask"
                cfg["startWithWindows"] = bool(raw.get("startWithWindows", False))
                cfg["desktopOsNotificationsEnabled"] = bool(raw.get("desktopOsNotificationsEnabled", True))
                cfg["trayHintShown"] = bool(raw.get("trayHintShown", False))
        except Exception:
            pass
        return cfg

    def _save_config(self) -> None:
        _atomic_write_json(self.config_path, self._config)

    def register_controller(
        self,
        *,
        show_window: Callable[[], Any] | None = None,
        hide_to_tray: Callable[[], Any] | None = None,
        quit_app: Callable[[], Any] | None = None,
        send_notification: Callable[[str, str], Any] | None = None,
    ) -> None:
        with self._lock:
            self._show_window = show_window
            self._hide_to_tray = hide_to_tray
            self._quit_app = quit_app
            self._send_notification = send_notification

    def has_desktop_controller(self) -> bool:
        with self._lock:
            return self._hide_to_tray is not None or self._show_window is not None

    def get_config(self) -> dict[str, Any]:
        with self._lock:
            return {
                "closeBehavior": str(self._config["closeBehavior"]),
                "startWithWindows": bool(self._config["startWithWindows"]),
                "desktopOsNotificationsEnabled": bool(self._config["desktopOsNotificationsEnabled"]),
                "windowsSupported": sys.platform == "win32",
                "desktopHostActive": self.has_desktop_controller(),
            }

    def update_config(self, updates: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            if "closeBehavior" in updates and updates["closeBehavior"] is not None:
                val = str(updates["closeBehavior"])
                if val not in _VALID_CLOSE_BEHAVIORS:
                    raise ValueError("closeBehavior must be 'ask', 'minimize_to_tray', or 'quit'")
                self._config["closeBehavior"] = val

            if "desktopOsNotificationsEnabled" in updates and updates["desktopOsNotificationsEnabled"] is not None:
                self._config["desktopOsNotificationsEnabled"] = bool(updates["desktopOsNotificationsEnabled"])

            if "startWithWindows" in updates and updates["startWithWindows"] is not None:
                desired = bool(updates["startWithWindows"])
                ok = self._startup_sync_fn(desired)
                if not ok and sys.platform == "win32":
                    raise RuntimeError("Failed to update Windows Startup registration")
                self._config["startWithWindows"] = desired

            self._save_config()
            return self.get_config()

    def claim_tray_hint(self) -> bool:
        with self._lock:
            if self._config.get("trayHintShown"):
                return False
            self._config["trayHintShown"] = True
            self._save_config()
            return True

    def perform_action(self, action: str) -> bool:
        with self._lock:
            fn = {
                "show_window": self._show_window,
                "hide_to_tray": self._hide_to_tray,
                "quit": self._quit_app,
            }.get(action)
        if fn is None:
            return False
        fn()
        return True

    def send_desktop_notification(self, title: str, body: str) -> bool:
        with self._lock:
            if not self._config.get("desktopOsNotificationsEnabled", True):
                return False
            fn = self._send_notification
        if fn is None:
            return False
        try:
            fn(title, body)
            return True
        except Exception:
            return False


_singleton: DesktopBackgroundService | None = None
_singleton_lock = threading.Lock()


def get_desktop_background_service() -> DesktopBackgroundService:
    global _singleton
    with _singleton_lock:
        if _singleton is None:
            _singleton = DesktopBackgroundService()
        return _singleton
