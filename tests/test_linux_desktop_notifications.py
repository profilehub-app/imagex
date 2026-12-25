from __future__ import annotations

from pathlib import Path
import subprocess
import types
import pytest

from src.server import desktop_background_service as dbs_mod
from src.server import linux_background_service as lbs_mod
from src.server.desktop_background_service import DesktopBackgroundService
from src.server.linux_background_service import (
    build_linux_startup_command,
    get_linux_startup_status,
    get_systemd_user_unit_path,
    get_xdg_autostart_path,
    is_linux_autostart_enabled,
    send_linux_notification,
    sync_linux_autostart,
)
from src.server.windows_tray import WindowsTrayManager


def test_send_linux_notification_headless_returns_false_without_subprocess(monkeypatch):
    monkeypatch.setattr(lbs_mod.sys, "platform", "linux")
    called = False

    def _boom(*args, **kwargs):
        nonlocal called
        called = True
        raise AssertionError("subprocess.run should not be called on headless server")

    monkeypatch.setattr(lbs_mod.subprocess, "run", _boom)
    assert send_linux_notification("Title", "Body", env={}) is False
    assert called is False


def test_send_linux_notification_non_linux_returns_false(monkeypatch):
    monkeypatch.setattr(lbs_mod.sys, "platform", "win32")
    assert send_linux_notification("Title", "Body", env={"DISPLAY": ":0"}) is False


def test_send_linux_notification_prefers_notify_send_and_falls_back_to_gdbus_and_dbus_send(monkeypatch):
    monkeypatch.setattr(lbs_mod.sys, "platform", "linux")
    env = {"DBUS_SESSION_BUS_ADDRESS": "unix:path=/run/user/1000/bus"}
    commands: list[list[str]] = []

    def _ok_run(cmd, **kwargs):
        commands.append(list(cmd))
        assert kwargs.get("timeout", 0) > 0
        return types.SimpleNamespace(returncode=0)

    # 1. notify-send available
    monkeypatch.setattr(lbs_mod.shutil, "which", lambda name: "/usr/bin/notify-send" if name == "notify-send" else None)
    monkeypatch.setattr(lbs_mod.subprocess, "run", _ok_run)
    assert send_linux_notification("ImageX", "New track", target_url="/#/music-lab", env=env) is True
    assert commands[-1][0] == "/usr/bin/notify-send"

    # 2. gdbus fallback when notify-send missing
    monkeypatch.setattr(lbs_mod.shutil, "which", lambda name: "/usr/bin/gdbus" if name == "gdbus" else None)
    assert send_linux_notification("ImageX", "New post", target_url="/#/profile-hub?url=abc", env=env) is True
    assert commands[-1][0] == "/usr/bin/gdbus"
    assert "org.freedesktop.Notifications.Notify" in commands[-1]

    # 3. dbus-send fallback when notify-send and gdbus missing
    monkeypatch.setattr(lbs_mod.shutil, "which", lambda name: "/usr/bin/dbus-send" if name == "dbus-send" else None)
    assert send_linux_notification("ImageX", "Download complete", env=env) is True
    assert commands[-1][0] == "/usr/bin/dbus-send"
    assert "org.freedesktop.Notifications.Notify" in commands[-1]


def test_send_linux_notification_handles_subprocess_timeout_cleanly(monkeypatch):
    monkeypatch.setattr(lbs_mod.sys, "platform", "linux")
    monkeypatch.setattr(lbs_mod.shutil, "which", lambda name: f"/usr/bin/{name}")

    def _timeout(*args, **kwargs):
        raise subprocess.TimeoutExpired(cmd=args[0], timeout=2.5)

    monkeypatch.setattr(lbs_mod.subprocess, "run", _timeout)
    assert send_linux_notification("ImageX", "Timeout test", env={"DISPLAY": ":0"}) is False


