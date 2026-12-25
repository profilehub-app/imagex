"""Windows background tray config, per-user Startup registration, and desktop window hooks."""

from __future__ import annotations

import inspect
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
from typing import Any, Callable

from src.core.runtime_paths import get_app_base_dir
from .linux_background_service import (
    get_linux_startup_status,
    send_linux_notification,
    sync_linux_autostart,
)

_VALID_CLOSE_BEHAVIORS = {"ask", "minimize_to_tray", "quit"}
WINDOWS_RUN_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
WINDOWS_STARTUP_APPROVED_KEY = r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run"
_RUN_REG_PATH = WINDOWS_RUN_KEY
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


def get_windows_startup_status() -> dict[str, Any]:
    """Inspect HKCU Run and StartupApproved\\Run to verify real Windows 10/11 autostart state."""
    if sys.platform != "win32":
        return {
            "supported": False,
            "registered": False,
            "matchesCurrentCommand": False,
            "disabledByWindows": False,
            "command": "",
            "expectedCommand": "",
        }

    expected = build_windows_startup_command()
    reg_cmd = ""
    disabled_by_os = False

    try:
        import winreg

        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, WINDOWS_RUN_KEY, 0, winreg.KEY_READ) as key:
                val, _ = winreg.QueryValueEx(key, _RUN_VALUE_NAME)
                if isinstance(val, str):
                    reg_cmd = val
        except (FileNotFoundError, OSError):
            reg_cmd = ""

        try:
            with winreg.OpenKey(
                winreg.HKEY_CURRENT_USER,
                WINDOWS_STARTUP_APPROVED_KEY,
                0,
                winreg.KEY_READ,
            ) as approved_key:
                raw, _ = winreg.QueryValueEx(approved_key, _RUN_VALUE_NAME)
                if isinstance(raw, (bytes, bytearray)) and len(raw) >= 1 and (raw[0] & 1) == 1:
                    disabled_by_os = True
        except (FileNotFoundError, OSError):
            disabled_by_os = False
    except Exception:
        pass

    return {
        "supported": True,
        "registered": bool(reg_cmd),
        "matchesCurrentCommand": bool(reg_cmd) and reg_cmd.strip().lower() == expected.strip().lower(),
        "disabledByWindows": disabled_by_os,
        "command": reg_cmd,
        "expectedCommand": expected,
    }


