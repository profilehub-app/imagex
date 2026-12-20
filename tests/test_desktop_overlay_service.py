"""Tests for Windows Desktop Global Overlay Hotkey, Mouse Keybind, Active-Game Detection, and Conflict Detection."""

from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from src.server.desktop_overlay_router import create_desktop_overlay_router
from src.server.desktop_overlay_service import (
    DEFAULT_OVERLAY_BINDING,
    DesktopOverlayService,
    classify_foreground_window_as_game,
    parse_overlay_binding,
)


def test_parse_keyboard_and_mouse_bindings():
    assert parse_overlay_binding("alt+n")["canonical"] == "Alt+N"
    assert parse_overlay_binding("shift + ctrl + n")["canonical"] == "Ctrl+Shift+N"
    assert parse_overlay_binding("f9")["canonical"] == "F9"
    assert parse_overlay_binding("mouse4") == {
        "canonical": "Mouse4",
        "bindingType": "mouse",
        "modifiers": [],
        "modMask": 0,
        "key": "Mouse4",
        "vk": None,
    }
    assert parse_overlay_binding("Alt + XButton2")["canonical"] == "Alt+Mouse5"
    assert parse_overlay_binding("middle")["canonical"] == "Mouse3"


def test_parse_rejects_unsafe_or_unmodified_keys():
    with pytest.raises(ValueError, match="modifier_required_for_key"):
        parse_overlay_binding("N")
    with pytest.raises(ValueError, match="forbidden_primary_mouse_button"):
        parse_overlay_binding("Mouse1")
    with pytest.raises(ValueError, match="forbidden_primary_mouse_button"):
        parse_overlay_binding("RightClick")


def test_overlay_disabled_by_default(tmp_path: Path):
    svc = DesktopOverlayService(
        config_path=tmp_path / "overlay.json",
        platform="win32",
        hotkey_probe=lambda _m, _v: (True, 0),
        game_detector=lambda: False,
    )
    cfg = svc.get_config()
    assert cfg["enabled"] is False
    assert cfg["registrationStatus"] == "disabled"
    assert cfg["binding"] == DEFAULT_OVERLAY_BINDING


def test_active_game_classifier_blocks_desktop_and_apps_and_accepts_games():
    own_pid = 9999

    # Desktop, taskbar, explorer, browsers, terminals, ImageX itself MUST be rejected
    assert classify_foreground_window_as_game(
        class_name="Progman",
        exe_path=r"C:\Windows\explorer.exe",
        pid=100,
        own_pid=own_pid,
        covers_monitor=True,
        has_caption=False,
    ) is False
    assert classify_foreground_window_as_game(
        class_name="WorkerW",
        exe_path=r"C:\Windows\explorer.exe",
        pid=101,
        own_pid=own_pid,
        covers_monitor=True,
        has_caption=False,
    ) is False
    assert classify_foreground_window_as_game(
        class_name="ConsoleWindowClass",
        exe_path=r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
        pid=102,
        own_pid=own_pid,
        covers_monitor=True,
        has_caption=False,
    ) is False
    assert classify_foreground_window_as_game(
        class_name="Chrome_WidgetWin_1",
        exe_path=r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        pid=103,
        own_pid=own_pid,
        covers_monitor=True,
        has_caption=False,
    ) is False
    assert classify_foreground_window_as_game(
        class_name="WindowsForms10.Window",
        exe_path=r"C:\Program Files\ImageX\ImageX.exe",
        pid=own_pid,
        own_pid=own_pid,
        is_d3d_fullscreen=True,
    ) is False

    # Actual games (Riot/Valorant, Steam, Unreal Engine, D3D Fullscreen, Borderless Windowed) MUST be accepted
    assert classify_foreground_window_as_game(
        class_name="UnrealWindow",
        exe_path=r"C:\Riot Games\VALORANT\live\ShooterGame\Binaries\Win64\VALORANT-Win64-Shipping.exe",
        pid=200,
        own_pid=own_pid,
        covers_monitor=True,
        has_caption=False,
    ) is True
    assert classify_foreground_window_as_game(
        class_name="SDL_app",
        exe_path=r"C:\Program Files (x86)\Steam\steamapps\common\Counter-Strike Global Offensive\game\bin\win64\cs2.exe",
        pid=201,
        own_pid=own_pid,
        covers_monitor=False,
        has_caption=True,
    ) is True
    assert classify_foreground_window_as_game(
        class_name="Engine",
        exe_path=r"D:\Games\MyCustomGame\MyGame.exe",
        pid=202,
        own_pid=own_pid,
        is_d3d_fullscreen=True,
    ) is True
    assert classify_foreground_window_as_game(
        class_name="Engine",
        exe_path=r"D:\Games\MyCustomGame\MyGame.exe",
        pid=203,
        own_pid=own_pid,
        covers_monitor=True,
        has_caption=False,
    ) is True
    # Launchers (Riot Client, Epic Games Launcher, Steam) MUST be rejected even in borderless fullscreen
    assert classify_foreground_window_as_game(
        class_name="RCLIENT",
        exe_path=r"C:\Riot Games\Riot Client\RiotClientUx.exe",
        pid=204,
        own_pid=own_pid,
        covers_monitor=True,
        has_caption=False,
    ) is False
    assert classify_foreground_window_as_game(
        class_name="UnrealWindow",
        exe_path=r"C:\Program Files (x86)\Epic Games\Launcher\Portal\Binaries\Win64\EpicGamesLauncher.exe",
        pid=205,
        own_pid=own_pid,
        covers_monitor=True,
        has_caption=False,
    ) is False
    assert classify_foreground_window_as_game(
        class_name="SDL_app",
        exe_path=r"C:\Program Files (x86)\Steam\steam.exe",
        pid=206,
        own_pid=own_pid,
        covers_monitor=True,
        has_caption=False,
    ) is False


