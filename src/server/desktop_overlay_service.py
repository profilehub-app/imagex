"""Windows Desktop Global Overlay Hotkey & Mouse Keybind Service.

Provides:
- Persistent config (enabled, binding, bindingType) in data/desktop_overlay_config.json
- Canonical keybind parser supporting keyboard combos (default Alt+N) AND gamer mouse
  buttons (Mouse3/Middle, Mouse4/XButton1, Mouse5/XButton2, with optional modifiers)
- Thread-safe automatic conflict detection against ImageX internal shortcuts and live
  Windows OS / third-party app registrations via user32.RegisterHotKey
- Dedicated Win32 message-pump thread with explicit 64-bit ctypes argtypes/restype,
  non-blocking WH_MOUSE_LL short-circuit (for 1000Hz-8000Hz gamer mice, zero DLL injection),
  and safe capture-mode suppression with TTL while the user records a new shortcut.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import queue
import sys
import tempfile
import threading
import time
from typing import Any, Callable

from src.core.runtime_paths import get_app_base_dir

DEFAULT_OVERLAY_BINDING = "Alt+N"

# Win32 constants
MOD_ALT = 0x0001
MOD_CONTROL = 0x0002
MOD_SHIFT = 0x0004
MOD_WIN = 0x0008
MOD_NOREPEAT = 0x4000

WM_HOTKEY = 0x0312
WM_QUIT = 0x0012
WM_APP_RELOAD = 0x8001

WH_MOUSE_LL = 14
WM_MBUTTONDOWN = 0x0207
WM_XBUTTONDOWN = 0x020B
XBUTTON1 = 0x0001
XBUTTON2 = 0x0002

VK_SHIFT = 0x10
VK_CONTROL = 0x11
VK_MENU = 0x12
VK_LWIN = 0x5B
VK_RWIN = 0x5C

ERROR_HOTKEY_ALREADY_REGISTERED = 1409

_MODIFIER_ORDER = ("Ctrl", "Alt", "Shift", "Win")
_MODIFIER_ALIASES = {
    "ctrl": "Ctrl",
    "control": "Ctrl",
    "alt": "Alt",
    "option": "Alt",
    "shift": "Shift",
    "win": "Win",
    "meta": "Win",
    "super": "Win",
    "cmd": "Win",
}
_MODIFIER_FLAGS = {
    "Ctrl": MOD_CONTROL,
    "Alt": MOD_ALT,
    "Shift": MOD_SHIFT,
    "Win": MOD_WIN,
}

_MOUSE_BUTTONS = {
    "mouse3": "Mouse3",
    "middle": "Mouse3",
    "middleclick": "Mouse3",
    "mouse4": "Mouse4",
    "xbutton1": "Mouse4",
    "mouseback": "Mouse4",
    "mouse5": "Mouse5",
    "xbutton2": "Mouse5",
    "mouseforward": "Mouse5",
}

_FORBIDDEN_MOUSE_BUTTONS = {
    "mouse1",
    "left",
    "leftclick",
    "mouse2",
    "right",
    "rightclick",
}

_KEY_TO_VK: dict[str, int] = {
    **{chr(c): c for c in range(ord("A"), ord("Z") + 1)},
    **{str(d): ord(str(d)) for d in range(10)},
    **{f"F{n}": 0x6F + n for n in range(1, 13)},
    "Space": 0x20,
    "Tab": 0x09,
    "Insert": 0x2D,
    "Delete": 0x2E,
    "Home": 0x24,
    "End": 0x23,
    "PageUp": 0x21,
    "PageDown": 0x22,
    "Backquote": 0xC0,
    "Minus": 0xBD,
    "Equal": 0xBB,
    "BracketLeft": 0xDB,
    "BracketRight": 0xDD,
    "Backslash": 0xDC,
    "Semicolon": 0xBA,
    "Quote": 0xDE,
    "Comma": 0xBC,
    "Period": 0xBE,
    "Slash": 0xBF,
    "Numpad0": 0x60,
    "Numpad1": 0x61,
    "Numpad2": 0x62,
    "Numpad3": 0x63,
    "Numpad4": 0x64,
    "Numpad5": 0x65,
    "Numpad6": 0x66,
    "Numpad7": 0x67,
    "Numpad8": 0x68,
    "Numpad9": 0x69,
}

_KEY_ALIASES: dict[str, str] = {
    **{k.lower(): k for k in _KEY_TO_VK},
    "`": "Backquote",
    "~": "Backquote",
    "-": "Minus",
    "=": "Equal",
    "[": "BracketLeft",
    "]": "BracketRight",
    "\\": "Backslash",
    ";": "Semicolon",
    "'": "Quote",
    ",": "Comma",
    ".": "Period",
    "/": "Slash",
    "pgup": "PageUp",
    "pgdn": "PageDown",
    "ins": "Insert",
    "del": "Delete",
    " ": "Space",
}

_RESERVED_CONFLICTS: dict[str, tuple[str, str, str]] = {
    "Ctrl+K": (
        "imagex_internal",
        "Ctrl+K já é usado pela paleta de comandos do ImageX. Escolha outra tecla.",
        "Ctrl+K is already used by ImageX Command Palette. Please choose another key.",
    ),
    "F11": (
        "imagex_internal",
        "F11 já é usado para alternar tela cheia no ImageX. Escolha outra tecla.",
        "F11 is already used to toggle fullscreen in ImageX. Please choose another key.",
    ),
    "Alt+F4": (
        "os_reserved",
        "Alt+F4 é reservado pelo Windows para fechar janelas. Escolha outra tecla.",
        "Alt+F4 is reserved by Windows to close windows. Please choose another key.",
    ),
    "Alt+Tab": (
        "os_reserved",
        "Alt+Tab é reservado pelo Windows para alternar janelas. Escolha outra tecla.",
        "Alt+Tab is reserved by Windows to switch windows. Please choose another key.",
    ),
    "Ctrl+Alt+Delete": (
        "os_reserved",
        "Ctrl+Alt+Delete é reservado pelo Windows. Escolha outra tecla.",
        "Ctrl+Alt+Delete is reserved by Windows. Please choose another key.",
    ),
    "Ctrl+Shift+Escape": (
        "os_reserved",
        "Ctrl+Shift+Escape é reservado pelo Gerenciador de Tarefas do Windows.",
        "Ctrl+Shift+Escape is reserved by Windows Task Manager.",
    ),
}

_PROBE_LOCK = threading.Lock()


def parse_overlay_binding(raw: str) -> dict[str, Any]:
    """Parse and canonicalize a keyboard or mouse overlay binding."""
    text = str(raw or "").strip()
    if not text:
        raise ValueError("empty_binding")

    parts = [p.strip() for p in text.split("+") if p.strip()]
    if not parts:
        raise ValueError("empty_binding")

    mods: list[str] = []
    main_key: str | None = None
    binding_type: str | None = None

    for part in parts:
        lower = part.lower()
        if lower in _MODIFIER_ALIASES:
            canon_mod = _MODIFIER_ALIASES[lower]
            if canon_mod not in mods:
                mods.append(canon_mod)
            continue
        if lower in _FORBIDDEN_MOUSE_BUTTONS:
            raise ValueError("forbidden_primary_mouse_button")
        if lower in _MOUSE_BUTTONS:
            if main_key is not None:
                raise ValueError("multiple_main_keys")
            main_key = _MOUSE_BUTTONS[lower]
            binding_type = "mouse"
            continue
        if lower in _KEY_ALIASES:
            if main_key is not None:
                raise ValueError("multiple_main_keys")
            main_key = _KEY_ALIASES[lower]
            binding_type = "keyboard"
            continue
        raise ValueError(f"unsupported_key:{part}")

    if main_key is None or binding_type is None:
        raise ValueError("missing_main_key")

    ordered_mods = [m for m in _MODIFIER_ORDER if m in mods]

    if binding_type == "keyboard" and not ordered_mods:
        is_fn_key = main_key.startswith("F") and main_key[1:].isdigit()
        is_special = main_key in {"Insert", "Home", "End", "PageUp", "PageDown"}
        if not (is_fn_key or is_special):
            raise ValueError("modifier_required_for_key")

    canonical = "+".join([*ordered_mods, main_key])
    mod_mask = 0
    for m in ordered_mods:
        mod_mask |= _MODIFIER_FLAGS[m]

    return {
        "canonical": canonical,
        "bindingType": binding_type,
        "modifiers": ordered_mods,
        "modMask": mod_mask,
        "key": main_key,
        "vk": _KEY_TO_VK.get(main_key) if binding_type == "keyboard" else None,
    }


def _atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=".deskovl_", suffix=".tmp", dir=str(path.parent))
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


def _create_win32_user32_kernel32():
    """Create isolated 64-bit-safe WinDLL handles (never mutate global ctypes.windll.*)."""
    import ctypes
    from ctypes import wintypes

    LRESULT = ctypes.c_ssize_t
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

    user32.RegisterHotKey.argtypes = [wintypes.HWND, ctypes.c_int, wintypes.UINT, wintypes.UINT]
    user32.RegisterHotKey.restype = wintypes.BOOL

    user32.UnregisterHotKey.argtypes = [wintypes.HWND, ctypes.c_int]
    user32.UnregisterHotKey.restype = wintypes.BOOL

    user32.SetWindowsHookExW.argtypes = [ctypes.c_int, ctypes.c_void_p, wintypes.HINSTANCE, wintypes.DWORD]
    user32.SetWindowsHookExW.restype = wintypes.HHOOK

    user32.UnhookWindowsHookEx.argtypes = [wintypes.HHOOK]
    user32.UnhookWindowsHookEx.restype = wintypes.BOOL

    user32.CallNextHookEx.argtypes = [wintypes.HHOOK, ctypes.c_int, wintypes.WPARAM, wintypes.LPARAM]
    user32.CallNextHookEx.restype = LRESULT

    user32.PostThreadMessageW.argtypes = [wintypes.DWORD, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    user32.PostThreadMessageW.restype = wintypes.BOOL

    user32.PeekMessageW.argtypes = [ctypes.POINTER(wintypes.MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT, wintypes.UINT]
    user32.PeekMessageW.restype = wintypes.BOOL

    user32.GetMessageW.argtypes = [ctypes.POINTER(wintypes.MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT]
    user32.GetMessageW.restype = ctypes.c_int

    user32.TranslateMessage.argtypes = [ctypes.POINTER(wintypes.MSG)]
    user32.TranslateMessage.restype = wintypes.BOOL

    user32.DispatchMessageW.argtypes = [ctypes.POINTER(wintypes.MSG)]
    user32.DispatchMessageW.restype = LRESULT

    user32.GetAsyncKeyState.argtypes = [ctypes.c_int]
    user32.GetAsyncKeyState.restype = ctypes.c_short

    kernel32.GetCurrentThreadId.argtypes = []
    kernel32.GetCurrentThreadId.restype = wintypes.DWORD

    return user32, kernel32


_DESKTOP_AND_SHELL_CLASSES = {
    "progman",
    "workerw",
    "shell_traywnd",
    "shell_secondarytraywnd",
    "notifyiconoverflowwindow",
    "tasklistthumbnailwnd",
    "windows.ui.core.corewindow",
    "multiswitcher",
    "xaml_windowedpopupclass",
    "foregroundstaging",
    "cabinetwclass",
    "#32769",
}

_NON_GAME_EXECUTABLES = {
    "explorer.exe",
    "searchhost.exe",
    "shellexperiencehost.exe",
    "startmenuexperiencehost.exe",
    "lockapp.exe",
    "dwm.exe",
    "taskmgr.exe",
    "mmc.exe",
    "regedit.exe",
    "chrome.exe",
    "msedge.exe",
    "msedgewebview2.exe",
    "firefox.exe",
    "brave.exe",
    "opera.exe",
    "opera_gx.exe",
    "vivaldi.exe",
    "arc.exe",
    "code.exe",
    "cursor.exe",
    "devenv.exe",
    "pycharm64.exe",
    "idea64.exe",
    "powershell.exe",
    "pwsh.exe",
    "cmd.exe",
    "windowsterminal.exe",
    "wt.exe",
    "conhost.exe",
    "notepad.exe",
    "notepad++.exe",
    "discord.exe",
    "spotify.exe",
    "telegram.exe",
    "whatsapp.exe",
    "slack.exe",
    "teams.exe",
    "ms-teams.exe",
    "vlc.exe",
    "mpv.exe",
    "obs64.exe",
    "obs32.exe",
    "blender.exe",
    "capcut.exe",
    "photoshop.exe",
    "premiere pro.exe",
    "winword.exe",
    "excel.exe",
    "powerpnt.exe",
    "imagex.exe",
    "python.exe",
    "pythonw.exe",
    "applicationframehost.exe",
    "systemsettings.exe",
    "steam.exe",
    "steamwebhelper.exe",
    "epicgameslauncher.exe",
    "riotclientux.exe",
    "riotclientservices.exe",
    "eadesktop.exe",
    "upc.exe",
    "ubisoftconnect.exe",
    "battle.net.exe",
    "goggalaxy.exe",
    "hoyoplay.exe",
}

_NON_GAME_EXE_TOKENS = (
    "launcher",
    "updater",
    "installer",
    "crashhandler",
    "riotclient",
)

_GAME_PATH_MARKERS = (
    "\\steamapps\\common\\",
    "\\steam\\steamapps\\common\\",
    "\\steamlibrary\\steamapps\\common\\",
    "\\epic games\\",
    "\\riot games\\",
    "\\xboxgames\\",
    "\\ubisoft\\ubisoft game launcher\\games\\",
    "\\ea games\\",
    "\\origin games\\",
    "\\battle.net\\",
    "\\gog galaxy\\games\\",
    "\\gog games\\",
    "\\rockstar games\\",
    "\\minecraft",
    "\\roblox\\",
    "\\hoYoPlay\\games\\".lower(),
)

_KNOWN_GAME_EXES = {
    "valorant-win64-shipping.exe",
    "cs2.exe",
    "csgo.exe",
    "league of legends.exe",
    "gta5.exe",
    "gtav.exe",
    "rdr2.exe",
    "fortniteclient-win64-shipping.exe",
    "overwatch.exe",
    "r5apex.exe",
    "dota2.exe",
    "minecraft.windows.exe",
    "javaw.exe",
    "robloxplayerbeta.exe",
    "genshinimpact.exe",
    "starrail.exe",
    "eldenring.exe",
    "cyberpunk2077.exe",
    "witcher3.exe",
    "pubg.exe",
    "tslgame.exe",
    "cod.exe",
    "rocketleague.exe",
    "rainbowsix.exe",
    "rainbowsix_vulkan.exe",
    "deadbydaylight-win64-shipping.exe",
}

_GAME_EXE_SUFFIXES = (
    "-win64-shipping.exe",
    "-win64-test.exe",
    "-win32-shipping.exe",
)


def classify_foreground_window_as_game(
    *,
    class_name: str,
    exe_path: str,
    pid: int,
    own_pid: int,
    is_d3d_fullscreen: bool = False,
    covers_monitor: bool = False,
    has_caption: bool = True,
) -> bool:
    """Pure classifier determining whether a Windows foreground window is an active game."""
    if pid <= 0 or pid == own_pid:
        return False

    cls_lower = (class_name or "").strip().lower()
    if not cls_lower or cls_lower in _DESKTOP_AND_SHELL_CLASSES:
        return False

    path_lower = (exe_path or "").strip().lower().replace("/", "\\")
    exe_name = path_lower.rsplit("\\", 1)[-1] if path_lower else ""

    if exe_name in _NON_GAME_EXECUTABLES:
        return False
    # Early-reject launchers, updaters, installers, crash handlers before any fullscreen fallback
    if exe_name and any(tok in exe_name for tok in _NON_GAME_EXE_TOKENS):
        return False

    # Signal 1: Windows shell reports an active Direct3D exclusive fullscreen app
    if is_d3d_fullscreen:
        return True

    # Signal 2: Process lives in a known game library or matches known game executable
    if exe_name in _KNOWN_GAME_EXES or any(exe_name.endswith(sfx) for sfx in _GAME_EXE_SUFFIXES):
        return True
    if path_lower and any(marker in path_lower for marker in _GAME_PATH_MARKERS):
        return True

    # Signal 3: Borderless fullscreen / fullscreen window (covers >=95% of monitor without standard title bar)
    if covers_monitor and not has_caption:
        return True

    return False


def _win32_diagnose_foreground_window() -> dict[str, Any]:
    """Inspect the live Windows foreground window and return classification + diagnostic context."""
    if sys.platform != "win32":
        return {"isGame": False, "reason": "unsupported_platform"}
    try:
        import ctypes
        from ctypes import wintypes

        user32 = ctypes.WinDLL("user32", use_last_error=True)
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

        user32.GetForegroundWindow.argtypes = []
        user32.GetForegroundWindow.restype = wintypes.HWND
        hwnd = user32.GetForegroundWindow()
        if not hwnd:
            return {"isGame": False, "reason": "no_foreground_hwnd"}

        pid = wintypes.DWORD(0)
        user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
        user32.GetWindowThreadProcessId.restype = wintypes.DWORD
        user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        fg_pid = int(pid.value)
        if fg_pid <= 0 or fg_pid == os.getpid():
            return {"isGame": False, "reason": "own_or_invalid_pid", "pid": fg_pid, "hwnd": int(hwnd)}

        cls_buf = ctypes.create_unicode_buffer(256)
        user32.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
        user32.GetClassNameW.restype = ctypes.c_int
        user32.GetClassNameW(hwnd, cls_buf, 256)
        class_name = cls_buf.value or ""

        # Query executable path safely (PROCESS_QUERY_LIMITED_INFORMATION = 0x1000)
        exe_path = ""
        open_proc_ok = False
        kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel32.CloseHandle.restype = wintypes.BOOL
        h_proc = kernel32.OpenProcess(0x1000, False, fg_pid)
        if h_proc:
            open_proc_ok = True
            try:
                path_buf = ctypes.create_unicode_buffer(1024)
                size = wintypes.DWORD(1024)
                kernel32.QueryFullProcessImageNameW.argtypes = [
                    wintypes.HANDLE,
                    wintypes.DWORD,
                    wintypes.LPWSTR,
                    ctypes.POINTER(wintypes.DWORD),
                ]
                kernel32.QueryFullProcessImageNameW.restype = wintypes.BOOL
                if kernel32.QueryFullProcessImageNameW(h_proc, 0, path_buf, ctypes.byref(size)):
                    exe_path = path_buf.value or ""
            finally:
                kernel32.CloseHandle(h_proc)

        # Check Windows D3D fullscreen state (QUNS_RUNNING_D3D_FULL_SCREEN == 3)
        is_d3d_fullscreen = False
        try:
            shell32 = ctypes.WinDLL("shell32", use_last_error=True)
            qstate = ctypes.c_int(0)
            shell32.SHQueryUserNotificationState.argtypes = [ctypes.POINTER(ctypes.c_int)]
            shell32.SHQueryUserNotificationState.restype = ctypes.c_long
            if shell32.SHQueryUserNotificationState(ctypes.byref(qstate)) == 0:
                is_d3d_fullscreen = int(qstate.value) == 3
        except Exception:
            pass

        # Check borderless / fullscreen monitor coverage & WS_CAPTION
        covers_monitor = False
        has_caption = True
        try:
            GWL_STYLE = -16
            WS_CAPTION = 0x00C00000
            user32.GetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int]
            user32.GetWindowLongW.restype = ctypes.c_long
            style = int(user32.GetWindowLongW(hwnd, GWL_STYLE))
            has_caption = bool((style & WS_CAPTION) == WS_CAPTION)

            rect = wintypes.RECT()
            user32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
            user32.GetWindowRect.restype = wintypes.BOOL

            class MONITORINFO(ctypes.Structure):
                _fields_ = [
                    ("cbSize", wintypes.DWORD),
                    ("rcMonitor", wintypes.RECT),
                    ("rcWork", wintypes.RECT),
                    ("dwFlags", wintypes.DWORD),
                ]

            user32.MonitorFromWindow.argtypes = [wintypes.HWND, wintypes.DWORD]
            user32.MonitorFromWindow.restype = wintypes.HMONITOR
            user32.GetMonitorInfoW.argtypes = [wintypes.HMONITOR, ctypes.POINTER(MONITORINFO)]
            user32.GetMonitorInfoW.restype = wintypes.BOOL

            if user32.GetWindowRect(hwnd, ctypes.byref(rect)):
                h_mon = user32.MonitorFromWindow(hwnd, 2)
                mi = MONITORINFO()
                mi.cbSize = ctypes.sizeof(MONITORINFO)
                if h_mon and user32.GetMonitorInfoW(h_mon, ctypes.byref(mi)):
                    mon_w = max(1, mi.rcMonitor.right - mi.rcMonitor.left)
                    mon_h = max(1, mi.rcMonitor.bottom - mi.rcMonitor.top)
                    win_w = max(0, rect.right - rect.left)
                    win_h = max(0, rect.bottom - rect.top)
                    covers_monitor = (win_w >= mon_w * 0.95) and (win_h >= mon_h * 0.95)
        except Exception:
            pass

        is_game = classify_foreground_window_as_game(
            class_name=class_name,
            exe_path=exe_path,
            pid=fg_pid,
            own_pid=os.getpid(),
            is_d3d_fullscreen=is_d3d_fullscreen,
            covers_monitor=covers_monitor,
            has_caption=has_caption,
        )
        exe_name = exe_path.replace("/", "\\").rsplit("\\", 1)[-1] if exe_path else ""
        return {
            "isGame": is_game,
            "hwnd": int(hwnd),
            "pid": fg_pid,
            "className": class_name,
            "exeName": exe_name,
            "openProcOk": open_proc_ok,
            "isD3dFullscreen": is_d3d_fullscreen,
            "coversMonitor": covers_monitor,
            "hasCaption": has_caption,
        }
    except Exception as exc:
        return {"isGame": False, "reason": f"error:{exc!r}"}


def _win32_is_active_game_foreground() -> bool:
    """Inspect the live Windows foreground window to verify the user is inside a game."""
    return bool(_win32_diagnose_foreground_window().get("isGame"))


def _win32_probe_hotkey_available(mod_mask: int, vk: int) -> tuple[bool, int]:
    """Thread-safe probe checking whether Windows accepts RegisterHotKey for (mod_mask, vk)."""
    if sys.platform != "win32":
        return True, 0
    with _PROBE_LOCK:
        try:
            import ctypes

            user32, _kernel32 = _create_win32_user32_kernel32()
            probe_id = 0x51A7
            ctypes.set_last_error(0)
            ok = bool(user32.RegisterHotKey(None, probe_id, mod_mask | MOD_NOREPEAT, vk))
            if ok:
                user32.UnregisterHotKey(None, probe_id)
                return True, 0
            err = int(ctypes.get_last_error())
            return False, err
        except Exception:
            return True, 0


class DesktopOverlayService:
    """Manages global overlay hotkey/mouse binding config, conflict testing, and Win32 listener."""

    def __init__(
        self,
        config_path: Path | None = None,
        *,
        platform: str | None = None,
        hotkey_probe: Callable[[int, int], tuple[bool, int]] | None = None,
        game_detector: Callable[[], bool] | None = None,
    ) -> None:
        self._config_path = config_path or (get_app_base_dir() / "data" / "desktop_overlay_config.json")
        self._platform = platform if platform is not None else sys.platform
        self._hotkey_probe = hotkey_probe or _win32_probe_hotkey_available
        self._game_detector = game_detector or _win32_is_active_game_foreground
        self._lock = threading.RLock()
        self._config = self._load_config()

        self._on_toggle: Callable[[], bool] | None = None
        self._on_preview: Callable[[], bool] | None = None
        self._on_hide: Callable[[bool], bool] | None = None
        self._is_visible: Callable[[], bool] | None = None
        self._diag_logger: Callable[[str, str], None] | None = None
        self._uses_default_detector = game_detector is None

        self._registration_status: str = "disabled" if not self._config["enabled"] else "idle"
        self._conflict_reason: str | None = None
        self._conflict_message_pt: str | None = None
        self._conflict_message_en: str | None = None

        # Suppress global overlay triggers while user is recording a new keybind (auto-expires after 15s)
        self._capture_until_monotonic: float = 0.0

        self._listener_thread: threading.Thread | None = None
        self._listener_thread_id: int | None = None
        self._listener_ready = threading.Event()
        self._dispatch_thread: threading.Thread | None = None
        self._dispatch_queue: queue.SimpleQueue[str | None] = queue.SimpleQueue()
        self._stop_event = threading.Event()
        self._last_trigger_ts: float = 0.0

    SCHEMA_VERSION = 2

    def _default_config(self) -> dict[str, Any]:
        return {
            "schemaVersion": self.SCHEMA_VERSION,
            "enabled": False,
            "binding": DEFAULT_OVERLAY_BINDING,
            "bindingType": "keyboard",
        }

    def _load_config(self) -> dict[str, Any]:
        cfg = self._default_config()
        needs_migration_save = False
        try:
            if self._config_path.exists():
                raw = json.loads(self._config_path.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    raw_ver = raw.get("schemaVersion")
                    schema_ver = raw_ver if isinstance(raw_ver, int) else 1
                    if isinstance(raw.get("binding"), str) and raw["binding"].strip():
                        parsed = parse_overlay_binding(raw["binding"])
                        cfg["binding"] = parsed["canonical"]
                        cfg["bindingType"] = parsed["bindingType"]
                    if schema_ver < self.SCHEMA_VERSION:
                        # One-time migration from v6.4.0 default-enabled schema: force OFF once
                        cfg["enabled"] = False
                        cfg["schemaVersion"] = self.SCHEMA_VERSION
                        needs_migration_save = True
                    elif isinstance(raw.get("enabled"), bool):
                        cfg["enabled"] = raw["enabled"]
        except Exception:
            pass
        if needs_migration_save:
            try:
                _atomic_write_json(self._config_path, dict(cfg))
            except Exception:
                pass
        return cfg

    def _save_config(self) -> None:
        payload = dict(self._config)
        payload["schemaVersion"] = self.SCHEMA_VERSION
        _atomic_write_json(self._config_path, payload)

    def set_capture_mode(self, active: bool, ttl_seconds: float = 15.0) -> None:
        with self._lock:
            if active:
                self._capture_until_monotonic = time.monotonic() + max(1.0, min(30.0, ttl_seconds))
            else:
                self._capture_until_monotonic = 0.0

    def is_capture_mode_active(self) -> bool:
        return time.monotonic() < self._capture_until_monotonic

    def is_game_active(self) -> bool:
        """Return True only when an active game is currently in the foreground."""
        try:
            return bool(self._game_detector())
        except Exception:
            return False

    def _log_diag(self, event: str, detail: str = "") -> None:
        logger = self._diag_logger
        if logger is None:
            return
        try:
            logger(event, detail)
        except Exception:
            pass

    def register_controller(
        self,
        *,
        toggle_overlay: Callable[[], bool] | None = None,
        preview_overlay: Callable[[], bool] | None = None,
        hide_overlay: Callable[[bool], bool] | None = None,
        is_overlay_visible: Callable[[], bool] | None = None,
        diag_logger: Callable[[str, str], None] | None = None,
    ) -> None:
        with self._lock:
            self._on_toggle = toggle_overlay
            self._on_preview = preview_overlay
            self._on_hide = hide_overlay
            self._is_visible = is_overlay_visible
            self._diag_logger = diag_logger

    def preview_overlay_with_status(self) -> dict[str, Any]:
        """Toggle an interactive overlay preview from Settings regardless of foreground game focus."""
        with self._lock:
            enabled = bool(self._config["enabled"])
            preview_cb = self._on_preview
            toggle_cb = self._on_toggle
        if preview_cb is None and toggle_cb is None:
            self._log_diag("preview_blocked", "controller_unavailable")
            return {"ok": False, "reason": "controller_unavailable"}
        if not enabled:
            self._log_diag("preview_blocked", "disabled")
            self.hide_overlay(restore_focus=False)
            return {"ok": False, "reason": "disabled"}
        if preview_cb is None:
            return self.toggle_overlay_with_status(require_game=False)
        try:
            ok = bool(preview_cb())
            if not ok:
                self._log_diag("preview_failed", "callback_returned_false")
            return {"ok": ok, "reason": None if ok else "toggle_failed"}
        except Exception as exc:
            self._log_diag("preview_exception", repr(exc))
            return {"ok": False, "reason": "toggle_failed"}

    def toggle_overlay_with_status(self, *, require_game: bool = True) -> dict[str, Any]:
        with self._lock:
            enabled = bool(self._config["enabled"])
            cb = self._on_toggle
            vis_cb = self._is_visible
        if cb is None:
            self._log_diag("toggle_blocked", "controller_unavailable")
            return {"ok": False, "reason": "controller_unavailable"}
        currently_visible = False
        if vis_cb is not None:
            try:
                currently_visible = bool(vis_cb())
            except Exception:
                currently_visible = False
        if not enabled:
            self._log_diag("toggle_blocked", "disabled")
            # Always ensure any stray overlay window is hidden when feature is disabled
            self.hide_overlay(restore_focus=False)
            return {"ok": False, "reason": "disabled"}
        if not currently_visible and require_game:
            if self._uses_default_detector:
                diag = _win32_diagnose_foreground_window()
                if not diag.get("isGame"):
                    self._log_diag("toggle_blocked", f"no_active_game fg={diag}")
                    return {"ok": False, "reason": "no_active_game"}
            elif not self.is_game_active():
                self._log_diag("toggle_blocked", "no_active_game")
                return {"ok": False, "reason": "no_active_game"}
        try:
            ok = bool(cb())
            if not ok:
                self._log_diag("toggle_failed", f"currently_visible={currently_visible}")
            return {"ok": ok, "reason": None if ok else "toggle_failed"}
        except Exception as exc:
            self._log_diag("toggle_exception", repr(exc))
            return {"ok": False, "reason": "toggle_failed"}

    def toggle_overlay(self, *, require_game: bool = True) -> bool:
        return bool(self.toggle_overlay_with_status(require_game=require_game).get("ok"))

    def hide_overlay(self, *, restore_focus: bool = True) -> bool:
        with self._lock:
            cb = self._on_hide
        if cb is None:
            return False
        try:
            return bool(cb(restore_focus))
        except Exception:
            return False

    def test_binding(self, raw_binding: str) -> dict[str, Any]:
        """Validate a binding and automatically check for internal or OS-level conflicts."""
        try:
            parsed = parse_overlay_binding(raw_binding)
        except ValueError as exc:
            code = str(exc)
            if code == "forbidden_primary_mouse_button":
                msg_pt = "Botão esquerdo/direito do mouse não pode ser usado como atalho. Use um botão lateral (Mouse4/Mouse5) ou do meio (Mouse3)."
                msg_en = "Left/right mouse buttons cannot be bound. Use a side button (Mouse4/Mouse5) or middle click (Mouse3)."
            elif code == "modifier_required_for_key":
                msg_pt = "Combine esta tecla com Ctrl, Alt ou Shift (ou use uma tecla F1–F12 / botão lateral do mouse)."
                msg_en = "Combine this key with Ctrl, Alt, or Shift (or use an F1–F12 key or gamer mouse button)."
            else:
                msg_pt = "Combinação de tecla inválida. Tente por exemplo Alt+N, Ctrl+Shift+N ou Mouse4."
                msg_en = "Invalid key combination. Try e.g. Alt+N, Ctrl+Shift+N, or Mouse4."
            return {
                "valid": False,
                "available": False,
                "conflict": True,
                "conflictSource": "invalid",
                "binding": str(raw_binding or ""),
                "bindingType": None,
                "messagePt": msg_pt,
                "messageEn": msg_en,
            }

        canonical = parsed["canonical"]
        if canonical in _RESERVED_CONFLICTS:
            src, msg_pt, msg_en = _RESERVED_CONFLICTS[canonical]
            return {
                "valid": True,
                "available": False,
                "conflict": True,
                "conflictSource": src,
                "binding": canonical,
                "bindingType": parsed["bindingType"],
                "messagePt": msg_pt,
                "messageEn": msg_en,
            }

        with self._lock:
            same_active = (
                self._config["enabled"]
                and self._config["binding"] == canonical
                and self._registration_status == "registered"
            )

        if parsed["bindingType"] == "keyboard" and self._platform == "win32" and not same_active:
            ok, err = self._hotkey_probe(parsed["modMask"], int(parsed["vk"]))
            if not ok:
                return {
                    "valid": True,
                    "available": False,
                    "conflict": True,
                    "conflictSource": "os_or_other_app",
                    "win32Error": err,
                    "binding": canonical,
                    "bindingType": "keyboard",
                    "messagePt": f"{canonical} já está sendo usado pelo Windows ou por outro aplicativo. Escolha outra tecla.",
                    "messageEn": f"{canonical} is already in use by Windows or another app. Please choose another key.",
                }

        return {
            "valid": True,
            "available": True,
            "conflict": False,
            "conflictSource": None,
            "binding": canonical,
            "bindingType": parsed["bindingType"],
            "messagePt": f"{canonical} está livre e pronto para uso.",
            "messageEn": f"{canonical} is available and ready to use.",
        }

    def get_config(self) -> dict[str, Any]:
        with self._lock:
            return {
                "enabled": bool(self._config["enabled"]),
                "binding": str(self._config["binding"]),
                "bindingType": str(self._config["bindingType"]),
                "defaultBinding": DEFAULT_OVERLAY_BINDING,
                "supported": self._platform == "win32",
                "controllerReady": self._on_toggle is not None,
                "registrationStatus": self._registration_status,
                "conflict": self._registration_status == "conflict",
                "conflictReason": self._conflict_reason,
                "conflictMessagePt": self._conflict_message_pt,
                "conflictMessageEn": self._conflict_message_en,
            }

    def update_config(self, updates: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            next_enabled = self._config["enabled"]
            next_binding = self._config["binding"]
            next_type = self._config["bindingType"]

            if "enabled" in updates and updates["enabled"] is not None:
                next_enabled = bool(updates["enabled"])

            if "binding" in updates and updates["binding"] is not None:
                probe = self.test_binding(str(updates["binding"]))
                if not probe["valid"]:
                    raise ValueError(probe["messageEn"])
                if probe["conflict"]:
                    raise RuntimeError(
                        json.dumps(
                            {
                                "code": "HOTKEY_CONFLICT",
                                "binding": probe["binding"],
                                "conflictSource": probe["conflictSource"],
                                "messagePt": probe["messagePt"],
                                "messageEn": probe["messageEn"],
                            },
                            ensure_ascii=False,
                        )
                    )
                next_binding = probe["binding"]
                next_type = probe["bindingType"]

            self._config["enabled"] = next_enabled
            self._config["binding"] = next_binding
            self._config["bindingType"] = next_type
            self._save_config()

            if not next_enabled:
                self._registration_status = "disabled"
                self._conflict_reason = None
                self._conflict_message_pt = None
                self._conflict_message_en = None
                if self._listener_thread is not None and self._listener_thread.is_alive():
                    self._post_reload()
            elif self._platform != "win32":
                self._registration_status = "unsupported"
                self._conflict_reason = None
                self._conflict_message_pt = None
                self._conflict_message_en = None
            elif self._listener_thread is not None and self._listener_thread.is_alive():
                self._post_reload()
            else:
                self._registration_status = "registered"
                self._conflict_reason = None
                self._conflict_message_pt = None
                self._conflict_message_en = None

            result = self.get_config()

        if not next_enabled:
            self.hide_overlay(restore_focus=False)
        return result

    def _post_reload(self) -> None:
        if self._platform != "win32" or not self._listener_ready.is_set() or not self._listener_thread_id:
            return
        try:
            import ctypes

            user32, _kernel32 = _create_win32_user32_kernel32()
            ctypes.set_last_error(0)
            ok = bool(user32.PostThreadMessageW(self._listener_thread_id, WM_APP_RELOAD, 0, 0))
            if not ok:
                self._log_diag("hotkey_reload_post_failed", f"err={int(ctypes.get_last_error())}")
        except Exception as exc:
            self._log_diag("hotkey_reload_post_error", repr(exc))

    def _dispatch_worker(self) -> None:
        while not self._stop_event.is_set():
            try:
                cmd = self._dispatch_queue.get(timeout=0.5)
            except queue.Empty:
                continue
            if cmd is None:
                break
            if cmd == "toggle" and not self.is_capture_mode_active():
                self.toggle_overlay()

    def start_listener(self) -> None:
        """Start the dedicated Win32 hotkey/mouse-hook message-pump thread and dispatch worker."""
        if self._platform != "win32":
            with self._lock:
                self._registration_status = "unsupported"
            return
        with self._lock:
            if self._listener_thread is not None and self._listener_thread.is_alive():
                self._post_reload()
                return
            self._stop_event.clear()
            self._dispatch_thread = threading.Thread(
                target=self._dispatch_worker,
                name="ImageXOverlayDispatch",
                daemon=True,
            )
            self._dispatch_thread.start()
            self._listener_thread = threading.Thread(
                target=self._win32_message_loop,
                name="ImageXOverlayHotkeyLoop",
                daemon=True,
            )
            self._listener_thread.start()

    def stop_listener(self) -> None:
        self._stop_event.set()
        self._dispatch_queue.put(None)
        if self._platform == "win32" and self._listener_ready.is_set() and self._listener_thread_id:
            try:
                user32, _kernel32 = _create_win32_user32_kernel32()
                user32.PostThreadMessageW(self._listener_thread_id, WM_QUIT, 0, 0)
            except Exception:
                pass
        t = self._listener_thread
        if t is not None and t.is_alive() and t is not threading.current_thread():
            t.join(timeout=1.5)
        self._listener_thread = None
        self._listener_thread_id = None
        self._listener_ready.clear()
        dt = self._dispatch_thread
        if dt is not None and dt.is_alive() and dt is not threading.current_thread():
            dt.join(timeout=1.0)
        self._dispatch_thread = None

    def _enqueue_toggle_debounced(self) -> None:
        if self.is_capture_mode_active():
            self._log_diag("hotkey_ignored", "capture_mode")
            return
        now = time.monotonic()
        elapsed = now - self._last_trigger_ts
        if elapsed < 0.22:
            self._log_diag("hotkey_ignored", f"debounced dt_ms={int(elapsed * 1000)}")
            return
        self._last_trigger_ts = now
        self._dispatch_queue.put_nowait("toggle")

    def _win32_message_loop(self) -> None:
        import ctypes
        from ctypes import wintypes

        user32, kernel32 = _create_win32_user32_kernel32()
        hotkey_id = 0x51A0
        hotkey_registered = False
        mouse_hook = None
        mouse_hook_proc_ref = None
        active_mouse_spec: dict[str, Any] | None = None

        class MSLLHOOKSTRUCT(ctypes.Structure):
            _fields_ = [
                ("pt", wintypes.POINT),
                ("mouseData", wintypes.DWORD),
                ("flags", wintypes.DWORD),
                ("time", wintypes.DWORD),
                ("dwExtraInfo", ctypes.c_size_t),
            ]

        HOOKPROC = ctypes.WINFUNCTYPE(ctypes.c_ssize_t, ctypes.c_int, wintypes.WPARAM, wintypes.LPARAM)

        def _modifiers_match(required_mods: list[str]) -> bool:
            ctrl_down = bool(user32.GetAsyncKeyState(VK_CONTROL) & 0x8000)
            alt_down = bool(user32.GetAsyncKeyState(VK_MENU) & 0x8000)
            shift_down = bool(user32.GetAsyncKeyState(VK_SHIFT) & 0x8000)
            win_down = bool(
                (user32.GetAsyncKeyState(VK_LWIN) & 0x8000)
                or (user32.GetAsyncKeyState(VK_RWIN) & 0x8000)
            )
            return (
                ("Ctrl" in required_mods) == ctrl_down
                and ("Alt" in required_mods) == alt_down
                and ("Shift" in required_mods) == shift_down
                and ("Win" in required_mods) == win_down
            )

        def _low_level_mouse_proc(n_code: int, w_param: int, l_param: int) -> int:
            # Ultra-fast short-circuit for WM_MOUSEMOVE (1000Hz-8000Hz gamer mice)
            if n_code < 0 or (w_param != WM_MBUTTONDOWN and w_param != WM_XBUTTONDOWN):
                return int(user32.CallNextHookEx(mouse_hook, n_code, w_param, l_param))
            try:
                spec = active_mouse_spec
                if spec is not None:
                    key = spec["key"]
                    matched = False
                    if w_param == WM_MBUTTONDOWN and key == "Mouse3":
                        matched = True
                    elif w_param == WM_XBUTTONDOWN and key in ("Mouse4", "Mouse5"):
                        info = ctypes.cast(l_param, ctypes.POINTER(MSLLHOOKSTRUCT)).contents
                        xbtn = (info.mouseData >> 16) & 0xFFFF
                        if (xbtn == XBUTTON1 and key == "Mouse4") or (xbtn == XBUTTON2 and key == "Mouse5"):
                            matched = True
                    if matched and _modifiers_match(spec["modifiers"]):
                        self._enqueue_toggle_debounced()
            except Exception:
                pass
            return int(user32.CallNextHookEx(mouse_hook, n_code, w_param, l_param))

        def _unregister_all() -> None:
            nonlocal hotkey_registered, mouse_hook, mouse_hook_proc_ref, active_mouse_spec
            if hotkey_registered:
                try:
                    user32.UnregisterHotKey(None, hotkey_id)
                except Exception:
                    pass
                hotkey_registered = False
            if mouse_hook:
                try:
                    user32.UnhookWindowsHookEx(mouse_hook)
                except Exception:
                    pass
                mouse_hook = None
                mouse_hook_proc_ref = None
                active_mouse_spec = None

        def _apply_current_binding() -> None:
            nonlocal hotkey_registered, mouse_hook, mouse_hook_proc_ref, active_mouse_spec
            _unregister_all()
            with self._lock:
                enabled = bool(self._config["enabled"])
                binding = str(self._config["binding"])

            if not enabled:
                with self._lock:
                    self._registration_status = "disabled"
                    self._conflict_reason = None
                    self._conflict_message_pt = None
                    self._conflict_message_en = None
                return

            try:
                parsed = parse_overlay_binding(binding)
            except ValueError:
                with self._lock:
                    self._registration_status = "conflict"
                    self._conflict_reason = "invalid"
                    self._conflict_message_pt = "Atalho inválido configurado. Escolha outra tecla nas Configurações."
                    self._conflict_message_en = "Invalid shortcut configured. Please choose another key in Settings."
                return

            if parsed["bindingType"] == "keyboard":
                ctypes.set_last_error(0)
                ok = bool(user32.RegisterHotKey(None, hotkey_id, parsed["modMask"] | MOD_NOREPEAT, int(parsed["vk"])))
                if ok:
                    hotkey_registered = True
                    with self._lock:
                        self._registration_status = "registered"
                        self._conflict_reason = None
                        self._conflict_message_pt = None
                        self._conflict_message_en = None
                    self._log_diag("hotkey_registered", f"binding={parsed['canonical']}")
                else:
                    err = int(ctypes.get_last_error())
                    with self._lock:
                        self._registration_status = "conflict"
                        self._conflict_reason = f"win32_error_{err}"
                        self._conflict_message_pt = (
                            f"{parsed['canonical']} já está em uso pelo Windows ou por outro aplicativo. Escolha outra tecla."
                        )
                        self._conflict_message_en = (
                            f"{parsed['canonical']} is already in use by Windows or another app. Please choose another key."
                        )
                    self._log_diag("hotkey_register_failed", f"binding={parsed['canonical']} err={err}")
            else:
                active_mouse_spec = parsed
                mouse_hook_proc_ref = HOOKPROC(_low_level_mouse_proc)
                ctypes.set_last_error(0)
                hook_handle = user32.SetWindowsHookExW(
                    WH_MOUSE_LL,
                    ctypes.cast(mouse_hook_proc_ref, ctypes.c_void_p),
                    None,
                    0,
                )
                if hook_handle:
                    mouse_hook = hook_handle
                    with self._lock:
                        self._registration_status = "registered"
                        self._conflict_reason = None
                        self._conflict_message_pt = None
                        self._conflict_message_en = None
                    self._log_diag("mouse_hook_registered", f"binding={parsed['canonical']}")
                else:
                    err = int(ctypes.get_last_error())
                    active_mouse_spec = None
                    mouse_hook_proc_ref = None
                    with self._lock:
                        self._registration_status = "conflict"
                        self._conflict_reason = "mouse_hook_failed"
                        self._conflict_message_pt = "Não foi possível registrar o botão do mouse no Windows. Tente um atalho de teclado."
                        self._conflict_message_en = "Could not register the mouse button hook on Windows. Try a keyboard shortcut."
                    self._log_diag("mouse_hook_failed", f"binding={parsed['canonical']} err={err}")

        msg = wintypes.MSG()
        # Force the Win32 message queue to exist BEFORE publishing thread ID to _post_reload/stop_listener.
        user32.PeekMessageW(ctypes.byref(msg), None, 0, 0, 0)
        self._listener_thread_id = int(kernel32.GetCurrentThreadId())
        self._listener_ready.set()
        _apply_current_binding()

        try:
            while not self._stop_event.is_set():
                res = user32.GetMessageW(ctypes.byref(msg), None, 0, 0)
                if res <= 0:
                    break
                if msg.message == WM_HOTKEY and msg.wParam == hotkey_id:
                    self._enqueue_toggle_debounced()
                elif msg.message == WM_APP_RELOAD:
                    _apply_current_binding()
                user32.TranslateMessage(ctypes.byref(msg))
                user32.DispatchMessageW(ctypes.byref(msg))
        finally:
            self._listener_ready.clear()
            _unregister_all()


_singleton_lock = threading.Lock()
_singleton_service: DesktopOverlayService | None = None


def get_desktop_overlay_service() -> DesktopOverlayService:
    global _singleton_service
    with _singleton_lock:
        if _singleton_service is None:
            _singleton_service = DesktopOverlayService()
        return _singleton_service
