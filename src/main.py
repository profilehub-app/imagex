"""
Main Entrypoint for IMAGEX Media Suite.
Supports launching the web server or running CLI investigation on target URLs.
"""

from datetime import datetime
import multiprocessing
import os
from pathlib import Path
import threading
import sys
import traceback
import argparse
import asyncio
import socket
import uvicorn

if not getattr(sys, "frozen", False):
    _repo_root = str(Path(__file__).resolve().parents[1])
    if _repo_root not in sys.path:
        sys.path.insert(0, _repo_root)

from src.core.runtime_paths import WINDOWS_APP_USER_MODEL_ID, get_app_base_dir

_STDERR_WAS_NONE = sys.stderr is None
_STARTUP_LOG_MAX_BYTES = 64 * 1024

if sys.platform == "win32":
    # PyInstaller's windowed launcher can leave both streams unset. Uvicorn's
    # default logging formatter calls isatty() during server startup.
    for name in ("stdout", "stderr"):
        stream = getattr(sys, name)
        if stream is None:
            setattr(sys, name, open(os.devnull, "w", encoding="utf-8", errors="replace"))
        elif hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    try:
        if sys.version_info < (3, 14):
            asyncio.set_event_loop_policy(asyncio.WindowsProactorEventLoopPolicy())
    except Exception:
        pass

if __name__ != "__mp_main__":
    # The desktop UI includes the Music Hub. Keep an explicit opt-out and
    # leave the API's loopback, LAN pairing, and Safe Mode checks in place.
    os.environ.setdefault("IMAGEX_MUSIC_LAB", "1")
    from src.browser.engine import BrowserEngine
    from src.browser.tools import BrowserTools
    from src.validator.validator import ImageValidator
    from src.investigator.investigator import OriginalImageInvestigator
    from src.agent.brain import SemanticAgentBrain
    from src.agent.llm_adapter import LLMAdapter
    from src.observability.debugger import AgentDebugger
    from src.server.server import app


