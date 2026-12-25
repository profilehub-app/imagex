"""Pure Win32 ctypes Windows System Tray icon and native notification dispatcher."""

from __future__ import annotations

import inspect
import os
import sys
import threading
import time
from typing import Callable

NIM_ADD = 0x00000000
NIM_MODIFY = 0x00000001
NIM_DELETE = 0x00000002
NIF_MESSAGE = 0x00000001
NIF_ICON = 0x00000002
NIF_TIP = 0x00000004


def _add_tray_icon(
    shell32,
    nid,
    retries: int = 15,
    delay: float = 1.0,
    *,
    sleep_fn: Callable[[float], None] = time.sleep,
    stop_check: Callable[[], bool] | None = None,
) -> bool:
    """Add the tray icon via Shell_NotifyIconW, retrying if Explorer taskbar is not ready yet."""
    import ctypes

    try:
        nid_arg = ctypes.byref(nid)
    except TypeError:
        nid_arg = nid

    attempts = max(1, int(retries))
    for attempt in range(attempts):
        if stop_check is not None and stop_check():
            return False
        try:
            if shell32.Shell_NotifyIconW(NIM_ADD, nid_arg):
                return True
        except Exception:
            pass
        if attempt + 1 < attempts and delay > 0:
            sleep_fn(delay)
    return False


