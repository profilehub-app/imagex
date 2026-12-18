from pathlib import Path
import sys
import types
import pytest

from src.server import desktop_background_service as dbs_mod
from src.server.desktop_background_service import (
    DesktopBackgroundService,
    WINDOWS_RUN_KEY,
    WINDOWS_STARTUP_APPROVED_KEY,
    get_windows_startup_status,
    sync_windows_startup_registry,
)
from src.server.windows_tray import (
    NIF_ICON,
    NIF_MESSAGE,
    NIF_TIP,
    NIM_ADD,
    WindowsTrayManager,
)


def _make_fake_winreg(initial_store: dict[str, dict[str, tuple[object, int]]] | None = None):
    """Build an in-memory winreg module stub for Windows Registry unit tests on any OS."""
    store: dict[str, dict[str, tuple[object, int]]] = {
        k: dict(v) for k, v in (initial_store or {}).items()
    }
    calls: list[tuple] = []

    class _FakeKey:
        def __init__(self, subkey: str):
            self.subkey = subkey

        def __enter__(self):
            return self

        def __exit__(self, exc_type, exc, tb):
            return False

    fake = types.ModuleType("winreg")
    fake.HKEY_CURRENT_USER = 0x80000001
    fake.KEY_READ = 0x20019
    fake.KEY_SET_VALUE = 0x0002
    fake.REG_SZ = 1
    fake.REG_BINARY = 3

    def OpenKey(root, subkey, reserved=0, access=0):
        calls.append(("OpenKey", subkey, access))
        if subkey not in store:
            raise FileNotFoundError(subkey)
        return _FakeKey(subkey)

    def CreateKeyEx(root, subkey, reserved=0, access=0):
        calls.append(("CreateKeyEx", subkey, access))
        store.setdefault(subkey, {})
        return _FakeKey(subkey)

    def QueryValueEx(key, name):
        calls.append(("QueryValueEx", key.subkey, name))
        bucket = store.get(key.subkey, {})
        if name not in bucket:
            raise FileNotFoundError(name)
        return bucket[name]

    def SetValueEx(key, name, reserved, reg_type, value):
        calls.append(("SetValueEx", key.subkey, name, value))
        store.setdefault(key.subkey, {})[name] = (value, reg_type)

    def DeleteValue(key, name):
        calls.append(("DeleteValue", key.subkey, name))
        bucket = store.get(key.subkey, {})
        if name not in bucket:
            raise FileNotFoundError(name)
        del bucket[name]

    fake.OpenKey = OpenKey
    fake.CreateKeyEx = CreateKeyEx
    fake.QueryValueEx = QueryValueEx
    fake.SetValueEx = SetValueEx
    fake.DeleteValue = DeleteValue
    return fake, store, calls


def test_defaults_and_corrupt_config_recovery(tmp_path: Path):
    (tmp_path / "desktop_background_config.json").write_text("{corrupt", encoding="utf-8")
    svc = DesktopBackgroundService(data_dir=tmp_path)
    cfg = svc.get_config()
    assert cfg["closeBehavior"] == "ask"
    assert cfg["startWithWindows"] is False
    assert cfg["desktopOsNotificationsEnabled"] is True


def test_update_config_validates_close_behavior_and_syncs_startup(tmp_path: Path):
    startup_calls: list[bool] = []
    svc = DesktopBackgroundService(
        data_dir=tmp_path,
        startup_sync_fn=lambda enabled: (startup_calls.append(enabled), True)[1],
    )
    updated = svc.update_config({"closeBehavior": "minimize_to_tray", "startWithWindows": True})
    assert updated["closeBehavior"] == "minimize_to_tray"
    assert updated["startWithWindows"] is True
    assert startup_calls == [True]

    updated2 = svc.update_config({"startWithWindows": False})
    assert updated2["startWithWindows"] is False
    assert startup_calls == [True, False]

    with pytest.raises(ValueError):
        svc.update_config({"closeBehavior": "invalid_mode"})


def test_window_controller_actions_and_desktop_notification_hook(tmp_path: Path):
    svc = DesktopBackgroundService(data_dir=tmp_path)
    events: list[tuple] = []
    svc.register_controller(
        show_window=lambda: events.append(("show",)),
        hide_to_tray=lambda: events.append(("hide",)),
        quit_app=lambda: events.append(("quit",)),
        send_notification=lambda title, body: events.append(("notify", title, body)),
    )

    assert svc.perform_action("hide_to_tray") is True
    assert svc.perform_action("show_window") is True
    assert svc.send_desktop_notification("Hello", "World") is True
    assert svc.perform_action("quit") is True
    assert events == [
        ("hide",),
        ("show",),
        ("notify", "Hello", "World"),
        ("quit",),
    ]

    svc.update_config({"desktopOsNotificationsEnabled": False})
    assert svc.send_desktop_notification("Muted", "Should not send") is False