def test_legacy_v1_config_migrates_enabled_to_false_once(tmp_path: Path):
    cfg_path = tmp_path / "overlay.json"
    cfg_path.write_text('{"enabled": true, "binding": "Mouse4", "bindingType": "mouse"}', encoding="utf-8")

    svc1 = DesktopOverlayService(
        config_path=cfg_path,
        platform="win32",
        hotkey_probe=lambda _m, _v: (True, 0),
        game_detector=lambda: False,
    )
    cfg1 = svc1.get_config()
    assert cfg1["enabled"] is False
    assert cfg1["binding"] == "Mouse4"

    # Once user explicitly re-enables under schema v2, reload preserves enabled=True
    svc1.update_config({"enabled": True})
    svc2 = DesktopOverlayService(
        config_path=cfg_path,
        platform="win32",
        hotkey_probe=lambda _m, _v: (True, 0),
        game_detector=lambda: False,
    )
    assert svc2.get_config()["enabled"] is True
    assert svc2.get_config()["binding"] == "Mouse4"


def test_conflict_detection_internal_and_win32_os(tmp_path: Path):
    busy_vks = {ord("N")}

    def fake_probe(mod_mask: int, vk: int) -> tuple[bool, int]:
        if vk in busy_vks:
            return False, 1409
        return True, 0

    svc = DesktopOverlayService(
        config_path=tmp_path / "overlay.json",
        platform="win32",
        hotkey_probe=fake_probe,
        game_detector=lambda: True,
    )
    assert svc.get_config()["binding"] == DEFAULT_OVERLAY_BINDING

    res_ctrl_k = svc.test_binding("Ctrl+K")
    assert res_ctrl_k["conflict"] is True
    assert res_ctrl_k["conflictSource"] == "imagex_internal"

    res_alt_n = svc.test_binding("Alt+N")
    assert res_alt_n["conflict"] is True
    assert res_alt_n["conflictSource"] == "os_or_other_app"
    assert res_alt_n["win32Error"] == 1409

    res_alt_m = svc.test_binding("Alt+M")
    assert res_alt_m["conflict"] is False
    assert res_alt_m["available"] is True

    updated = svc.update_config({"binding": "Mouse4"})
    assert updated["binding"] == "Mouse4"
    assert updated["bindingType"] == "mouse"