class WindowsTrayManager:
    """Hosts a Windows System Tray icon with Open/Quit menu and native toast notifications."""

    def __init__(
        self,
        *,
        icon_path: str | None,
        tooltip: str = "ImageX - Media Suite",
        on_open: Callable[[], None] | None = None,
        on_quit: Callable[[], None] | None = None,
        on_navigate: Callable[[str], None] | None = None,
        open_label: str = "Open ImageX",
        quit_label: str = "Quit ImageX",
        add_icon_retries: int = 15,
        add_icon_delay: float = 1.0,
    ):
        self.icon_path = icon_path
        self.tooltip = tooltip
        self._on_open = on_open
        self._on_quit = on_quit
        self._on_navigate = on_navigate
        self._open_label = open_label
        self._quit_label = quit_label
        self._add_icon_retries = add_icon_retries
        self._add_icon_delay = add_icon_delay
        self._thread: threading.Thread | None = None
        self._hwnd: int = 0
        self._ready = threading.Event()
        self._running = False
        self._stop_requested = False
        self._lock = threading.Lock()
        self._nid = None
        self._wndproc_ref = None
        self._user32 = None
        self._shell32 = None
        self._pending_notification_click: Callable[..., None] | None = None
        self._pending_notification_url: str | None = None

    @staticmethod
    def _add_tray_icon(
        shell32,
        nid,
        retries: int = 15,
        delay: float = 1.0,
        *,
        sleep_fn: Callable[[float], None] = time.sleep,
        stop_check: Callable[[], bool] | None = None,
    ) -> bool:
        return _add_tray_icon(
            shell32,
            nid,
            retries=retries,
            delay=delay,
            sleep_fn=sleep_fn,
            stop_check=stop_check,
        )

    def _readd_tray_icon(self, shell32) -> bool:
        """Re-add the tray icon after Explorer finishes booting late or restarts."""
        with self._lock:
            current_nid = self._nid
            if current_nid is None or self._stop_requested:
                return False
            current_nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP
            return self._add_tray_icon(shell32, current_nid, retries=1, delay=0.0)

    def start(self) -> bool:
        if sys.platform != "win32":
            return False
        with self._lock:
            if self._running:
                return True
            self._running = True
            self._stop_requested = False
            self._ready.clear()
            self._thread = threading.Thread(target=self._run_loop, name="imagex-win-tray", daemon=True)
            self._thread.start()
        self._ready.wait(timeout=3.0)
        return bool(self._hwnd)

    def stop(self) -> None:
        if sys.platform != "win32":
            return
        with self._lock:
            hwnd = self._hwnd
            user32 = self._user32
            self._running = False
            self._stop_requested = True
        if hwnd:
            try:
                import ctypes
                from ctypes import wintypes

                WM_CLOSE = 0x0010
                if user32 is None:
                    user32 = ctypes.WinDLL("user32", use_last_error=True)
                    user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, ctypes.c_size_t, ctypes.c_ssize_t]
                    user32.PostMessageW.restype = wintypes.BOOL
                user32.PostMessageW(hwnd, WM_CLOSE, 0, 0)
            except Exception:
                pass

    def _handle_balloon_click(self) -> None:
        """Focus the app window and invoke any pending notification deep-link callback."""
        with self._lock:
            on_click = self._pending_notification_click
            target_url = self._pending_notification_url
            self._pending_notification_click = None
            self._pending_notification_url = None
            on_open = self._on_open
            on_navigate = self._on_navigate

        if on_click is not None:
            try:
                if target_url is not None:
                    try:
                        sig = inspect.signature(on_click)
                        params = list(sig.parameters.values())
                        accepts_arg = any(
                            p.kind in (inspect.Parameter.VAR_POSITIONAL, inspect.Parameter.VAR_KEYWORD)
                            for p in params
                        ) or len(params) >= 1
                    except (TypeError, ValueError):
                        accepts_arg = False
                    if accepts_arg:
                        on_click(target_url)
                    else:
                        on_click()
                else:
                    on_click()
            except Exception:
                pass
            return

        if on_open is not None:
            try:
                on_open()
            except Exception:
                pass
        if target_url and on_navigate is not None:
            try:
                on_navigate(target_url)
            except Exception:
                pass

    def show_notification(
        self,
        title: str,
        message: str,
        on_click: Callable[..., None] | None = None,
        *,
        target_url: str | None = None,
    ) -> bool:
        """Display a native Windows tray/Action Center notification via Shell_NotifyIconW."""
        if sys.platform != "win32":
            return False
        if not self._hwnd:
            self.start()
        try:
            import ctypes
            from ctypes import wintypes

            NIF_INFO = 0x00000010
            NIIF_INFO = 0x00000001
            NIIF_RESPECT_QUIET_TIME = 0x00000080

            with self._lock:
                hwnd = self._hwnd
                nid = self._nid
                shell32 = self._shell32
                if not hwnd or nid is None or self._stop_requested:
                    return False
                self._pending_notification_click = on_click
                self._pending_notification_url = (target_url or "").strip() or None
                nid.uFlags = NIF_INFO
                nid.szInfoTitle = (title or "ImageX")[:63]
                nid.szInfo = (message or "")[:255]
                nid.dwInfoFlags = NIIF_INFO | NIIF_RESPECT_QUIET_TIME
                if shell32 is None:
                    shell32 = ctypes.WinDLL("shell32", use_last_error=True)
                    shell32.Shell_NotifyIconW.argtypes = [wintypes.DWORD, ctypes.c_void_p]
                    shell32.Shell_NotifyIconW.restype = wintypes.BOOL
                return bool(shell32.Shell_NotifyIconW(NIM_MODIFY, ctypes.byref(nid)))
        except Exception:
            return False

    def _run_loop(self) -> None:
        try:
            import ctypes
            from ctypes import wintypes

            # Use isolated WinDLL instances so argtypes never collide with global ctypes.windll.*
            user32 = ctypes.WinDLL("user32", use_last_error=True)
            shell32 = ctypes.WinDLL("shell32", use_last_error=True)
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

            LRESULT = ctypes.c_ssize_t
            WPARAM = ctypes.c_size_t
            LPARAM = ctypes.c_ssize_t
            WNDPROCTYPE = ctypes.WINFUNCTYPE(LRESULT, wintypes.HWND, wintypes.UINT, WPARAM, LPARAM)

            user32.DefWindowProcW.argtypes = [wintypes.HWND, wintypes.UINT, WPARAM, LPARAM]
            user32.DefWindowProcW.restype = LRESULT
            user32.RegisterWindowMessageW.argtypes = [wintypes.LPCWSTR]
            user32.RegisterWindowMessageW.restype = wintypes.UINT
            user32.CreateWindowExW.argtypes = [
                wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
                ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                wintypes.HWND, wintypes.HMENU, wintypes.HINSTANCE, wintypes.LPVOID,
            ]
            user32.CreateWindowExW.restype = wintypes.HWND
            user32.LoadImageW.argtypes = [
                wintypes.HINSTANCE, wintypes.LPCWSTR, wintypes.UINT,
                ctypes.c_int, ctypes.c_int, wintypes.UINT,
            ]
            user32.LoadImageW.restype = wintypes.HANDLE
            user32.LoadIconW.argtypes = [wintypes.HINSTANCE, ctypes.c_void_p]
            user32.LoadIconW.restype = wintypes.HICON
            user32.CreatePopupMenu.argtypes = []
            user32.CreatePopupMenu.restype = wintypes.HMENU
            user32.AppendMenuW.argtypes = [wintypes.HMENU, wintypes.UINT, WPARAM, wintypes.LPCWSTR]
            user32.AppendMenuW.restype = wintypes.BOOL
            user32.GetCursorPos.argtypes = [ctypes.POINTER(wintypes.POINT)]
            user32.GetCursorPos.restype = wintypes.BOOL
            user32.SetForegroundWindow.argtypes = [wintypes.HWND]
            user32.SetForegroundWindow.restype = wintypes.BOOL
            user32.TrackPopupMenu.argtypes = [
                wintypes.HMENU, wintypes.UINT, ctypes.c_int, ctypes.c_int,
                ctypes.c_int, wintypes.HWND, ctypes.c_void_p,
            ]
            user32.TrackPopupMenu.restype = wintypes.BOOL
            user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, WPARAM, LPARAM]
            user32.PostMessageW.restype = wintypes.BOOL
            user32.DestroyMenu.argtypes = [wintypes.HMENU]
            user32.DestroyMenu.restype = wintypes.BOOL
            user32.DestroyWindow.argtypes = [wintypes.HWND]
            user32.DestroyWindow.restype = wintypes.BOOL
            user32.PostQuitMessage.argtypes = [ctypes.c_int]
            user32.PostQuitMessage.restype = None
            user32.GetMessageW.argtypes = [ctypes.POINTER(wintypes.MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT]
            user32.GetMessageW.restype = ctypes.c_int
            user32.TranslateMessage.argtypes = [ctypes.POINTER(wintypes.MSG)]
            user32.TranslateMessage.restype = wintypes.BOOL
            user32.DispatchMessageW.argtypes = [ctypes.POINTER(wintypes.MSG)]
            user32.DispatchMessageW.restype = LRESULT
            kernel32.GetModuleHandleW.argtypes = [wintypes.LPCWSTR]
            kernel32.GetModuleHandleW.restype = wintypes.HMODULE
            shell32.Shell_NotifyIconW.argtypes = [wintypes.DWORD, ctypes.c_void_p]
            shell32.Shell_NotifyIconW.restype = wintypes.BOOL

            WM_DESTROY = 0x0002
            WM_CLOSE = 0x0010
            WM_CONTEXTMENU = 0x007B
            WM_COMMAND = 0x0111
            WM_USER = 0x0400
            WM_TRAYICON = WM_USER + 20
            WM_LBUTTONDBLCLK = 0x0203
            WM_RBUTTONUP = 0x0205
            NIN_BALLOONUSERCLICK = WM_USER + 5
            wm_taskbar_created = int(user32.RegisterWindowMessageW("TaskbarCreated") or 0)

            IMAGE_ICON = 1
            LR_LOADFROMFILE = 0x00000010
            LR_DEFAULTSIZE = 0x00000040
            IDI_APPLICATION = 32512

            MF_STRING = 0x00000000
            MF_SEPARATOR = 0x00000800
            TPM_LEFTALIGN = 0x0000
            TPM_BOTTOMALIGN = 0x0020
            TPM_RIGHTBUTTON = 0x0002

            CMD_OPEN = 1001
            CMD_QUIT = 1002

            class GUID(ctypes.Structure):
                _fields_ = [
                    ("Data1", wintypes.DWORD),
                    ("Data2", wintypes.WORD),
                    ("Data3", wintypes.WORD),
                    ("Data4", ctypes.c_ubyte * 8),
                ]

            class NOTIFYICONDATAW(ctypes.Structure):
                _fields_ = [
                    ("cbSize", wintypes.DWORD),
                    ("hWnd", wintypes.HWND),
                    ("uID", wintypes.UINT),
                    ("uFlags", wintypes.UINT),
                    ("uCallbackMessage", wintypes.UINT),
                    ("hIcon", wintypes.HICON),
                    ("szTip", wintypes.WCHAR * 128),
                    ("dwState", wintypes.DWORD),
                    ("dwStateMask", wintypes.DWORD),
                    ("szInfo", wintypes.WCHAR * 256),
                    ("uTimeoutOrVersion", wintypes.UINT),
                    ("szInfoTitle", wintypes.WCHAR * 64),
                    ("dwInfoFlags", wintypes.DWORD),
                    ("guidItem", GUID),
                    ("hBalloonIcon", wintypes.HICON),
                ]

            class WNDCLASSW(ctypes.Structure):
                _fields_ = [
                    ("style", wintypes.UINT),
                    ("lpfnWndProc", WNDPROCTYPE),
                    ("cbClsExtra", ctypes.c_int),
                    ("cbWndExtra", ctypes.c_int),
                    ("hInstance", wintypes.HINSTANCE),
                    ("hIcon", wintypes.HICON),
                    ("hCursor", wintypes.HANDLE),
                    ("hbrBackground", wintypes.HBRUSH),
                    ("lpszMenuName", wintypes.LPCWSTR),
                    ("lpszClassName", wintypes.LPCWSTR),
                ]

            user32.RegisterClassW.argtypes = [ctypes.POINTER(WNDCLASSW)]
            user32.RegisterClassW.restype = wintypes.ATOM

            menu_open = False

            def show_context_menu(hwnd: int) -> None:
                nonlocal menu_open
                if menu_open:
                    return
                hmenu = user32.CreatePopupMenu()
                if not hmenu:
                    return
                menu_open = True
                try:
                    user32.AppendMenuW(hmenu, MF_STRING, CMD_OPEN, self._open_label)
                    user32.AppendMenuW(hmenu, MF_SEPARATOR, 0, None)
                    user32.AppendMenuW(hmenu, MF_STRING, CMD_QUIT, self._quit_label)
                    pt = wintypes.POINT()
                    user32.GetCursorPos(ctypes.byref(pt))
                    user32.SetForegroundWindow(hwnd)
                    user32.TrackPopupMenu(
                        hmenu,
                        TPM_LEFTALIGN | TPM_BOTTOMALIGN | TPM_RIGHTBUTTON,
                        pt.x,
                        pt.y,
                        0,
                        hwnd,
                        None,
                    )
                    user32.PostMessageW(hwnd, 0, 0, 0)
                except Exception as exc:
                    print(f"[WindowsTray] Context menu error: {exc}", file=sys.stderr, flush=True)
                finally:
                    menu_open = False
                    user32.DestroyMenu(hmenu)

            def wnd_proc(hwnd, msg, wparam, lparam):
                if wm_taskbar_created and msg == wm_taskbar_created:
                    self._readd_tray_icon(shell32)
                    return 0
                if msg == WM_TRAYICON:
                    event_id = lparam & 0xFFFF
                    if event_id == NIN_BALLOONUSERCLICK:
                        threading.Thread(target=self._handle_balloon_click, daemon=True).start()
                    elif event_id == WM_LBUTTONDBLCLK:
                        if self._on_open:
                            threading.Thread(target=self._on_open, daemon=True).start()
                    elif event_id in (WM_RBUTTONUP, WM_CONTEXTMENU):
                        show_context_menu(hwnd)
                    return 0
                if msg == WM_COMMAND:
                    cmd_id = wparam & 0xFFFF
                    if cmd_id == CMD_OPEN and self._on_open:
                        threading.Thread(target=self._on_open, daemon=True).start()
                    elif cmd_id == CMD_QUIT and self._on_quit:
                        threading.Thread(target=self._on_quit, daemon=True).start()
                    return 0
                if msg == WM_CLOSE:
                    user32.DestroyWindow(hwnd)
                    return 0
                if msg == WM_DESTROY:
                    with self._lock:
                        if self._nid is not None:
                            shell32.Shell_NotifyIconW(NIM_DELETE, ctypes.byref(self._nid))
                            self._nid = None
                        self._hwnd = 0
                    user32.PostQuitMessage(0)
                    return 0
                return user32.DefWindowProcW(hwnd, msg, wparam, lparam)

            with self._lock:
                if self._stop_requested:
                    self._ready.set()
                    return

            self._wndproc_ref = WNDPROCTYPE(wnd_proc)
            hinst = kernel32.GetModuleHandleW(None)
            class_name = f"ImageXTrayHost_{os.getpid()}"

            wc = WNDCLASSW()
            wc.lpfnWndProc = self._wndproc_ref
            wc.hInstance = hinst
            wc.lpszClassName = class_name
            user32.RegisterClassW(ctypes.byref(wc))

            hwnd = user32.CreateWindowExW(
                0,
                class_name,
                "ImageX Tray",
                0,
                0,
                0,
                0,
                0,
                0,
                0,
                hinst,
                None,
            )
            if not hwnd:
                self._ready.set()
                return
            with self._lock:
                abort_early = self._stop_requested
            if abort_early:
                user32.DestroyWindow(hwnd)
                self._ready.set()
                return

            hicon = 0
            if self.icon_path and os.path.isfile(self.icon_path):
                hicon = user32.LoadImageW(
                    0,
                    self.icon_path,
                    IMAGE_ICON,
                    0,
                    0,
                    LR_LOADFROMFILE | LR_DEFAULTSIZE,
                )
            if not hicon:
                hicon = user32.LoadIconW(0, IDI_APPLICATION)

            nid = NOTIFYICONDATAW()
            nid.cbSize = ctypes.sizeof(NOTIFYICONDATAW)
            nid.hWnd = hwnd
            nid.uID = 1
            nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP
            nid.uCallbackMessage = WM_TRAYICON
            nid.hIcon = hicon
            nid.szTip = self.tooltip[:127]

            abort_early = False
            with self._lock:
                if self._stop_requested:
                    abort_early = True
                else:
                    self._hwnd = hwnd
                    self._nid = nid
                    self._user32 = user32
                    self._shell32 = shell32
            if abort_early:
                user32.DestroyWindow(hwnd)
                self._ready.set()
                return
            self._ready.set()

            self._add_tray_icon(
                shell32,
                nid,
                retries=self._add_icon_retries,
                delay=self._add_icon_delay,
                stop_check=lambda: not self._running,
            )

            msg = wintypes.MSG()
            while user32.GetMessageW(ctypes.byref(msg), 0, 0, 0) > 0:
                user32.TranslateMessage(ctypes.byref(msg))
                user32.DispatchMessageW(ctypes.byref(msg))
        except Exception:
            self._ready.set()
        finally:
            with self._lock:
                self._running = False
                self._hwnd = 0
                self._nid = None
                self._user32 = None
                self._shell32 = None