def test_desktop_background_router_endpoints(tmp_path: Path):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from src.server.desktop_background_router import create_desktop_background_router

    startup_calls: list[bool] = []
    actions: list[str] = []
    svc = DesktopBackgroundService(
        data_dir=tmp_path,
        startup_sync_fn=lambda enabled: (startup_calls.append(enabled), True)[1],
    )
    svc.register_controller(
        show_window=lambda: actions.append("show_window"),
        hide_to_tray=lambda: actions.append("hide_to_tray"),
        quit_app=lambda: actions.append("quit"),
    )

    app = FastAPI()
    app.include_router(create_desktop_background_router(svc))
    client = TestClient(app)

    r_get = client.get("/api/desktop/background/config")
    assert r_get.status_code == 200
    assert r_get.json()["closeBehavior"] == "ask"
    assert r_get.json()["desktopHostActive"] is True

    r_put = client.put(
        "/api/desktop/background/config",
        json={"closeBehavior": "minimize_to_tray", "startWithWindows": True},
    )
    assert r_put.status_code == 200
    assert r_put.json()["closeBehavior"] == "minimize_to_tray"
    assert r_put.json()["startWithWindows"] is True
    assert startup_calls == [True]

    r_act = client.post("/api/desktop/background/action", json={"action": "hide_to_tray"})
    assert r_act.status_code == 200
    assert r_act.json() == {"ok": True, "action": "hide_to_tray"}

    r_show = client.post("/api/desktop/show-window")
    assert r_show.status_code == 200
    assert r_show.json() == {"ok": True}
    assert actions == ["hide_to_tray", "show_window"]


async def test_notifications_dispatch_sends_desktop_os_notification(tmp_path: Path, monkeypatch):
    from src.server import notifications_service as notif_mod
    from src.server.notifications_service import NotificationsService

    sent: list[tuple[str, str]] = []
    bg_svc = DesktopBackgroundService(data_dir=tmp_path)
    bg_svc.register_controller(
        show_window=lambda: None,
        hide_to_tray=lambda: None,
        quit_app=lambda: None,
        send_notification=lambda title, body: sent.append((title, body)),
    )
    monkeypatch.setattr(notif_mod, "get_desktop_background_service", lambda: bg_svc)

    notif_svc = NotificationsService(data_dir=tmp_path)
    summary = await notif_svc.dispatch_to_channels(
        {
            "id": "evt_desktop_1",
            "type": "announcement",
            "title": "New Update",
            "message": "Version 2.0 is ready.",
            "target": {"kind": "home"},
            "sensitive": False,
        },
        channel="desktop_os",
    )
    assert summary["desktopOsSent"] is True
    assert sent == [("New Update", "Version 2.0 is ready.")]


def test_get_windows_startup_status_non_windows(monkeypatch):
    monkeypatch.setattr(dbs_mod.sys, "platform", "linux")
    assert get_windows_startup_status() == {
        "supported": False,
        "registered": False,
        "matchesCurrentCommand": False,
        "disabledByWindows": False,
        "command": "",
        "expectedCommand": "",
    }


def test_sync_and_status_windows_registry_createkeyex_and_startup_approved(monkeypatch):
    expected_cmd = r'"C:\Users\Jardiel\AppData\Local\Programs\IMAGEX\IMAGEX.exe" --background'
    fake_winreg, store, calls = _make_fake_winreg(
        {
            # Run key intentionally absent to verify CreateKeyEx creates it.
            WINDOWS_STARTUP_APPROVED_KEY: {
                "ImageX": (bytes([0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]), 3),
            },
        }
    )
    monkeypatch.setattr(dbs_mod.sys, "platform", "win32")
    monkeypatch.setattr(dbs_mod, "build_windows_startup_command", lambda: expected_cmd)
    monkeypatch.setitem(sys.modules, "winreg", fake_winreg)

    before = get_windows_startup_status()
    assert before["supported"] is True
    assert before["registered"] is False
    assert before["matchesCurrentCommand"] is False
    assert before["disabledByWindows"] is True
    assert before["expectedCommand"] == expected_cmd

    assert sync_windows_startup_registry(True) is True
    assert any(c[0] == "CreateKeyEx" and c[1] == WINDOWS_RUN_KEY for c in calls)
    assert store[WINDOWS_RUN_KEY]["ImageX"][0] == expected_cmd
    assert "ImageX" not in store[WINDOWS_STARTUP_APPROVED_KEY]

    after = get_windows_startup_status()
    assert after == {
        "supported": True,
        "registered": True,
        "matchesCurrentCommand": True,
        "disabledByWindows": False,
        "command": expected_cmd,
        "expectedCommand": expected_cmd,
    }

    assert sync_windows_startup_registry(False) is True
    assert "ImageX" not in store[WINDOWS_RUN_KEY]