def test_linux_autostart_xdg_and_systemd_lifecycle(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(lbs_mod.sys, "platform", "linux")
    monkeypatch.setattr(lbs_mod.shutil, "which", lambda _name: None)

    assert is_linux_autostart_enabled(home=tmp_path) is False
    before = get_linux_startup_status(home=tmp_path)
    assert before["supported"] is True
    assert before["registered"] is False

    assert sync_linux_autostart(True, home=tmp_path, run_systemctl=False) is True

    desktop_file = get_xdg_autostart_path(home=tmp_path)
    unit_file = get_systemd_user_unit_path(home=tmp_path)
    assert desktop_file.is_file()
    assert unit_file.is_file()

    desktop_text = desktop_file.read_text(encoding="utf-8")
    unit_text = unit_file.read_text(encoding="utf-8")
    expected_cmd = build_linux_startup_command()
    assert "-m src.main --server" in expected_cmd
    assert f"Exec={expected_cmd}" in desktop_text
    assert f"ExecStart={expected_cmd}" in unit_text

    assert is_linux_autostart_enabled(home=tmp_path) is True
    after = get_linux_startup_status(home=tmp_path)
    assert after["registered"] is True
    assert after["matchesCurrentCommand"] is True
    assert after["xdgAutostartEnabled"] is True
    assert after["systemdUnitInstalled"] is True

    assert sync_linux_autostart(False, home=tmp_path, run_systemctl=False) is True
    assert not desktop_file.exists()
    assert not unit_file.exists()
    assert is_linux_autostart_enabled(home=tmp_path) is False


def test_build_linux_startup_command_frozen(monkeypatch):
    monkeypatch.setattr(lbs_mod.sys, "frozen", True, raising=False)
    monkeypatch.setattr(lbs_mod.sys, "executable", "/opt/imagex/imagex")
    assert build_linux_startup_command() == '"/opt/imagex/imagex" --background'


def test_desktop_background_service_linux_facade(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(dbs_mod.sys, "platform", "linux")
    monkeypatch.setattr(lbs_mod.sys, "platform", "linux")

    synced: list[bool] = []
    sent: list[tuple[str, str, str | None]] = []

    monkeypatch.setattr(
        dbs_mod,
        "sync_linux_autostart",
        lambda enabled: (synced.append(enabled), True)[1],
    )
    monkeypatch.setattr(
        dbs_mod,
        "get_linux_startup_status",
        lambda: {
            "supported": True,
            "registered": bool(synced and synced[-1]),
            "matchesCurrentCommand": True,
            "disabledByOs": False,
            "xdgAutostartEnabled": bool(synced and synced[-1]),
            "systemdUnitInstalled": bool(synced and synced[-1]),
        },
    )
    monkeypatch.setattr(
        dbs_mod,
        "send_linux_notification",
        lambda title, body, target_url=None: (sent.append((title, body, target_url)), True)[1],
    )

    svc = DesktopBackgroundService(data_dir=tmp_path)
    cfg = svc.get_config()
    assert cfg["linuxSupported"] is True
    assert cfg["windowsSupported"] is False
    assert cfg["osFamily"] == "linux"
    assert cfg["startWithSystem"] is False

    updated = svc.update_config({"startWithSystem": True})
    assert updated["startWithSystem"] is True
    assert updated["startWithWindows"] is True
    assert updated["startupRegistered"] is True
    assert synced == [True]

    assert svc.send_desktop_notification("Release", "New album", target_url="/#/music-lab") is True
    assert sent == [("Release", "New album", "/#/music-lab")]

    svc.update_config({"desktopOsNotificationsEnabled": False})
    assert svc.send_desktop_notification("Muted", "Ignored", target_url="/#/") is False
    assert len(sent) == 1


def test_windows_tray_balloon_click_supports_callback_and_deep_link():
    events: list[tuple[str, str | None]] = []
    tray = WindowsTrayManager(
        icon_path=None,
        on_open=lambda: events.append(("open", None)),
        on_navigate=lambda url: events.append(("navigate", url)),
    )

    # 1. Default behavior with target_url focuses window and navigates.
    tray._pending_notification_url = "/#/music-lab?screen=library"
    tray._pending_notification_click = None
    tray._handle_balloon_click()
    assert events == [("open", None), ("navigate", "/#/music-lab?screen=library")]

    # 2. Explicit 1-arg on_click receives target_url.
    events.clear()
    tray._pending_notification_url = "/#/profile-hub?url=creator"
    tray._pending_notification_click = lambda url: events.append(("custom", url))
    tray._handle_balloon_click()
    assert events == [("custom", "/#/profile-hub?url=creator")]

    # 3. Explicit 0-arg on_click still works cleanly.
    events.clear()
    tray._pending_notification_url = "/#/watch?id=1"
    tray._pending_notification_click = lambda: events.append(("custom0", None))
    tray._handle_balloon_click()
    assert events == [("custom0", None)]