def test_overlay_router_endpoints_and_active_game_guard(tmp_path: Path):
    state = {"toggled": 0, "visible": False, "in_game": False}
    hide_calls: list[bool] = []

    def fake_probe(_mod_mask: int, vk: int) -> tuple[bool, int]:
        return (False, 1409) if vk == ord("Z") else (True, 0)

    def fake_toggle() -> bool:
        state["toggled"] += 1
        state["visible"] = not state["visible"]
        return True

    def fake_hide(restore_focus: bool) -> bool:
        hide_calls.append(restore_focus)
        state["visible"] = False
        return True

    svc = DesktopOverlayService(
        config_path=tmp_path / "overlay.json",
        platform="win32",
        hotkey_probe=fake_probe,
        game_detector=lambda: state["in_game"],
    )
    svc.register_controller(
        toggle_overlay=fake_toggle,
        hide_overlay=fake_hide,
        is_overlay_visible=lambda: state["visible"],
    )

    app = FastAPI()
    app.include_router(create_desktop_overlay_router(svc))
    client = TestClient(app)

    # Disabled by default
    cfg = client.get("/api/desktop/overlay/config").json()
    assert cfg["enabled"] is False
    assert cfg["binding"] == "Alt+N"
    assert cfg["supported"] is True

    # Toggle while disabled MUST fail and force-hide
    disabled_toggle = client.post("/api/desktop/overlay/toggle").json()
    assert disabled_toggle["ok"] is False
    assert disabled_toggle["reason"] == "disabled"
    assert state["toggled"] == 0

    # Conflict check still returns 409
    conflict_resp = client.put("/api/desktop/overlay/config", json={"binding": "Alt+Z"})
    assert conflict_resp.status_code == 409
    assert conflict_resp.json()["detail"]["code"] == "HOTKEY_CONFLICT"

    # Enable overlay
    ok_resp = client.put("/api/desktop/overlay/config", json={"binding": "Ctrl+Shift+M", "enabled": True})
    assert ok_resp.status_code == 200
    assert ok_resp.json()["enabled"] is True
    assert ok_resp.json()["binding"] == "Ctrl+Shift+M"

    # Toggle OUTSIDE a game MUST be rejected
    no_game_toggle = client.post("/api/desktop/overlay/toggle").json()
    assert no_game_toggle["ok"] is False
    assert no_game_toggle["reason"] == "no_active_game"
    assert state["toggled"] == 0

    # Explicit Settings preview OUTSIDE a game MUST succeed and toggle overlay open/closed
    preview_open = client.post("/api/desktop/overlay/preview").json()
    assert preview_open["ok"] is True
    assert state["visible"] is True
    assert state["toggled"] == 1
    preview_close = client.post("/api/desktop/overlay/preview").json()
    assert preview_close["ok"] is True
    assert state["visible"] is False
    assert state["toggled"] == 2

    # Toggle INSIDE a game MUST succeed
    state["in_game"] = True
    in_game_toggle = client.post("/api/desktop/overlay/toggle").json()
    assert in_game_toggle["ok"] is True
    assert state["visible"] is True
    assert state["toggled"] == 3

    # Disabling overlay while visible MUST immediately call hide_overlay(restore_focus=False)
    disable_resp = client.put("/api/desktop/overlay/config", json={"enabled": False})
    assert disable_resp.status_code == 200
    assert disable_resp.json()["enabled"] is False
    assert state["visible"] is False
    assert hide_calls[-1] is False

    # Preview while disabled MUST fail
    disabled_preview = client.post("/api/desktop/overlay/preview").json()
    assert disabled_preview["ok"] is False
    assert disabled_preview["reason"] == "disabled"

    # Capture mode
    assert client.post("/api/desktop/overlay/capture", json={"active": True}).json()["active"] is True
    assert svc.is_capture_mode_active() is True
    assert client.post("/api/desktop/overlay/capture", json={"active": False}).json()["active"] is False
    assert svc.is_capture_mode_active() is False

    # Explicit hide endpoints
    assert client.post("/api/desktop/overlay/hide", json={"reason": "blur"}).json()["ok"] is True
    assert client.post("/api/desktop/overlay/hide", json={"reason": "esc"}).json()["ok"] is True
    assert hide_calls[-2:] == [False, True]