def test_reconcile_windows_startup_repairs_missing_and_stale_but_respects_os_disable(tmp_path: Path, monkeypatch):
    expected_cmd = r'"C:\Apps\IMAGEX\IMAGEX.exe" --background'
    stale_cmd = r'"C:\OldPath\IMAGEX\IMAGEX.exe" --background'
    fake_winreg, store, _calls = _make_fake_winreg(
        {
            WINDOWS_RUN_KEY: {"ImageX": (stale_cmd, 1)},
        }
    )
    monkeypatch.setattr(dbs_mod.sys, "platform", "win32")
    monkeypatch.setattr(dbs_mod, "build_windows_startup_command", lambda: expected_cmd)
    monkeypatch.setitem(sys.modules, "winreg", fake_winreg)

    svc = DesktopBackgroundService(data_dir=tmp_path)
    svc._config["startWithWindows"] = True
    svc._save_config()

    # Stale path should self-heal automatically.
    res = svc.reconcile_windows_startup()
    assert res["reconciled"] is True
    assert store[WINDOWS_RUN_KEY]["ImageX"][0] == expected_cmd
    assert res["status"]["matchesCurrentCommand"] is True

    # Missing Run entry should also self-heal when not disabled by Windows.
    del store[WINDOWS_RUN_KEY]["ImageX"]
    res2 = svc.reconcile_windows_startup()
    assert res2["reconciled"] is True
    assert store[WINDOWS_RUN_KEY]["ImageX"][0] == expected_cmd

    # If Windows Task Manager disabled ImageX (0x03), reconcile MUST NOT override user's OS choice,
    # and get_config() must truthfully report startWithWindows=False + startupDisabledByOs=True.
    del store[WINDOWS_RUN_KEY]["ImageX"]
    store[WINDOWS_STARTUP_APPROVED_KEY] = {"ImageX": (bytes([0x03, 0x00, 0x00, 0x00]), 3)}
    res3 = svc.reconcile_windows_startup()
    assert res3["reconciled"] is False
    assert "ImageX" not in store[WINDOWS_RUN_KEY]

    cfg = svc.get_config()
    assert cfg["startWithWindows"] is False
    assert cfg["startupDisabledByOs"] is True
    assert cfg["startupRegistered"] is False
    assert cfg["startupMatchesCurrent"] is False


def test_windows_tray_manager_retries_nim_add_and_recovers_on_taskbar_created():
    class _FakeShell32:
        def __init__(self, responses: list[int]):
            self._responses = list(responses)
            self.calls: list[tuple[int, object]] = []

        def Shell_NotifyIconW(self, msg: int, nid_ref: object) -> int:
            self.calls.append((msg, nid_ref))
            return self._responses.pop(0) if self._responses else 1

    class _FakeNid:
        uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP

    sleeps: list[float] = []
    shell32 = _FakeShell32([0, 0, 1])
    nid = _FakeNid()

    ok = WindowsTrayManager._add_tray_icon(
        shell32,
        nid,
        retries=5,
        delay=0.25,
        sleep_fn=sleeps.append,
    )
    assert ok is True
    assert [c[0] for c in shell32.calls] == [NIM_ADD, NIM_ADD, NIM_ADD]
    assert sleeps == [0.25, 0.25]

    # Simulate Explorer restart after a balloon notification mutated uFlags.
    tray = WindowsTrayManager(icon_path=None)
    nid.uFlags = 0x00000010  # NIF_INFO
    tray._nid = nid
    shell32_readd = _FakeShell32([1])

    assert tray._readd_tray_icon(shell32_readd) is True
    assert [c[0] for c in shell32_readd.calls] == [NIM_ADD]
    assert nid.uFlags == (NIF_MESSAGE | NIF_ICON | NIF_TIP)


def test_windows_tray_isolated_win32_context_menu_contract():
    """Guard against global ctypes.windll.user32 argtypes collision (GetCursorPos POINT mismatch)
    and ensure 64-bit Win32 argtypes/restype + WM_CONTEXTMENU support stay intact."""
    import inspect
    import src.server.windows_tray as tray_mod

    source = inspect.getsource(tray_mod)
    assert "ctypes.windll.user32" not in source
    assert "ctypes.windll.shell32" not in source
    assert "ctypes.windll.kernel32" not in source
    assert 'ctypes.WinDLL("user32", use_last_error=True)' in source
    assert "class POINT(" not in source
    assert "wintypes.POINT()" in source
    assert "WM_CONTEXTMENU = 0x007B" in source
    for fn_name in (
        "CreatePopupMenu",
        "AppendMenuW",
        "GetCursorPos",
        "SetForegroundWindow",
        "TrackPopupMenu",
        "PostMessageW",
        "DestroyMenu",
        "CreateWindowExW",
        "Shell_NotifyIconW",
    ):
        assert f"{fn_name}.argtypes" in source
        assert f"{fn_name}.restype" in source
