"""Linux native desktop notifications, XDG autostart, and systemd --user background service."""

from __future__ import annotations

import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from typing import Any

from src.core.runtime_paths import get_app_base_dir

LINUX_APP_NAME = "ImageX"
LINUX_DESKTOP_FILENAME = "imagex.desktop"
LINUX_SYSTEMD_UNIT_NAME = "imagex.service"
_NOTIFY_TIMEOUT_SECONDS = 2.5
_SYSTEMCTL_TIMEOUT_SECONDS = 3.0


def _atomic_write_text(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".linuxbg_", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_name, path)
    finally:
        if os.path.exists(tmp_name):
            try:
                os.remove(tmp_name)
            except OSError:
                pass


def _config_root(home: Path | None = None) -> Path:
    if home is not None:
        return Path(home) / ".config"
    xdg_config = os.environ.get("XDG_CONFIG_HOME", "").strip()
    if xdg_config:
        return Path(xdg_config)
    return Path.home() / ".config"


def get_xdg_autostart_path(home: Path | None = None) -> Path:
    return _config_root(home) / "autostart" / LINUX_DESKTOP_FILENAME


def get_systemd_user_unit_path(home: Path | None = None) -> Path:
    return _config_root(home) / "systemd" / "user" / LINUX_SYSTEMD_UNIT_NAME


def build_linux_startup_command() -> str:
    """Build the command line used by XDG autostart and systemd --user."""
    if getattr(sys, "frozen", False):
        return f'"{sys.executable}" --background'
    return f'"{sys.executable}" -m src.main --server'


def render_xdg_desktop_entry(command: str | None = None, workdir: Path | None = None) -> str:
    exec_cmd = command or build_linux_startup_command()
    cwd = str((workdir if workdir is not None else get_app_base_dir()).resolve())
    return (
        "[Desktop Entry]\n"
        "Type=Application\n"
        "Version=1.0\n"
        f"Name={LINUX_APP_NAME}\n"
        "Comment=ImageX Background Server and Notifications\n"
        f"Exec={exec_cmd}\n"
        f"Path={cwd}\n"
        "Terminal=false\n"
        "StartupNotify=false\n"
        "X-GNOME-Autostart-enabled=true\n"
    )


def render_systemd_user_unit(command: str | None = None, workdir: Path | None = None) -> str:
    exec_cmd = command or build_linux_startup_command()
    cwd = str((workdir if workdir is not None else get_app_base_dir()).resolve())
    return (
        "[Unit]\n"
        "Description=ImageX Background Server & Notification Engine\n"
        "After=network-online.target\n"
        "Wants=network-online.target\n"
        "\n"
        "[Service]\n"
        "Type=simple\n"
        f"WorkingDirectory={cwd}\n"
        f"ExecStart={exec_cmd}\n"
        "Restart=on-failure\n"
        "RestartSec=5\n"
        "\n"
        "[Install]\n"
        "WantedBy=default.target\n"
    )


def _has_desktop_notification_session(env: dict[str, str] | None = None) -> bool:
    source = env if env is not None else os.environ
    return any(
        bool(str(source.get(var) or "").strip())
        for var in ("DBUS_SESSION_BUS_ADDRESS", "DISPLAY", "WAYLAND_DISPLAY")
    )