def test_main_overlay_host_invariants():
    """Guard against recurring native WinForms/WebView2 overlay regressions in src/main.py."""
    import ast

    main_path = Path(__file__).resolve().parents[1] / "src" / "main.py"
    source = main_path.read_text(encoding="utf-8")
    tree = ast.parse(source, filename=str(main_path))

    # 1. Top-level `import time` must exist so _watch_active_game / _notify_overlay_open never NameError
    top_level_imports = {
        alias.name
        for node in tree.body
        if isinstance(node, ast.Import)
        for alias in node.names
    }
    assert "time" in top_level_imports

    # 2. Overlay host block must not mutate global ctypes.windll.user32 (prevents tray/hotkey collisions)
    overlay_start = source.index("overlay_service = get_desktop_overlay_service()")
    overlay_end = source.index("overlay_service.register_controller(")
    overlay_block = source[overlay_start:overlay_end]
    overlay_code_only = "\n".join(
        line for line in overlay_block.splitlines() if not line.lstrip().startswith("#")
    )
    assert "ctypes.windll.user32" not in overlay_code_only
    assert 'ctypes.WinDLL("user32"' in overlay_code_only

    # 3. Rank 1 WinForms WebView2 warm-up + invisible click-through parking invariants
    assert "def _warmup_overlay_once()" in overlay_block
    assert "def _park_overlay_invisible_ui(" in overlay_block
    assert "WS_EX_TRANSPARENT = 0x00000020" in overlay_block
    assert "overlay_diagnostics.log" in overlay_block
    assert "x=-32000" not in source[source.index("overlay_win = None"):overlay_start]

    # 4. Stability invariants: pure Win32 LWA_ALPHA (never assign native_form.Opacity or
    #    native_form.ShowInTaskbar — ShowInTaskbar triggers WinForms RecreateHandle() and aborts
    #    in-flight EnsureCoreWebView2Async with E_ABORT), HWND_NOTOPMOST on park, CoreWebView2
    #    readiness guard before reveal, overlay_loaded guard before evaluate_js, async close JS
    #    after Win32 park, ParkingWindow owner detach, private _coreWebView2Controller reflection,
    #    async watcher re-assertion with lifecycle logs, dual-trigger deferred warmup,
    #    closing guard, stale-visible resync, non-draggable right-docked window,
    #    and no focus-stealing overlay_win.show() fallback on win32
    overlay_create_block = source[source.index("overlay_win = webview.create_window("):overlay_start]
    assert "easy_drag=False" in overlay_create_block
    assert "draggable=False" in overlay_create_block
    assert "min_size=(1, 1)" in overlay_create_block
    assert "native_form.Opacity =" not in overlay_code_only
    assert "native_form.ShowInTaskbar =" not in overlay_code_only
    assert "WS_EX_TOPMOST |" not in overlay_code_only
    assert "| WS_EX_TOPMOST" not in overlay_code_only
    assert "| WS_EX_TOPMOST)" not in overlay_code_only
    assert "SWP_NOOWNERZORDER = 0x0200" in overlay_code_only
    assert overlay_code_only.count("SWP_NOOWNERZORDER") >= 6
    assert "preview_overlay=" in source
    assert "preview_mode" in overlay_block
    assert "SetLayeredWindowAttributes" in overlay_code_only
    assert "def _set_overlay_alpha(" in overlay_block
    assert "def _mask_overlay_early_ui()" in overlay_block
    assert "def _demote_and_park_win32(" in overlay_block
    assert "HWND_NOTOPMOST" in overlay_code_only
    assert "present_abort_no_core_webview2" in overlay_block
    assert "CoreWebView2InitializationCompleted" in overlay_block
    assert "def _detach_overlay_parking_owner(" in overlay_block
    assert "_coreWebView2Controller" in overlay_block
    assert "NotifyParentWindowPositionChanged" in overlay_block
    assert "def _spawn_deferred_warmup(" in overlay_block
    assert "def _deferred_warmup()" in overlay_block
    assert "overlay_loaded.wait(timeout=12.0)" in overlay_block
    assert "watcher_start" in overlay_block
    assert "watcher_exit" in overlay_block
    assert "SWP_ASYNCWINDOWPOS" in overlay_block
    assert "webview_started" in source
    assert "def _on_overlay_closing(" in overlay_block
    assert "def _is_overlay_actually_visible()" in source
    assert "toggle_resync_stale_visible" in source
    assert "present_returned_no_hwnd" in overlay_block
    assert "diag_logger=_log_overlay_diag" in source
    assert overlay_code_only.index("_force_hide_overlay_win32(expected_seq=hide_seq)") < overlay_code_only.index("imagex:overlay-close")

    # 4b. OverlayNotificationsShell must not emit native OS title tooltips (spawn detached Chrome_WidgetWin_1 popups)
    shell_path = (
        Path(__file__).resolve().parents[1]
        / "frontend-mobile-preview"
        / "src"
        / "components"
        / "layout"
        / "OverlayNotificationsShell.tsx"
    )
    shell_src = shell_path.read_text(encoding="utf-8")
    assert "title={" not in shell_src

    # 5. desktop_overlay_service.py must use isolated WinDLL handles and ready gate before thread ID publish
    svc_path = Path(__file__).resolve().parents[1] / "src" / "server" / "desktop_overlay_service.py"
    svc_src = svc_path.read_text(encoding="utf-8")
    assert "ctypes.windll.user32" not in svc_src
    assert 'ctypes.WinDLL("user32"' in svc_src
    assert "self._listener_ready.set()" in svc_src


def test_custom_steam_library_and_diag_logger_on_blocked_toggle(tmp_path: Path):
    assert classify_foreground_window_as_game(
        class_name="SDL_app",
        exe_path=r"E:\CustomLibrary\steamapps\common\Hades II\Ship\Hades2.exe",
        pid=301,
        own_pid=9999,
        covers_monitor=False,
        has_caption=True,
    ) is True

    diag_events: list[tuple[str, str]] = []
    svc = DesktopOverlayService(
        config_path=tmp_path / "overlay.json",
        platform="win32",
        hotkey_probe=lambda _m, _v: (True, 0),
        game_detector=lambda: False,
    )
    svc.register_controller(
        toggle_overlay=lambda: True,
        hide_overlay=lambda _restore: True,
        is_overlay_visible=lambda: False,
        diag_logger=lambda event, detail: diag_events.append((event, detail)),
    )

    assert svc.toggle_overlay_with_status(require_game=True)["reason"] == "disabled"
    svc.update_config({"enabled": True})
    assert svc.toggle_overlay_with_status(require_game=True)["reason"] == "no_active_game"

    assert ("toggle_blocked", "disabled") in diag_events
    assert ("toggle_blocked", "no_active_game") in diag_events