def _log_startup_error(msg: str, *, background: bool = False) -> None:
    """Persist startup/boot failures when running silently or when stderr was unavailable."""
    if not (background or _STDERR_WAS_NONE or sys.stderr is None):
        return
    try:
        log_path = get_app_base_dir() / "data" / "desktop_startup.log"
        log_path.parent.mkdir(parents=True, exist_ok=True)
        if log_path.exists() and log_path.stat().st_size > _STARTUP_LOG_MAX_BYTES:
            tail = log_path.read_bytes()[-(_STARTUP_LOG_MAX_BYTES // 2):]
            log_path.write_bytes(tail)
        timestamp = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        with log_path.open("a", encoding="utf-8", errors="replace") as handle:
            handle.write(f"[{timestamp}] {msg}\n")
    except Exception:
        pass


def _show_desktop_window_impl(
    *,
    desktop_server,
    win,
    gui_ready: threading.Event,
    desktop_api=None,
) -> bool:
    """Reveal and focus the desktop window once the server and GUI loop are ready."""
    shown_event = getattr(getattr(win, "events", None), "shown", None)
    window_shown = bool(shown_event and shown_event.is_set())
    if not desktop_server.accepting or not (gui_ready.is_set() or window_shown):
        return False
    try:
        win.show()
    except Exception:
        return False
    try:
        win.restore()
    except Exception:
        pass
    try:
        hwnd = desktop_api._get_hwnd() if desktop_api is not None else None
        if hwnd and sys.platform == "win32":
            import ctypes
            ctypes.windll.user32.ShowWindow(hwnd, 9)  # SW_RESTORE
            ctypes.windll.user32.SetForegroundWindow(hwnd)
    except Exception:
        pass
    return True


def _get_local_ips() -> list[str]:
    """Returns local network IPv4 addresses for mobile access (e.g. iPhone on Wi-Fi)."""
    ips = []
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        primary = s.getsockname()[0]
        s.close()
        if primary and primary != "127.0.0.1":
            ips.append(primary)
    except Exception:
        pass

    try:
        hostname = socket.gethostname()
        for ip in socket.gethostbyname_ex(hostname)[2]:
            if not ip.startswith("127.") and not ip.startswith("169.254.") and ip not in ips:
                ips.append(ip)
    except Exception:
        pass

    return ips if ips else ["127.0.0.1"]


async def run_cli_investigation(
    url: str,
    headless: bool = True,
    llm_base: str = "http://localhost:11434/v1",
    model_name: str = "qwen2.5:32b",
):
    """Runs investigation on a single URL and prints structured report to console."""
    print(f"\n[AI-Agent] Starting investigation on: {url} (Model: {model_name})")
    engine = BrowserEngine(headless=headless, max_concurrent_tabs=3)
    await engine.start()

    try:
        tools = BrowserTools(engine=engine)
        validator = ImageValidator()
        investigator = OriginalImageInvestigator(tools=tools, validator=validator)
        llm = LLMAdapter(api_base=llm_base, model_name=model_name)
        await llm.check_availability()

        brain = SemanticAgentBrain(
            engine=engine,
            tools=tools,
            validator=validator,
            investigator=investigator,
            llm_adapter=llm,
        )

        album = await brain.run(url)
        report = AgentDebugger.format_console_report(album)
        print("\n" + report)
    finally:
        await engine.close()


def _is_protocol_launch(url: str | None) -> bool:
    """Return True when launched via the registered ``imagex://`` Windows URL protocol."""
    return bool(url and url.strip().lower().startswith("imagex://"))


def _configure_windows_app_identity() -> None:
    """Register the Windows AppUserModelID so taskbar pins, tray, and volume mixer stay unified."""
    if sys.platform != "win32":
        return
    try:
        import ctypes

        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID(WINDOWS_APP_USER_MODEL_ID)
    except Exception:
        pass


def main():
    parser = argparse.ArgumentParser(description="IMAGEX Browser Agent for Media Discovery")
    parser.add_argument("url", nargs="?", help="Target album or gallery URL to investigate")
    parser.add_argument("--server", action="store_true", help="Launch FastAPI Web UI server")
    parser.add_argument("--no-window", action="store_true", help="Runs web server only, without opening desktop window")
    parser.add_argument("--background", action="store_true", help="Start desktop host silently hidden in the system tray")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", 8100)), help="Port for web server (default 8100 or $PORT)")
    parser.add_argument("--host", type=str, default=os.environ.get("HOST", "0.0.0.0"), help="Host for web server (default 0.0.0.0)")
    parser.add_argument("--reload", action="store_true", help="Enable auto-reload on code change")
    parser.add_argument("--headed", action="store_true", help="Run browser in visible headed mode")
    parser.add_argument("--model", type=str, default="qwen2.5:32b", help="Model name (default: qwen2.5:32b)")
    parser.add_argument("--llm-base", type=str, default="http://localhost:11434/v1", help="Local LLM API base URL")

    parser.add_argument("--check-chromium", metavar="RESULT_FILE", help=argparse.SUPPRESS)
    parser.add_argument("--check-video-probe", nargs=2, metavar=("VIDEO", "RESULT_FILE"), help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.check_video_probe:
        import json
        import shutil
        import subprocess
        from src.server.video_service import probe_video_file

        video, output = args.check_video_probe
        tool = shutil.which("ffprobe")
        bundled = bool(tool and getattr(sys, "frozen", False)
                       and Path(tool).resolve() == (Path(sys._MEIPASS) / "media-tools" / "ffprobe.exe").resolve())
        result = {"bundled": bundled}
        try:
            if not bundled:
                raise RuntimeError("FFprobe did not resolve to the bundled tool.")
            subprocess.run(
                [tool, "-v", "error", "-show_streams", video], check=True, capture_output=True,
                timeout=8, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            result.update(probe_video_file(video))
        except Exception as exc:
            result["error"] = str(exc)
        Path(output).write_text(json.dumps(result), encoding="utf-8")
        raise SystemExit(0 if result.get("duration_seconds", 0) > 0 and result.get("width", 0) > 0 else 1)

    if args.check_chromium:
        import json
        from playwright.async_api import async_playwright

        async def check_chromium():
            from src.browser.provisioning import require_browser
            await require_browser(wait=True)
            async with async_playwright() as playwright:
                browser = await playwright.chromium.launch(headless=True)
                try:
                    page = await browser.new_page()
                    await page.goto("data:text/html,<title>ImageX Chromium check</title>")
                    return {"ok": await page.title() == "ImageX Chromium check", "version": browser.version}
                finally:
                    await browser.close()

        try:
            result = asyncio.run(check_chromium())
        except Exception as exc:
            result = {"ok": False, "error": str(exc)}
        Path(args.check_chromium).write_text(json.dumps(result), encoding="utf-8")
        raise SystemExit(0 if result["ok"] else 1)

    if args.server or not args.url or _is_protocol_launch(args.url):
        local_ips = _get_local_ips()
        ts_url = None
        try:
            from src.server.tailscale_remote_service import get_tailscale_remote_service
            ts_status = get_tailscale_remote_service(default_port=args.port).reconcile_on_startup(port=args.port)
            if ts_status.get("serve_active") and ts_status.get("url"):
                ts_url = ts_status["url"]
        except Exception:
            ts_url = None
        print("\n" + "=" * 65)
        print(" IMAGEX Media Suite Server Running")
        print(f" Computador Local: http://localhost:{args.port}")
        for ip in local_ips:
            print(f" iPhone / Wi-Fi:   http://{ip}:{args.port}")
        if ts_url:
            print(f" Tailscale HTTPS:  {ts_url}")
        print(f" Default Model:    {args.model}")
        print(f" Mock Tests:       http://localhost:{args.port}/mock/gallery/album-1")
        print("=" * 65 + "\n")

        # Se pediu --server ou --no-window, roda diretamente no main thread com resiliência
        if args.server or getattr(args, 'no_window', False):
            import time
            while True:
                try:
                    uvicorn.run(app, host=args.host, port=args.port, loop="asyncio")
                    break
                except KeyboardInterrupt:
                    print("\nA encerrar servidor...")
                    break
                except Exception as e:
                    print(f"\n[Server] Reiniciando uvicorn após erro: {e}", flush=True)
                    time.sleep(1)
        else:
            import webview

            from src.core.desktop_server import DesktopServer
            from src.server.desktop_background_service import get_desktop_background_service
            from src.server.desktop_overlay_service import get_desktop_overlay_service
            from src.server.notifications_service import get_notifications_service

            background = args.background
            notif_lang = str(get_notifications_service().get_config(safe_mode_enabled=False).get("language") or "en-US")
            is_pt = notif_lang.lower().startswith("pt")

            def _report_startup_failure(exc: Exception) -> None:
                msg = f"ImageX desktop startup failed: {exc}"
                print(msg, file=sys.stderr)
                _log_startup_error(msg, background=background)
                if sys.platform == "win32" and not background:
                    import ctypes

                    message = (
                        f"O servidor local do IMAGEX não iniciou na porta {args.port}. Tente abrir o aplicativo novamente."
                        if is_pt
                        else f"The IMAGEX local server could not start on port {args.port}. Try opening the app again."
                    )
                    ctypes.windll.user32.MessageBoxW(None, message, "IMAGEX", 0x10)

            try:
                desktop_server = DesktopServer.reserve(app, args.host, args.port, background=background)
            except OSError as exc:
                _report_startup_failure(exc)
                return
            if desktop_server is None:
                return

            # Modo desktop nativo (PyWebView com API de tela cheia do monitor)
            class DesktopApi:
                def __init__(self):
                    self._is_fullscreen = False
                    self._saved_wp = None

                def _get_hwnd(self):
                    if sys.platform != "win32":
                        return None
                    try:
                        import ctypes
                        from ctypes import wintypes

                        # 1. Tenta obter pelo window.native do pywebview (.ToInt64 ou .ToInt32)
                        if hasattr(webview, "windows") and webview.windows:
                            win = webview.windows[0]
                            if hasattr(win, "native") and win.native:
                                h = getattr(win.native, "Handle", None)
                                if h is not None:
                                    if hasattr(h, "ToInt64"):
                                        return h.ToInt64()
                                    elif hasattr(h, "ToInt32"):
                                        return h.ToInt32()
                                    else:
                                        return int(h)
                            if hasattr(win, "handle") and win.handle:
                                return int(win.handle)

                        # 2. Enumera as janelas visiveis pertencentes ao processo atual (100% resiliente)
                        pid = os.getpid()
                        found_hwnds = []
                        def _enum_proc(h_wnd, lparam):
                            if ctypes.windll.user32.IsWindowVisible(h_wnd):
                                wpid = wintypes.DWORD()
                                ctypes.windll.user32.GetWindowThreadProcessId(h_wnd, ctypes.byref(wpid))
                                if wpid.value == pid:
                                    found_hwnds.append(h_wnd)
                            return True
                        WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
                        ctypes.windll.user32.EnumWindows(WNDENUMPROC(_enum_proc), 0)
                        if found_hwnds:
                            return found_hwnds[0]

                        # 3. Fallback por titulos conhecidos
                        for title in ["IMAGEX - Media Suite", "IMAGEX", "Media Suite", "Media Extractor", "Extrator de Mídia", "Extrator de Midia"]:
                            h = ctypes.windll.user32.FindWindowW(None, title)
                            if h:
                                return h
                    except Exception as e:
                        print(f"[DesktopApi] Erro ao obter HWND: {e}", flush=True)
                    return None

                def set_fullscreen(self, value: bool) -> bool:
                    target = bool(value)
                    try:
                        if sys.platform == "win32":
                            import ctypes
                            from ctypes import wintypes
                            user32 = ctypes.windll.user32
                            dwmapi = getattr(ctypes.windll, "dwmapi", None)

                            hwnd = self._get_hwnd()
                            if hwnd:
                                GWL_STYLE = -16
                                WS_CAPTION = 0x00C00000
                                WS_THICKFRAME = 0x00040000
                                WS_MINIMIZEBOX = 0x00020000
                                WS_MAXIMIZEBOX = 0x00010000
                                WS_SYSMENU = 0x00080000
                                WS_OVERLAPPEDWINDOW = (WS_CAPTION | WS_SYSMENU | WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX)
                                SWP_FRAMECHANGED = 0x0020
                                SWP_NOOWNERZORDER = 0x0200
                                SWP_NOMOVE = 0x0002
                                SWP_NOSIZE = 0x0001
                                SWP_NOZORDER = 0x0004
                                HWND_TOP = 0

                                class WINDOWPLACEMENT(ctypes.Structure):
                                    _fields_ = [
                                        ("length", wintypes.UINT),
                                        ("flags", wintypes.UINT),
                                        ("showCmd", wintypes.UINT),
                                        ("ptMinPosition", wintypes.POINT),
                                        ("ptMaxPosition", wintypes.POINT),
                                        ("rcNormalPosition", wintypes.RECT)
                                    ]

                                class MONITORINFO(ctypes.Structure):
                                    _fields_ = [
                                        ("cbSize", wintypes.DWORD),
                                        ("rcMonitor", wintypes.RECT),
                                        ("rcWork", wintypes.RECT),
                                        ("dwFlags", wintypes.DWORD)
                                    ]

                                dwStyle = user32.GetWindowLongW(hwnd, GWL_STYLE)

                                if target and not self._is_fullscreen:
                                    wp = WINDOWPLACEMENT()
                                    wp.length = ctypes.sizeof(WINDOWPLACEMENT)
                                    mi = MONITORINFO()
                                    mi.cbSize = ctypes.sizeof(MONITORINFO)
                                    hMon = user32.MonitorFromWindow(hwnd, 2)

                                    if user32.GetWindowPlacement(hwnd, ctypes.byref(wp)) and user32.GetMonitorInfoW(hMon, ctypes.byref(mi)):
                                        self._saved_wp = wp

                                        # Desativa cantos arredondados e borda no DWM do Windows 11
                                        if dwmapi:
                                            try:
                                                corner_pref = ctypes.c_int(1) # DWMWCP_DONOTROUND
                                                dwmapi.DwmSetWindowAttribute(hwnd, 33, ctypes.byref(corner_pref), ctypes.sizeof(corner_pref))
                                                border_none = ctypes.c_uint32(0xFFFFFFFE) # DWMWA_COLOR_NONE
                                                dwmapi.DwmSetWindowAttribute(hwnd, 34, ctypes.byref(border_none), ctypes.sizeof(border_none))
                                            except Exception:
                                                pass

                                        # Remove WS_OVERLAPPEDWINDOW e expande cobrindo o monitor inteiro sem forçar WS_MAXIMIZE
                                        user32.SetWindowLongW(hwnd, GWL_STYLE, dwStyle & ~WS_OVERLAPPEDWINDOW)
                                        mx = mi.rcMonitor.left
                                        my = mi.rcMonitor.top
                                        mw = mi.rcMonitor.right - mi.rcMonitor.left
                                        mh = mi.rcMonitor.bottom - mi.rcMonitor.top
                                        user32.SetWindowPos(hwnd, HWND_TOP, mx, my, mw, mh, SWP_NOOWNERZORDER | SWP_FRAMECHANGED)
                                        self._is_fullscreen = True
                                        return True

                                elif not target and self._is_fullscreen:
                                    # Restaura decorações e estilo da janela
                                    user32.SetWindowLongW(hwnd, GWL_STYLE, dwStyle | WS_OVERLAPPEDWINDOW)

                                    # Restaura cantos arredondados padrão DWM do Windows 11
                                    if dwmapi:
                                        try:
                                            corner_pref = ctypes.c_int(0) # DWMWCP_DEFAULT
                                            dwmapi.DwmSetWindowAttribute(hwnd, 33, ctypes.byref(corner_pref), ctypes.sizeof(corner_pref))
                                            border_default = ctypes.c_uint32(0xFFFFFFFF) # DWMWA_COLOR_DEFAULT
                                            dwmapi.DwmSetWindowAttribute(hwnd, 34, ctypes.byref(border_default), ctypes.sizeof(border_default))
                                        except Exception:
                                            pass

                                    # Restaura o estado exato anterior da janela (se estava maximizada, volta maximizada; se estava normal, volta normal)
                                    if self._saved_wp:
                                        user32.SetWindowPlacement(hwnd, ctypes.byref(self._saved_wp))
                                    user32.SetWindowPos(hwnd, 0, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOOWNERZORDER | SWP_FRAMECHANGED)
                                    self._is_fullscreen = False
                                    return True
                    except Exception as e:
                        print(f"[DesktopApi Win32] Erro na alternancia de janela: {e}", flush=True)

                    # Fallback com PyWebView direto
                    try:
                        if hasattr(webview, "windows") and webview.windows:
                            win = webview.windows[0]
                            if self._is_fullscreen != target:
                                if hasattr(win, "toggle_fullscreen"):
                                    win.toggle_fullscreen()
                                elif not target and hasattr(win, "restore"):
                                    win.restore()
                            self._is_fullscreen = target
                            return True
                    except Exception as e:
                        print(f"[DesktopApi Fallback] Erro: {e}", flush=True)

                    self._is_fullscreen = target
                    return False

                def toggle_fullscreen(self) -> bool:
                    return self.set_fullscreen(not self._is_fullscreen)

                def restore_window(self) -> bool:
                    return self.set_fullscreen(False)

                def is_fullscreen(self) -> bool:
                    return self._is_fullscreen

                def hide_overlay(self, reason: str = "close") -> bool:
                    return get_desktop_overlay_service().hide_overlay(restore_focus=(reason != "blur"))

                def toggle_overlay(self) -> bool:
                    return get_desktop_overlay_service().toggle_overlay()

            _configure_windows_app_identity()
            desktop_api = DesktopApi()

            win = webview.create_window(
                title="IMAGEX - Media Suite",
                url=f"http://127.0.0.1:{desktop_server.port}",
                width=1280,
                height=800,
                resizable=True,
                background_color='#000000',
                js_api=desktop_api,
                hidden=background,
            )

            overlay_win = None
            if sys.platform == "win32":
                try:
                    # Keep on_top=False & transparent=False at creation time so WinForms/WebView2
                    # never leaks a topmost or solid-white ghost slab over the Windows Desktop.
                    overlay_win = webview.create_window(
                        title="IMAGEX Overlay",
                        url=f"http://127.0.0.1:{desktop_server.port}/#/overlay-notifications",
                        width=404,
                        height=840,
                        x=-32000,
                        y=-32000,
                        resizable=False,
                        frameless=True,
                        on_top=False,
                        transparent=False,
                        background_color='#0b101d',
                        js_api=desktop_api,
                        hidden=True,
                    )
                except Exception as exc:
                    _log_startup_error(f"Overlay window init failed: {exc}", background=background)
                    overlay_win = None
            base_dir = getattr(sys, '_MEIPASS', os.path.abspath(os.path.join(os.path.dirname(__file__), '..')))
            icon_file = os.path.join(base_dir, 'assets', 'app-icon.ico')
            if not os.path.exists(icon_file):
                icon_file = os.path.abspath(os.path.join(os.getcwd(), 'assets', 'app-icon.ico'))
            icon_path = icon_file if os.path.exists(icon_file) else None

            from src.server.windows_tray import WindowsTrayManager

            bg_service = get_desktop_background_service()
            try:
                bg_service.reconcile_windows_startup()
            except Exception as exc:
                _log_startup_error(f"Windows startup reconciliation failed: {exc}", background=background)

            force_quit = {"value": False}
            gui_ready = threading.Event()

            def _mark_gui_ready(*_args, **_kwargs) -> None:
                gui_ready.set()

            if hasattr(win, "events"):
                if hasattr(win.events, "loaded"):
                    win.events.loaded += _mark_gui_ready
                if hasattr(win.events, "shown"):
                    win.events.shown += _mark_gui_ready

            def _show_desktop_window() -> bool:
                return _show_desktop_window_impl(
                    desktop_server=desktop_server,
                    win=win,
                    gui_ready=gui_ready,
                    desktop_api=desktop_api,
                )

            tray_manager = WindowsTrayManager(
                icon_path=icon_path,
                tooltip="ImageX - Media Suite",
                on_open=_show_desktop_window,
                on_quit=lambda: _quit_desktop_app(),
                open_label="Abrir ImageX" if is_pt else "Open ImageX",
                quit_label="Encerrar ImageX" if is_pt else "Quit ImageX",
            )

            def _hide_desktop_to_tray():
                tray_manager.start()
                try:
                    win.hide()
                except Exception:
                    pass
                if bg_service.claim_tray_hint():
                    tray_manager.show_notification(
                        "ImageX",
                        (
                            "Rodando em segundo plano. Seu celular continua conectado; clique com o botão direito no ícone para encerrar."
                            if is_pt
                            else "Still running in the background. Your phone stays connected; right-click the tray icon to quit."
                        ),
                    )

            overlay_service = get_desktop_overlay_service()
            overlay_state = {"visible": False, "prev_hwnd": None, "seq": 0, "lock": threading.Lock()}

            def _bind_overlay_win32(user32):
                import ctypes
                from ctypes import wintypes
                user32.GetForegroundWindow.argtypes = []
                user32.GetForegroundWindow.restype = wintypes.HWND
                user32.SetForegroundWindow.argtypes = [wintypes.HWND]
                user32.SetForegroundWindow.restype = wintypes.BOOL
                user32.BringWindowToTop.argtypes = [wintypes.HWND]
                user32.BringWindowToTop.restype = wintypes.BOOL
                user32.IsWindow.argtypes = [wintypes.HWND]
                user32.IsWindow.restype = wintypes.BOOL
                user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
                user32.ShowWindow.restype = wintypes.BOOL
                user32.GetAsyncKeyState.argtypes = [ctypes.c_int]
                user32.GetAsyncKeyState.restype = ctypes.c_short
                user32.GetCursorPos.argtypes = [ctypes.POINTER(wintypes.POINT)]
                user32.GetCursorPos.restype = wintypes.BOOL
                user32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
                user32.GetWindowRect.restype = wintypes.BOOL
                user32.MonitorFromWindow.argtypes = [wintypes.HWND, wintypes.DWORD]
                user32.MonitorFromWindow.restype = wintypes.HMONITOR
                user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
                user32.GetWindowThreadProcessId.restype = wintypes.DWORD
                user32.AttachThreadInput.argtypes = [wintypes.DWORD, wintypes.DWORD, wintypes.BOOL]
                user32.AttachThreadInput.restype = wintypes.BOOL
                user32.SetWindowPos.argtypes = [
                    wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int,
                    ctypes.c_int, ctypes.c_int, wintypes.UINT,
                ]
                user32.SetWindowPos.restype = wintypes.BOOL

            def _force_foreground_win32(target_hwnd, source_hwnd=None):
                if sys.platform != "win32" or not target_hwnd:
                    return
                import ctypes
                from ctypes import wintypes
                user32 = ctypes.windll.user32
                kernel32 = ctypes.windll.kernel32
                _bind_overlay_win32(user32)
                fg_hwnd = source_hwnd or user32.GetForegroundWindow()
                cur_tid = int(kernel32.GetCurrentThreadId())
                fg_tid = int(user32.GetWindowThreadProcessId(fg_hwnd, None)) if fg_hwnd else 0
                attached = False
                try:
                    if fg_tid and fg_tid != cur_tid:
                        attached = bool(user32.AttachThreadInput(fg_tid, cur_tid, True))
                    user32.BringWindowToTop(target_hwnd)
                    user32.SetForegroundWindow(target_hwnd)
                except Exception:
                    pass
                finally:
                    if attached:
                        try:
                            user32.AttachThreadInput(fg_tid, cur_tid, False)
                        except Exception:
                            pass

            def _get_overlay_hwnd():
                if sys.platform != "win32" or overlay_win is None:
                    return None
                try:
                    if hasattr(overlay_win, "native") and overlay_win.native:
                        h = getattr(overlay_win.native, "Handle", None)
                        if h is not None:
                            if hasattr(h, "ToInt64"):
                                return h.ToInt64()
                            if hasattr(h, "ToInt32"):
                                return h.ToInt32()
                            return int(h)
                    if hasattr(overlay_win, "handle") and overlay_win.handle:
                        return int(overlay_win.handle)
                except Exception:
                    pass
                return None

            def _configure_overlay_window_win32(anchor_hwnd=None):
                if sys.platform != "win32" or overlay_win is None:
                    return None
                import ctypes
                from ctypes import wintypes

                user32 = ctypes.windll.user32
                _bind_overlay_win32(user32)
                ov_hwnd = _get_overlay_hwnd()
                if not ov_hwnd:
                    return None

                GWL_EXSTYLE = -20
                WS_EX_TOOLWINDOW = 0x00000080
                WS_EX_APPWINDOW = 0x00040000
                WS_EX_TOPMOST = 0x00000008
                WS_EX_NOACTIVATE = 0x08000000
                try:
                    user32.GetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int]
                    user32.GetWindowLongW.restype = ctypes.c_long
                    user32.SetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int, ctypes.c_long]
                    user32.SetWindowLongW.restype = ctypes.c_long
                    ex_style = int(user32.GetWindowLongW(ov_hwnd, GWL_EXSTYLE))
                    # WS_EX_NOACTIVATE keeps the borderless/fullscreen game in foreground so Windows Taskbar never pops up
                    ex_style = (ex_style | WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_NOACTIVATE) & ~WS_EX_APPWINDOW
                    user32.SetWindowLongW(ov_hwnd, GWL_EXSTYLE, ex_style)
                except Exception:
                    pass

                class MONITORINFO(ctypes.Structure):
                    _fields_ = [
                        ("cbSize", wintypes.DWORD),
                        ("rcMonitor", wintypes.RECT),
                        ("rcWork", wintypes.RECT),
                        ("dwFlags", wintypes.DWORD),
                    ]

                user32.GetMonitorInfoW.argtypes = [wintypes.HMONITOR, ctypes.POINTER(MONITORINFO)]
                user32.GetMonitorInfoW.restype = wintypes.BOOL
                mi = MONITORINFO()
                mi.cbSize = ctypes.sizeof(MONITORINFO)
                ref_hwnd = anchor_hwnd if anchor_hwnd and user32.IsWindow(anchor_hwnd) else ov_hwnd
                h_mon = user32.MonitorFromWindow(ref_hwnd, 2)
                if h_mon and user32.GetMonitorInfoW(h_mon, ctypes.byref(mi)):
                    mon_left = mi.rcMonitor.left
                    mon_top = mi.rcMonitor.top
                    mon_right = mi.rcMonitor.right
                    mon_height = max(480, mi.rcMonitor.bottom - mi.rcMonitor.top)
                    panel_w = min(404, max(320, mon_right - mon_left))
                    x = mon_right - panel_w
                    HWND_TOPMOST = wintypes.HWND(-1)
                    SWP_SHOWWINDOW = 0x0040
                    SWP_NOACTIVATE = 0x0010
                    SWP_FRAMECHANGED = 0x0020
                    user32.SetWindowPos(
                        ov_hwnd,
                        HWND_TOPMOST,
                        int(x),
                        int(mon_top),
                        int(panel_w),
                        int(mon_height),
                        SWP_SHOWWINDOW | SWP_NOACTIVATE | SWP_FRAMECHANGED,
                    )
                    # Wake WinForms WebView2 child control & child HWNDs (hidden=True at startup leaves
                    # CoreWebView2Controller.IsVisible=False and child HWNDs hidden/0x0 if only Win32 ShowWindow is called).
                    try:
                        u32_child = ctypes.WinDLL("user32", use_last_error=True)
                        u32_child.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
                        u32_child.ShowWindow.restype = wintypes.BOOL
                        u32_child.MoveWindow.argtypes = [wintypes.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.BOOL]
                        u32_child.MoveWindow.restype = wintypes.BOOL
                        u32_child.GetParent.argtypes = [wintypes.HWND]
                        u32_child.GetParent.restype = wintypes.HWND
                        WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
                        u32_child.EnumChildWindows.argtypes = [wintypes.HWND, WNDENUMPROC, wintypes.LPARAM]
                        u32_child.EnumChildWindows.restype = wintypes.BOOL
                        child_hwnds = []

                        def _collect_child(ch_hwnd, _lp):
                            if u32_child.GetParent(ch_hwnd) == ov_hwnd:
                                child_hwnds.append(ch_hwnd)
                            return True

                        u32_child.EnumChildWindows(ov_hwnd, WNDENUMPROC(_collect_child), 0)
                        for ch_hwnd in child_hwnds:
                            u32_child.ShowWindow(ch_hwnd, 4)  # SW_SHOWNOACTIVATE
                            u32_child.MoveWindow(ch_hwnd, 0, 0, int(panel_w), int(mon_height), True)
                    except Exception:
                        pass

                    try:
                        native_form = getattr(overlay_win, "native", None)
                        if native_form is not None:
                            def _sync_winforms_webview() -> None:
                                try:
                                    rect_obj = getattr(native_form, "ClientRectangle", None)
                                    controls = getattr(native_form, "Controls", None)
                                    if controls is not None:
                                        for ctrl in controls:
                                            try:
                                                ctrl.Visible = True
                                                if rect_obj is not None:
                                                    ctrl.Bounds = rect_obj
                                                controller = getattr(ctrl, "CoreWebView2Controller", None)
                                                if controller is not None:
                                                    controller.IsVisible = True
                                                    if rect_obj is not None:
                                                        controller.Bounds = rect_obj
                                                    notify_fn = getattr(controller, "NotifyParentWindowPositionChanged", None)
                                                    if callable(notify_fn):
                                                        notify_fn()
                                            except Exception:
                                                pass
                                    web_view = getattr(native_form, "web_view", None)
                                    if web_view is not None:
                                        try:
                                            web_view.Visible = True
                                            if rect_obj is not None:
                                                web_view.Bounds = rect_obj
                                            controller = getattr(web_view, "CoreWebView2Controller", None)
                                            if controller is not None:
                                                controller.IsVisible = True
                                                if rect_obj is not None:
                                                    controller.Bounds = rect_obj
                                                notify_fn = getattr(controller, "NotifyParentWindowPositionChanged", None)
                                                if callable(notify_fn):
                                                    notify_fn()
                                        except Exception:
                                            pass
                                    perform_layout = getattr(native_form, "PerformLayout", None)
                                    if callable(perform_layout):
                                        perform_layout()
                                    invalidate = getattr(native_form, "Invalidate", None)
                                    if callable(invalidate):
                                        invalidate(True)
                                except Exception:
                                    pass

                            if getattr(native_form, "InvokeRequired", False):
                                try:
                                    from System import Action  # type: ignore
                                    native_form.BeginInvoke(Action(_sync_winforms_webview))
                                except Exception:
                                    _sync_winforms_webview()
                            else:
                                _sync_winforms_webview()
                    except Exception:
                        pass
                return ov_hwnd

            def _force_hide_overlay_win32() -> None:
                """Unconditionally hide the overlay HWND via Win32 + PyWebView so no ghost window ever remains."""
                if overlay_win is None:
                    return
                if sys.platform == "win32":
                    try:
                        import ctypes
                        from ctypes import wintypes

                        user32 = ctypes.windll.user32
                        _bind_overlay_win32(user32)
                        ov_hwnd = _get_overlay_hwnd()
                        if ov_hwnd and user32.IsWindow(ov_hwnd):
                            SW_HIDE = 0
                            HWND_NOTOPMOST = wintypes.HWND(-2)
                            SWP_HIDEWINDOW = 0x0080
                            SWP_NOACTIVATE = 0x0010
                            SWP_NOSIZE = 0x0001
                            user32.ShowWindow(ov_hwnd, SW_HIDE)
                            user32.SetWindowPos(
                                ov_hwnd,
                                HWND_NOTOPMOST,
                                -32000,
                                -32000,
                                0,
                                0,
                                SWP_HIDEWINDOW | SWP_NOACTIVATE | SWP_NOSIZE,
                            )
                    except Exception:
                        pass
                try:
                    overlay_win.hide()
                except Exception:
                    pass

            def _ensure_overlay_hidden_if_closed(*_args, **_kwargs) -> None:
                with overlay_state["lock"]:
                    is_vis = bool(overlay_state["visible"])
                if not is_vis:
                    _force_hide_overlay_win32()

            if overlay_win is not None and hasattr(overlay_win, "events"):
                if hasattr(overlay_win.events, "loaded"):
                    overlay_win.events.loaded += _ensure_overlay_hidden_if_closed
                if hasattr(overlay_win.events, "shown"):
                    overlay_win.events.shown += _ensure_overlay_hidden_if_closed

            def _show_overlay() -> bool:
                if overlay_win is None or not gui_ready.is_set():
                    return False
                # Strict defense-in-depth: never open overlay when disabled or outside an active game
                if not overlay_service.get_config().get("enabled") or not overlay_service.is_game_active():
                    _force_hide_overlay_win32()
                    return False
                with overlay_state["lock"]:
                    if overlay_state["visible"]:
                        return True
                    prev_hwnd = None
                    if sys.platform == "win32":
                        try:
                            import ctypes
                            user32 = ctypes.windll.user32
                            _bind_overlay_win32(user32)
                            fg = user32.GetForegroundWindow()
                            ov_h = _get_overlay_hwnd()
                            if fg and fg != ov_h:
                                prev_hwnd = fg
                        except Exception:
                            prev_hwnd = None
                    overlay_state["seq"] += 1
                    my_seq = overlay_state["seq"]
                    overlay_state["prev_hwnd"] = prev_hwnd
                    overlay_state["visible"] = True
                try:
                    ov_hwnd = _configure_overlay_window_win32(anchor_hwnd=prev_hwnd)
                    if sys.platform == "win32" and ov_hwnd:
                        import ctypes
                        from ctypes import wintypes
                        user32 = ctypes.windll.user32
                        _bind_overlay_win32(user32)
                        # SW_SHOWNOACTIVATE (4): show overlay topmost WITHOUT stealing foreground from the game,
                        # so Windows Explorer keeps the taskbar hidden behind borderless/fullscreen games.
                        user32.ShowWindow(ov_hwnd, 4)

                        # Dispatch open event AFTER WebView2 is visible (plus a 150ms follow-up for cold wake)
                        def _notify_overlay_open(open_seq: int) -> None:
                            for delay_s in (0.0, 0.15):
                                if delay_s > 0:
                                    time.sleep(delay_s)
                                with overlay_state["lock"]:
                                    if not overlay_state["visible"] or overlay_state["seq"] != open_seq:
                                        return
                                try:
                                    overlay_win.evaluate_js("window.dispatchEvent(new CustomEvent('imagex:overlay-open'))")
                                except Exception:
                                    pass

                        threading.Thread(
                            target=_notify_overlay_open,
                            args=(my_seq,),
                            name="ImageXOverlayNotifyOpen",
                            daemon=True,
                        ).start()

                        # Auto-hide watcher: dismiss on Esc, click outside overlay (back in game), game exit, or Alt+Tab
                        def _watch_active_game(watch_seq: int, game_hwnd, overlay_hwnd) -> None:
                            started_at = time.monotonic()
                            prev_mouse_down = False
                            while True:
                                with overlay_state["lock"]:
                                    if not overlay_state["visible"] or overlay_state["seq"] != watch_seq:
                                        return
                                try:
                                    u32 = ctypes.windll.user32
                                    _bind_overlay_win32(u32)
                                    if game_hwnd and not u32.IsWindow(game_hwnd):
                                        _hide_overlay(restore_focus=False)
                                        return
                                    fg_now = u32.GetForegroundWindow()
                                    if fg_now and fg_now != overlay_hwnd and fg_now != game_hwnd:
                                        if not overlay_service.is_game_active():
                                            _hide_overlay(restore_focus=False)
                                            return
                                    # Close on Escape even while game retains keyboard focus
                                    if time.monotonic() - started_at >= 0.25 and bool(u32.GetAsyncKeyState(0x1B) & 0x8000):
                                        _hide_overlay(restore_focus=False)
                                        return
                                    # Close on fresh left/right click outside overlay rect (clicking back into game)
                                    mouse_down = bool((u32.GetAsyncKeyState(0x01) & 0x8000) or (u32.GetAsyncKeyState(0x02) & 0x8000))
                                    if mouse_down and not prev_mouse_down and (time.monotonic() - started_at >= 0.30):
                                        pt = wintypes.POINT()
                                        rect = wintypes.RECT()
                                        if u32.GetCursorPos(ctypes.byref(pt)) and u32.GetWindowRect(overlay_hwnd, ctypes.byref(rect)):
                                            inside = (rect.left <= pt.x <= rect.right) and (rect.top <= pt.y <= rect.bottom)
                                            if not inside:
                                                _hide_overlay(restore_focus=False)
                                                return
                                    prev_mouse_down = mouse_down
                                except Exception:
                                    pass
                                time.sleep(0.06)

                        threading.Thread(
                            target=_watch_active_game,
                            args=(my_seq, prev_hwnd, ov_hwnd),
                            name="ImageXOverlayGameWatch",
                            daemon=True,
                        ).start()
                    else:
                        overlay_win.show()
                    return True
                except Exception:
                    with overlay_state["lock"]:
                        overlay_state["visible"] = False
                    _force_hide_overlay_win32()
                    return False

            def _hide_overlay(restore_focus: bool = True) -> bool:
                if overlay_win is None:
                    return False
                with overlay_state["lock"]:
                    was_visible = bool(overlay_state["visible"])
                    overlay_state["seq"] += 1
                    overlay_state["visible"] = False
                    prev_hwnd = overlay_state["prev_hwnd"]
                    overlay_state["prev_hwnd"] = None
                try:
                    try:
                        overlay_win.evaluate_js("window.dispatchEvent(new CustomEvent('imagex:overlay-close'))")
                    except Exception:
                        pass
                    # Hide native Win32 HWND immediately (never leave a blank white window behind)
                    _force_hide_overlay_win32()
                    if was_visible and restore_focus and sys.platform == "win32" and prev_hwnd:
                        import ctypes
                        user32 = ctypes.windll.user32
                        _bind_overlay_win32(user32)
                        if user32.IsWindow(prev_hwnd):
                            _force_foreground_win32(prev_hwnd)
                    return True
                except Exception:
                    _force_hide_overlay_win32()
                    return False

            def _toggle_overlay() -> bool:
                with overlay_state["lock"]:
                    currently_visible = bool(overlay_state["visible"])
                return _hide_overlay(restore_focus=True) if currently_visible else _show_overlay()

            overlay_service.register_controller(
                toggle_overlay=_toggle_overlay,
                hide_overlay=_hide_overlay,
                is_overlay_visible=lambda: bool(overlay_state["visible"]),
            )

            def _stop_desktop_server():
                desktop_server.stop_accepting()
                bg_service.register_controller()
                overlay_service.stop_listener()
                overlay_service.register_controller()

            def _quit_desktop_app():
                force_quit["value"] = True
                _stop_desktop_server()
                tray_manager.stop()
                if overlay_win is not None:
                    try:
                        overlay_win.destroy()
                    except Exception:
                        pass
                try:
                    win.destroy()
                except Exception:
                    os._exit(0)

            bg_service.register_controller(
                show_window=_show_desktop_window,
                hide_to_tray=_hide_desktop_to_tray,
                quit_app=_quit_desktop_app,
                send_notification=lambda title, body: tray_manager.show_notification(title, body),
            )

            def _request_desktop_close_choice():
                try:
                    win.evaluate_js("window.dispatchEvent(new CustomEvent('imagex:desktop-close-requested'))")
                except Exception:
                    _quit_desktop_app()

            def _on_window_closing():
                if force_quit["value"] or sys.platform != "win32":
                    _stop_desktop_server()
                    tray_manager.stop()
                    return True
                behavior = bg_service.get_config().get("closeBehavior", "ask")
                if behavior == "quit":
                    _stop_desktop_server()
                    tray_manager.stop()
                    return True
                if behavior == "minimize_to_tray":
                    threading.Thread(target=_hide_desktop_to_tray, daemon=True).start()
                    return False
                # WebView2 completes JavaScript calls on the Windows UI thread.
                # Return from the native close event before waiting for that result.
                threading.Thread(target=_request_desktop_close_choice, daemon=True).start()
                return False

            win.events.closing += _on_window_closing

            try:
                try:
                    desktop_server.start()
                except RuntimeError as exc:
                    _report_startup_failure(exc)
                    return
                if sys.platform == "win32":
                    tray_manager.start()
                    overlay_service.start_listener()
                options = {"icon": icon_path} if icon_path else {}
                if sys.platform == "win32":
                    # Dedicated WebView2 profile for this installation and its loopback origin.
                    # pywebview defaults to InPrivate, which discards IndexedDB at shutdown.
                    profile = get_app_base_dir() / "data" / "desktop-webview2"
                    profile.mkdir(parents=True, exist_ok=True)
                    options.update(gui="edgechromium", private_mode=False, storage_path=str(profile))
                def _on_webview_started() -> None:
                    _mark_gui_ready()
                    _ensure_overlay_hidden_if_closed()

                webview.start(func=_on_webview_started, **options)
            except Exception as exc:
                _log_startup_error(
                    f"Desktop host error: {exc}\n{traceback.format_exc()}",
                    background=background,
                )
                raise
            finally:
                _stop_desktop_server()
                tray_manager.stop()
                desktop_server.close()
    else:
        asyncio.run(run_cli_investigation(
            url=args.url,
            headless=not args.headed,
            llm_base=args.llm_base,
            model_name=args.model,
        ))


if __name__ == "__main__":
    multiprocessing.freeze_support()
    try:
        main()
    except SystemExit:
        raise
    except Exception as exc:
        _log_startup_error(
            f"Unhandled startup exception: {exc}\n{traceback.format_exc()}",
            background="--background" in sys.argv,
        )
        raise