def sync_windows_startup_registry(enabled: bool) -> bool:
    """Create or delete the per-user Windows Startup registry entry (no admin rights needed)."""
    if sys.platform != "win32":
        return False
    try:
        import winreg

        with winreg.CreateKeyEx(
            winreg.HKEY_CURRENT_USER,
            WINDOWS_RUN_KEY,
            0,
            winreg.KEY_SET_VALUE,
        ) as key:
            if enabled:
                winreg.SetValueEx(key, _RUN_VALUE_NAME, 0, winreg.REG_SZ, build_windows_startup_command())
            else:
                try:
                    winreg.DeleteValue(key, _RUN_VALUE_NAME)
                except FileNotFoundError:
                    pass

        if enabled:
            try:
                with winreg.OpenKey(
                    winreg.HKEY_CURRENT_USER,
                    WINDOWS_STARTUP_APPROVED_KEY,
                    0,
                    winreg.KEY_SET_VALUE,
                ) as approved_key:
                    try:
                        winreg.DeleteValue(approved_key, _RUN_VALUE_NAME)
                    except FileNotFoundError:
                        pass
            except (FileNotFoundError, OSError):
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
        startup_status_fn: Callable[[], dict[str, Any]] | None = None,
    ):
        self._lock = threading.RLock()
        self.data_dir = Path(data_dir) if data_dir is not None else (get_app_base_dir() / "data")
        self.config_path = self.data_dir / "desktop_background_config.json"
        self._startup_sync_fn = startup_sync_fn
        self._startup_status_fn = startup_status_fn
        self._config = self._load_config()
        self._show_window: Callable[[], Any] | None = None
        self._hide_to_tray: Callable[[], Any] | None = None
        self._quit_app: Callable[[], Any] | None = None
        self._send_notification: Callable[..., Any] | None = None

    @staticmethod
    def _os_family() -> str:
        if sys.platform == "win32":
            return "windows"
        if sys.platform.startswith("linux"):
            return "linux"
        return "other"

    def _sync_startup(self, enabled: bool) -> bool:
        if self._startup_sync_fn is not None:
            return self._startup_sync_fn(enabled)
        if sys.platform == "win32":
            return sync_windows_startup_registry(enabled)
        if sys.platform.startswith("linux"):
            return sync_linux_autostart(enabled)
        return False

    def _get_startup_status(self) -> dict[str, Any]:
        if self._startup_status_fn is not None:
            return self._startup_status_fn()
        if sys.platform == "win32":
            return get_windows_startup_status()
        if sys.platform.startswith("linux"):
            return get_linux_startup_status()
        return {
            "supported": False,
            "registered": False,
            "matchesCurrentCommand": False,
            "disabledByWindows": False,
            "disabledByOs": False,
            "command": "",
            "expectedCommand": "",
        }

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
        send_notification: Callable[..., Any] | None = None,
    ) -> None:
        with self._lock:
            self._show_window = show_window
            self._hide_to_tray = hide_to_tray
            self._quit_app = quit_app
            self._send_notification = send_notification

    def has_desktop_controller(self) -> bool:
        with self._lock:
            return self._hide_to_tray is not None or self._show_window is not None

    def reconcile_windows_startup(self) -> dict[str, Any]:
        """Self-heal HKCU Run registration on Windows when enabled and not disabled by OS."""
        if sys.platform != "win32":
            return {"reconciled": False, "status": self._get_startup_status()}
        with self._lock:
            want_startup = bool(self._config.get("startWithWindows", False))
        status = self._get_startup_status()
        reconciled = False
        if want_startup and not status.get("disabledByWindows", False):
            if not status.get("registered", False) or not status.get("matchesCurrentCommand", False):
                if self._sync_startup(True):
                    reconciled = True
                    status = self._get_startup_status()
        return {"reconciled": reconciled, "status": status}

    def get_config(self) -> dict[str, Any]:
        os_family = self._os_family()
        with self._lock:
            saved_start = bool(self._config["startWithWindows"])
            result: dict[str, Any] = {
                "closeBehavior": str(self._config["closeBehavior"]),
                "startWithWindows": saved_start,
                "startWithSystem": saved_start,
                "desktopOsNotificationsEnabled": bool(self._config["desktopOsNotificationsEnabled"]),
                "windowsSupported": os_family == "windows",
                "linuxSupported": os_family == "linux",
                "osFamily": os_family,
                "desktopHostActive": self.has_desktop_controller(),
            }
        if os_family == "windows":
            status = self._get_startup_status()
            disabled_by_os = bool(status.get("disabledByWindows", False))
            result["startupRegistered"] = bool(status.get("registered", False))
            result["startupMatchesCurrent"] = bool(status.get("matchesCurrentCommand", False))
            result["startupDisabledByOs"] = disabled_by_os
            if saved_start and disabled_by_os:
                result["startWithWindows"] = False
                result["startWithSystem"] = False
        elif os_family == "linux":
            status = self._get_startup_status()
            disabled_by_os = bool(status.get("disabledByOs", False))
            result["startupRegistered"] = bool(status.get("registered", False))
            result["startupMatchesCurrent"] = bool(status.get("matchesCurrentCommand", False))
            result["startupDisabledByOs"] = disabled_by_os
            result["xdgAutostartEnabled"] = bool(status.get("xdgAutostartEnabled", False))
            result["systemdUnitInstalled"] = bool(status.get("systemdUnitInstalled", False))
        return result

    def update_config(self, updates: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            if "closeBehavior" in updates and updates["closeBehavior"] is not None:
                val = str(updates["closeBehavior"])
                if val not in _VALID_CLOSE_BEHAVIORS:
                    raise ValueError("closeBehavior must be 'ask', 'minimize_to_tray', or 'quit'")
                self._config["closeBehavior"] = val

            if "desktopOsNotificationsEnabled" in updates and updates["desktopOsNotificationsEnabled"] is not None:
                self._config["desktopOsNotificationsEnabled"] = bool(updates["desktopOsNotificationsEnabled"])

            startup_desired = None
            if "startWithWindows" in updates and updates["startWithWindows"] is not None:
                startup_desired = bool(updates["startWithWindows"])
            elif "startWithSystem" in updates and updates["startWithSystem"] is not None:
                startup_desired = bool(updates["startWithSystem"])

            if startup_desired is not None:
                ok = self._sync_startup(startup_desired)
                if not ok and sys.platform == "win32":
                    raise RuntimeError("Failed to update Windows Startup registration")
                if not ok and sys.platform.startswith("linux"):
                    raise RuntimeError("Failed to update Linux Startup registration")
                self._config["startWithWindows"] = startup_desired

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
        return fn() is not False

    def send_desktop_notification(self, title: str, body: str, target_url: str | None = None) -> bool:
        with self._lock:
            if not self._config.get("desktopOsNotificationsEnabled", True):
                return False
            fn = self._send_notification
        if fn is not None:
            try:
                if target_url is not None:
                    try:
                        sig = inspect.signature(fn)
                        params = list(sig.parameters.values())
                        accepts_target = any(
                            p.kind == inspect.Parameter.VAR_POSITIONAL
                            or p.kind == inspect.Parameter.VAR_KEYWORD
                            or p.name == "target_url"
                            for p in params
                        ) or len(params) >= 3
                    except (TypeError, ValueError):
                        accepts_target = False
                    if accepts_target:
                        result = fn(title, body, target_url=target_url) if any(
                            p.name == "target_url" or p.kind == inspect.Parameter.VAR_KEYWORD
                            for p in inspect.signature(fn).parameters.values()
                        ) else fn(title, body, target_url)
                    else:
                        result = fn(title, body)
                else:
                    result = fn(title, body)
                return result is not False
            except Exception:
                return False
        if sys.platform.startswith("linux"):
            return send_linux_notification(title, body, target_url=target_url)
        return False


_singleton: DesktopBackgroundService | None = None
_singleton_lock = threading.Lock()


def get_desktop_background_service() -> DesktopBackgroundService:
    global _singleton
    with _singleton_lock:
        if _singleton is None:
            _singleton = DesktopBackgroundService()
        return _singleton