def _escape_gvariant_string(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', '\\"').replace("\r", " ").replace("\n", " ")


def send_linux_notification(
    title: str,
    body: str,
    target_url: str | None = None,
    *,
    timeout_ms: int = 5000,
    app_name: str = LINUX_APP_NAME,
    env: dict[str, str] | None = None,
) -> bool:
    """Dispatch a native Linux desktop notification via gdbus, dbus-send, or notify-send.

    Never raises and safely returns False on headless servers or missing desktop daemons.
    """
    if not sys.platform.startswith("linux"):
        return False
    if not _has_desktop_notification_session(env):
        return False

    safe_title = (title or LINUX_APP_NAME).strip()[:120] or LINUX_APP_NAME
    safe_body = (body or "").strip()[:400]
    safe_timeout = max(1000, min(int(timeout_ms), 30000))
    run_env = env if env is not None else None

    # 1. Try notify-send (libnotify) when present — fast and desktop-environment native.
    notify_send_bin = shutil.which("notify-send")
    if notify_send_bin:
        cmd = [
            notify_send_bin,
            "--app-name",
            app_name,
            "-t",
            str(safe_timeout),
            safe_title,
            safe_body,
        ]
        try:
            proc = subprocess.run(
                cmd,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=_NOTIFY_TIMEOUT_SECONDS,
                check=False,
                env=run_env,
            )
            if proc.returncode == 0:
                return True
        except (OSError, subprocess.SubprocessError):
            pass

    # 2. Try gdbus against org.freedesktop.Notifications.Notify.
    gdbus_bin = shutil.which("gdbus")
    if gdbus_bin:
        hints = "{}"
        if target_url and target_url.strip():
            escaped_url = _escape_gvariant_string(target_url.strip())
            hints = f'{{"x-imagex-url": <"{escaped_url}">}}'
        cmd = [
            gdbus_bin,
            "call",
            "--session",
            "--dest",
            "org.freedesktop.Notifications",
            "--object-path",
            "/org/freedesktop/Notifications",
            "--method",
            "org.freedesktop.Notifications.Notify",
            app_name,
            "0",
            "dialog-information",
            safe_title,
            safe_body,
            "[]",
            hints,
            str(safe_timeout),
        ]
        try:
            proc = subprocess.run(
                cmd,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=_NOTIFY_TIMEOUT_SECONDS,
                check=False,
                env=run_env,
            )
            if proc.returncode == 0:
                return True
        except (OSError, subprocess.SubprocessError):
            pass

    # 3. Try dbus-send against org.freedesktop.Notifications.Notify.
    dbus_send_bin = shutil.which("dbus-send")
    if dbus_send_bin:
        cmd = [
            dbus_send_bin,
            "--session",
            "--type=method_call",
            "--dest=org.freedesktop.Notifications",
            "/org/freedesktop/Notifications",
            "org.freedesktop.Notifications.Notify",
            f"string:{app_name}",
            "uint32:0",
            "string:dialog-information",
            f"string:{safe_title}",
            f"string:{safe_body}",
            "array:string:",
            "dict:string:variant:",
            f"int32:{safe_timeout}",
        ]
        try:
            proc = subprocess.run(
                cmd,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=_NOTIFY_TIMEOUT_SECONDS,
                check=False,
                env=run_env,
            )
            if proc.returncode == 0:
                return True
        except (OSError, subprocess.SubprocessError):
            pass

    return False


def _extract_exec_line(content: str, prefix: str) -> str:
    for line in content.splitlines():
        stripped = line.strip()
        if stripped.startswith(prefix):
            return stripped[len(prefix) :].strip()
    return ""


def _run_systemctl_user(args: list[str]) -> bool:
    systemctl_bin = shutil.which("systemctl")
    if not systemctl_bin:
        return False
    try:
        proc = subprocess.run(
            [systemctl_bin, "--user", *args],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=_SYSTEMCTL_TIMEOUT_SECONDS,
            check=False,
        )
        return proc.returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def is_linux_autostart_enabled(home: Path | None = None) -> bool:
    """Return True if either XDG autostart desktop entry or systemd --user unit is enabled."""
    desktop_path = get_xdg_autostart_path(home)
    if desktop_path.is_file():
        try:
            text = desktop_path.read_text(encoding="utf-8", errors="ignore")
            disabled = any(
                line.strip().lower() in ("hidden=true", "x-gnome-autostart-enabled=false")
                for line in text.splitlines()
            )
            if not disabled and bool(_extract_exec_line(text, "Exec=")):
                return True
        except OSError:
            pass

    unit_path = get_systemd_user_unit_path(home)
    if unit_path.is_file():
        try:
            text = unit_path.read_text(encoding="utf-8", errors="ignore")
            if bool(_extract_exec_line(text, "ExecStart=")):
                return True
        except OSError:
            pass

    return False


def get_linux_startup_status(home: Path | None = None) -> dict[str, Any]:
    """Inspect XDG Desktop Autostart and systemd --user unit state on Linux."""
    if not sys.platform.startswith("linux"):
        return {
            "supported": False,
            "registered": False,
            "matchesCurrentCommand": False,
            "disabledByOs": False,
            "disabledByWindows": False,
            "xdgAutostartEnabled": False,
            "systemdUnitInstalled": False,
            "systemdUnitEnabled": False,
            "command": "",
            "expectedCommand": "",
        }

    expected = build_linux_startup_command()
    desktop_path = get_xdg_autostart_path(home)
    unit_path = get_systemd_user_unit_path(home)

    xdg_cmd = ""
    xdg_enabled = False
    if desktop_path.is_file():
        try:
            text = desktop_path.read_text(encoding="utf-8", errors="ignore")
            disabled = any(
                line.strip().lower() in ("hidden=true", "x-gnome-autostart-enabled=false")
                for line in text.splitlines()
            )
            xdg_cmd = _extract_exec_line(text, "Exec=")
            xdg_enabled = bool(xdg_cmd) and not disabled
        except OSError:
            xdg_cmd = ""
            xdg_enabled = False

    unit_cmd = ""
    unit_installed = False
    if unit_path.is_file():
        try:
            text = unit_path.read_text(encoding="utf-8", errors="ignore")
            unit_cmd = _extract_exec_line(text, "ExecStart=")
            unit_installed = bool(unit_cmd)
        except OSError:
            unit_cmd = ""
            unit_installed = False

    systemd_enabled = bool(unit_installed and _run_systemctl_user(["is-enabled", LINUX_SYSTEMD_UNIT_NAME]))
    registered = xdg_enabled or unit_installed
    active_cmd = xdg_cmd or unit_cmd
    matches = bool(active_cmd) and active_cmd.strip() == expected.strip()

    return {
        "supported": True,
        "registered": registered,
        "matchesCurrentCommand": matches,
        "disabledByOs": False,
        "disabledByWindows": False,
        "xdgAutostartEnabled": xdg_enabled,
        "systemdUnitInstalled": unit_installed,
        "systemdUnitEnabled": systemd_enabled,
        "command": active_cmd,
        "expectedCommand": expected,
        "xdgDesktopPath": str(desktop_path),
        "systemdUnitPath": str(unit_path),
    }


def sync_linux_autostart(enabled: bool, *, home: Path | None = None, run_systemctl: bool = True) -> bool:
    """Install or remove XDG autostart entry and systemd --user unit on Linux."""
    if not sys.platform.startswith("linux"):
        return False

    desktop_path = get_xdg_autostart_path(home)
    unit_path = get_systemd_user_unit_path(home)

    try:
        if enabled:
            cmd = build_linux_startup_command()
            workdir = get_app_base_dir()
            _atomic_write_text(desktop_path, render_xdg_desktop_entry(cmd, workdir))
            _atomic_write_text(unit_path, render_systemd_user_unit(cmd, workdir))
            if run_systemctl:
                _run_systemctl_user(["daemon-reload"])
                _run_systemctl_user(["enable", "--now", LINUX_SYSTEMD_UNIT_NAME])
        else:
            if run_systemctl:
                _run_systemctl_user(["disable", "--now", LINUX_SYSTEMD_UNIT_NAME])
            for path in (desktop_path, unit_path):
                if path.exists():
                    try:
                        path.unlink()
                    except OSError:
                        pass
            if run_systemctl:
                _run_systemctl_user(["daemon-reload"])
        return True
    except OSError:
        return False
