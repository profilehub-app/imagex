"""
Main Entrypoint for IMAGEX Media Suite.
Supports launching the web server or running CLI investigation on target URLs.
"""

from datetime import datetime
import json
import multiprocessing
import os
from pathlib import Path
import threading
import time
import sys
import traceback
import argparse
import asyncio
import socket
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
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


if __name__ != "__mp_main__":
    try:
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
    except (SystemExit, KeyboardInterrupt):
        raise
    except BaseException:
        _log_startup_error(f"Fatal import error:\n{traceback.format_exc()}", background=True)
        raise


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
        if args.server or getattr(args, "no_window", False):
            try:
                from src.server.tailscale_remote_service import get_tailscale_remote_service
                ts_status = get_tailscale_remote_service(default_port=args.port).reconcile_on_startup(port=args.port, blocking=False)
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
            while True:
                try:
                    uvicorn.run(app, host=args.host, port=args.port, loop="asyncio")
                    break
                except KeyboardInterrupt:
                    print("\nA encerrar servidor...")
                    break
                except Exception as e:
                    print(f"\n[Server] Reiniciando uvicorn após erro: {e}", flush=True)
                    _log_startup_error(f"[Server] uvicorn error: {e}\n{traceback.format_exc()}", background=True)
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

            def _report_startup_failure(exc: Exception, *, detail: str | None = None) -> None:
                msg = f"ImageX desktop startup failed: {exc}"
                if detail:
                    msg = f"{msg}\n{detail}"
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

            def _resolve_desktop_os_key() -> str:
                if sys.platform == "win32":
                    return "windows"
                if sys.platform == "darwin":
                    return "macos"
                if sys.platform.startswith("linux"):
                    return "linux"
                return "windows"

            def _append_desktop_host_query(base_url: str, os_key: str, role: str) -> str:
                parts = urlsplit(base_url)
                query_pairs = [
                    (k, v)
                    for (k, v) in parse_qsl(parts.query, keep_blank_values=True)
                    if k not in ("imagex_desktop", "imagex_role")
                ]
                query_pairs.append(("imagex_desktop", os_key))
                query_pairs.append(("imagex_role", role))
                path = parts.path or "/"
                return urlunsplit((parts.scheme, parts.netloc, path, urlencode(query_pairs), parts.fragment))

            def _build_host_bootstrap_js(os_key: str, role: str, app_version: str = "") -> str:
                payload = json.dumps(
                    {
                        "platform": "desktop",
                        "os": os_key,
                        "windowRole": role,
                        "hostVersion": app_version,
                        "source": "pywebview_inject",
                    },
                    ensure_ascii=False,
                )
                return (
                    "(function(){try{"
                    f"var host={payload};"
                    "window.__IMAGEX_HOST__=host;"
                    "try{window.sessionStorage.setItem('imagex_desktop_host',JSON.stringify(host));}catch(_e){}"
                    "try{window.dispatchEvent(new CustomEvent('imagex:host-ready',{detail:host}));}catch(_e){}"
                    "}catch(_e){}})();"
                )

            desktop_os_key = _resolve_desktop_os_key()
            try:
                from src.server.server import APP_VERSION as _desktop_app_version
            except Exception:
                _desktop_app_version = ""

            win = webview.create_window(
                title="IMAGEX - Media Suite",
                url=_append_desktop_host_query(f"http://127.0.0.1:{desktop_server.port}/", desktop_os_key, "main"),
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
                    # Create on-screen (never at -32000/-32000, which triggers Chromium occlusion
                    # throttling) with hidden=True, on_top=False, transparent=False. After webview.start(),
                    # _warmup_overlay_once() performs a one-time Opacity=0 + WS_EX_TRANSPARENT + HWND_BOTTOM
                    # managed Form.Show() so WebView2 initializes Chrome_RenderWidgetHostHWND cleanly
                    # with zero visible ghost window on the Windows Desktop.
                    overlay_win = webview.create_window(
                        title="IMAGEX Overlay",
                        url=_append_desktop_host_query(
                            f"http://127.0.0.1:{desktop_server.port}/#/overlay-notifications",
                            desktop_os_key,
                            "overlay",
                        ),
                        width=404,
                        height=840,
                        x=0,
                        y=0,
                        resizable=False,
                        frameless=True,
                        easy_drag=False,
                        draggable=False,
                        on_top=False,
                        transparent=False,
                        background_color='#0b101d',
                        min_size=(1, 1),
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

            def _on_main_loaded(*_args, **_kwargs) -> None:
                gui_ready.set()
                try:
                    win.evaluate_js(_build_host_bootstrap_js(desktop_os_key, "main", str(_desktop_app_version or "")))
                except Exception:
                    pass

            if hasattr(win, "events"):
                if hasattr(win.events, "loaded"):
                    win.events.loaded += _on_main_loaded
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
                add_icon_retries=60 if background else 30,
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
            overlay_loaded = threading.Event()
            overlay_state = {
                "visible": False,
                "warmed_up": False,
                "warmup_thread_running": False,
                "opened_once": False,
                "prev_hwnd": None,
                "seq": 0,
                "lock": threading.Lock(),
                "warmup_lock": threading.Lock(),
            }
            _OVERLAY_DIAG_MAX_BYTES = 128 * 1024
            _overlay_diag_lock = threading.Lock()

            def _log_overlay_diag(event: str, detail: str = "") -> None:
                """Persist bounded diagnostic events for live Windows overlay troubleshooting."""
                try:
                    log_path = get_app_base_dir() / "data" / "overlay_diagnostics.log"
                    log_path.parent.mkdir(parents=True, exist_ok=True)
                    line = f"[{datetime.now().isoformat(timespec='milliseconds')}] {event}" + (f" | {detail}" if detail else "") + "\n"
                    with _overlay_diag_lock:
                        if log_path.exists() and log_path.stat().st_size > _OVERLAY_DIAG_MAX_BYTES:
                            try:
                                tail = log_path.read_text(encoding="utf-8", errors="replace")[- (_OVERLAY_DIAG_MAX_BYTES // 2):]
                                log_path.write_text(tail, encoding="utf-8")
                            except OSError:
                                pass
                        with log_path.open("a", encoding="utf-8", errors="replace") as fh:
                            fh.write(line)
                except Exception:
                    pass

            # Private isolated Win32 DLL handles (never mutate global ctypes.windll.user32/kernel32,
            # avoiding argtypes collisions with windows_tray.py and desktop_overlay_service.py).
            _overlay_win32: dict[str, object] = {}

            def _get_overlay_win32():
                if _overlay_win32:
                    return _overlay_win32
                import ctypes
                from ctypes import wintypes

                u32 = ctypes.WinDLL("user32", use_last_error=True)
                k32 = ctypes.WinDLL("kernel32", use_last_error=True)

                class MONITORINFO(ctypes.Structure):
                    _fields_ = [
                        ("cbSize", wintypes.DWORD),
                        ("rcMonitor", wintypes.RECT),
                        ("rcWork", wintypes.RECT),
                        ("dwFlags", wintypes.DWORD),
                    ]

                WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

                u32.GetForegroundWindow.argtypes = []
                u32.GetForegroundWindow.restype = wintypes.HWND
                u32.SetForegroundWindow.argtypes = [wintypes.HWND]
                u32.SetForegroundWindow.restype = wintypes.BOOL
                u32.BringWindowToTop.argtypes = [wintypes.HWND]
                u32.BringWindowToTop.restype = wintypes.BOOL
                u32.IsWindow.argtypes = [wintypes.HWND]
                u32.IsWindow.restype = wintypes.BOOL
                u32.IsWindowVisible.argtypes = [wintypes.HWND]
                u32.IsWindowVisible.restype = wintypes.BOOL
                u32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
                u32.ShowWindow.restype = wintypes.BOOL
                u32.GetAsyncKeyState.argtypes = [ctypes.c_int]
                u32.GetAsyncKeyState.restype = ctypes.c_short
                u32.GetCursorPos.argtypes = [ctypes.POINTER(wintypes.POINT)]
                u32.GetCursorPos.restype = wintypes.BOOL
                u32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
                u32.GetWindowRect.restype = wintypes.BOOL
                u32.MonitorFromWindow.argtypes = [wintypes.HWND, wintypes.DWORD]
                u32.MonitorFromWindow.restype = wintypes.HMONITOR
                u32.GetMonitorInfoW.argtypes = [wintypes.HMONITOR, ctypes.POINTER(MONITORINFO)]
                u32.GetMonitorInfoW.restype = wintypes.BOOL
                u32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
                u32.GetWindowThreadProcessId.restype = wintypes.DWORD
                u32.AttachThreadInput.argtypes = [wintypes.DWORD, wintypes.DWORD, wintypes.BOOL]
                u32.AttachThreadInput.restype = wintypes.BOOL
                u32.SetWindowPos.argtypes = [
                    wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int,
                    ctypes.c_int, ctypes.c_int, wintypes.UINT,
                ]
                u32.SetWindowPos.restype = wintypes.BOOL
                u32.MoveWindow.argtypes = [
                    wintypes.HWND, ctypes.c_int, ctypes.c_int,
                    ctypes.c_int, ctypes.c_int, wintypes.BOOL,
                ]
                u32.MoveWindow.restype = wintypes.BOOL
                u32.GetParent.argtypes = [wintypes.HWND]
                u32.GetParent.restype = wintypes.HWND
                u32.GetWindow.argtypes = [wintypes.HWND, wintypes.UINT]
                u32.GetWindow.restype = wintypes.HWND
                u32.SetLayeredWindowAttributes.argtypes = [
                    wintypes.HWND, wintypes.COLORREF, ctypes.c_ubyte, wintypes.DWORD,
                ]
                u32.SetLayeredWindowAttributes.restype = wintypes.BOOL
                u32.EnumChildWindows.argtypes = [wintypes.HWND, WNDENUMPROC, wintypes.LPARAM]
                u32.EnumChildWindows.restype = wintypes.BOOL
                u32.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
                u32.GetClassNameW.restype = ctypes.c_int

                if hasattr(u32, "GetWindowLongPtrW") and hasattr(u32, "SetWindowLongPtrW"):
                    u32.GetWindowLongPtrW.argtypes = [wintypes.HWND, ctypes.c_int]
                    u32.GetWindowLongPtrW.restype = ctypes.c_ssize_t
                    u32.SetWindowLongPtrW.argtypes = [wintypes.HWND, ctypes.c_int, ctypes.c_ssize_t]
                    u32.SetWindowLongPtrW.restype = ctypes.c_ssize_t
                    get_wl = u32.GetWindowLongPtrW
                    set_wl = u32.SetWindowLongPtrW
                else:
                    u32.GetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int]
                    u32.GetWindowLongW.restype = ctypes.c_long
                    u32.SetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int, ctypes.c_long]
                    u32.SetWindowLongW.restype = ctypes.c_long
                    get_wl = u32.GetWindowLongW
                    set_wl = u32.SetWindowLongW

                get_dpi = None
                if hasattr(u32, "GetDpiForWindow"):
                    u32.GetDpiForWindow.argtypes = [wintypes.HWND]
                    u32.GetDpiForWindow.restype = wintypes.UINT
                    get_dpi = u32.GetDpiForWindow

                k32.GetCurrentThreadId.argtypes = []
                k32.GetCurrentThreadId.restype = wintypes.DWORD

                _overlay_win32.update(
                    ctypes=ctypes,
                    wintypes=wintypes,
                    u32=u32,
                    k32=k32,
                    MONITORINFO=MONITORINFO,
                    WNDENUMPROC=WNDENUMPROC,
                    get_wl=get_wl,
                    set_wl=set_wl,
                    get_dpi=get_dpi,
                )
                return _overlay_win32

            def _compute_overlay_panel_width(monitor_width: int, dpi: int) -> int:
                safe_dpi = dpi if isinstance(dpi, int) and dpi >= 72 else 96
                scaled = int(round(404 * safe_dpi / 96.0))
                safe_mon_w = max(320, int(monitor_width))
                return min(max(320, scaled), safe_mon_w)

            def _get_overlay_hwnd():
                if sys.platform != "win32" or overlay_win is None:
                    return None
                try:
                    native_form = getattr(overlay_win, "native", None)
                    if native_form is not None:
                        h = getattr(native_form, "Handle", None)
                        if h is not None:
                            if hasattr(h, "ToInt64"):
                                return int(h.ToInt64())
                            if hasattr(h, "ToInt32"):
                                return int(h.ToInt32())
                            return int(h)
                    if hasattr(overlay_win, "handle") and overlay_win.handle:
                        return int(overlay_win.handle)
                except Exception as exc:
                    _log_overlay_diag("get_hwnd_error", repr(exc))
                return None

            def _run_on_overlay_ui_thread(fn, *, wait: bool = True) -> bool:
                if overlay_win is None or force_quit["value"]:
                    return False
                native_form = getattr(overlay_win, "native", None)
                if native_form is None:
                    return False
                try:
                    if getattr(native_form, "IsDisposed", False) or getattr(native_form, "Disposing", False):
                        return False
                    if getattr(native_form, "InvokeRequired", False):
                        from System import Action  # type: ignore
                        if wait:
                            native_form.Invoke(Action(fn))
                        else:
                            native_form.BeginInvoke(Action(fn))
                    else:
                        fn()
                    return True
                except Exception as exc:
                    if not force_quit["value"]:
                        _log_overlay_diag("ui_thread_invoke_error", f"{exc!r}\n{traceback.format_exc()}")
                    return False

            def _set_overlay_ex_style(ov_hwnd: int, *, visible_interactive: bool) -> int:
                w = _get_overlay_win32()
                ctypes_mod = w["ctypes"]
                GWL_EXSTYLE = -20
                WS_EX_TOPMOST = 0x00000008
                WS_EX_TRANSPARENT = 0x00000020
                WS_EX_TOOLWINDOW = 0x00000080
                WS_EX_APPWINDOW = 0x00040000
                WS_EX_LAYERED = 0x00080000
                WS_EX_NOACTIVATE = 0x08000000
                cur = int(w["get_wl"](ov_hwnd, GWL_EXSTYLE))
                if visible_interactive:
                    # Keep WS_EX_LAYERED permanently so we control alpha via SetLayeredWindowAttributes
                    # without ever toggling native_form.Opacity (which wipes GWL_EXSTYLE back to 0x10000).
                    # Never flip WS_EX_TOPMOST (0x8) via SetWindowLongPtrW; SetWindowPos(HWND_TOPMOST,
                    # SWP_NOOWNERZORDER) owns Z-order transitions cleanly without colliding with the
                    # thread's owned non-topmost Default IME window.
                    nxt = (
                        cur | WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE
                    ) & ~(WS_EX_APPWINDOW | WS_EX_TRANSPARENT)
                else:
                    # Invisible click-through parked state (LWA_ALPHA=0 + WS_EX_TRANSPARENT).
                    nxt = (
                        cur | WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT
                    ) & ~(WS_EX_APPWINDOW)
                ctypes_mod.set_last_error(0)
                w["set_wl"](ov_hwnd, GWL_EXSTYLE, nxt)
                return int(w["get_wl"](ov_hwnd, GWL_EXSTYLE))

            def _set_overlay_alpha(ov_hwnd: int, alpha: int) -> tuple[bool, int]:
                """Set overlay window alpha via Win32 SetLayeredWindowAttributes (never mutates Form.Opacity)."""
                w = _get_overlay_win32()
                u32 = w["u32"]
                ctypes_mod = w["ctypes"]
                LWA_ALPHA = 0x00000002
                clamped = max(0, min(255, int(alpha)))
                ctypes_mod.set_last_error(0)
                ok = bool(u32.SetLayeredWindowAttributes(ov_hwnd, 0, clamped, LWA_ALPHA))
                err = int(ctypes_mod.get_last_error()) if not ok else 0
                return ok, err

            def _detach_overlay_parking_owner(ov_hwnd: int) -> int:
                """Detach WinForms' hidden non-topmost ParkingWindow owner when present."""
                w = _get_overlay_win32()
                u32 = w["u32"]
                GW_OWNER = 4
                GWLP_HWNDPARENT = -8
                try:
                    owner = u32.GetWindow(ov_hwnd, GW_OWNER)
                    if owner:
                        w["set_wl"](ov_hwnd, GWLP_HWNDPARENT, 0)
                        return int(u32.GetWindow(ov_hwnd, GW_OWNER) or 0)
                except Exception as exc:
                    _log_overlay_diag("detach_owner_error", repr(exc))
                return 0

            def _describe_prev_z_window(ov_hwnd: int) -> str:
                w = _get_overlay_win32()
                u32 = w["u32"]
                ctypes_mod = w["ctypes"]
                GW_HWNDPREV = 3
                try:
                    prev = u32.GetWindow(ov_hwnd, GW_HWNDPREV)
                    if not prev:
                        return "TOP"
                    buf = ctypes_mod.create_unicode_buffer(64)
                    u32.GetClassNameW(prev, buf, 64)
                    vis = bool(u32.IsWindowVisible(prev))
                    tm = bool(int(w["get_wl"](prev, -20)) & 0x8)
                    return f"{int(prev)}:{buf.value}(vis={vis},tm={tm})"
                except Exception as exc:
                    return f"err={exc!r}"

            def _get_webview2_controller(ctrl):
                """Retrieve CoreWebView2Controller from WebView2 (private field `_coreWebView2Controller` in WinForms)."""
                controller = getattr(ctrl, "CoreWebView2Controller", None)
                if controller is not None:
                    return controller
                try:
                    from System.Reflection import BindingFlags  # type: ignore

                    flags = BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public
                    field = ctrl.GetType().GetField("_coreWebView2Controller", flags)
                    if field is not None:
                        return field.GetValue(ctrl)
                except Exception as exc:
                    _log_overlay_diag("controller_reflect_error", repr(exc))
                return None

            def _compute_monitor_park_pos(anchor_hwnd=None) -> tuple[int, int]:
                """Park at the right edge of the target monitor so WebView2 stays off the left edge."""
                w = _get_overlay_win32()
                u32 = w["u32"]
                ctypes_mod = w["ctypes"]
                ov_hwnd = _get_overlay_hwnd()
                ref_hwnd = anchor_hwnd if anchor_hwnd and u32.IsWindow(anchor_hwnd) else ov_hwnd
                if ref_hwnd:
                    mi = w["MONITORINFO"]()
                    mi.cbSize = ctypes_mod.sizeof(mi)
                    h_mon = u32.MonitorFromWindow(ref_hwnd, 2)
                    if h_mon and u32.GetMonitorInfoW(h_mon, ctypes_mod.byref(mi)):
                        return max(int(mi.rcMonitor.left), int(mi.rcMonitor.right) - 1), int(mi.rcMonitor.top)
                return 0, 0

            def _inspect_overlay_children(ov_hwnd: int) -> list[str]:
                w = _get_overlay_win32()
                u32 = w["u32"]
                ctypes_mod = w["ctypes"]
                WNDENUMPROC = w["WNDENUMPROC"]
                items: list[str] = []
                buf = ctypes_mod.create_unicode_buffer(128)

                def _cb(ch_hwnd, _lp):
                    u32.GetClassNameW(ch_hwnd, buf, 128)
                    vis = bool(u32.IsWindowVisible(ch_hwnd))
                    items.append(f"{buf.value}(vis={vis})")
                    return True

                try:
                    u32.EnumChildWindows(ov_hwnd, WNDENUMPROC(_cb), 0)
                except Exception as exc:
                    items.append(f"enum_err={exc!r}")
                return items[:12]

            def _iter_webview_controls(native_form) -> list:
                seen_ids = set()
                found = []
                controls = getattr(native_form, "Controls", None)
                if controls is not None:
                    for ctrl in controls:
                        cid = id(ctrl)
                        if cid not in seen_ids:
                            seen_ids.add(cid)
                            found.append(ctrl)
                web_view = getattr(native_form, "web_view", None)
                if web_view is not None and id(web_view) not in seen_ids:
                    found.append(web_view)
                return found

            def _attach_overlay_init_logger(native_form) -> None:
                """Attach CoreWebView2InitializationCompleted logging once per control."""
                if overlay_state.get("init_logger_attached"):
                    return
                attached_any = False
                for ctrl in _iter_webview_controls(native_form):
                    ev = getattr(ctrl, "CoreWebView2InitializationCompleted", None)
                    if ev is None:
                        continue
                    try:
                        def _on_init_completed(_sender, args) -> None:
                            is_ok = bool(getattr(args, "IsSuccess", False))
                            exc = getattr(args, "InitializationException", None)
                            _log_overlay_diag(
                                "webview2_init_completed",
                                f"ok={is_ok} exc={exc!r}" if not is_ok else "ok=True",
                            )
                            if not is_ok:
                                overlay_state["webview2_init_failed"] = True

                        ctrl.CoreWebView2InitializationCompleted += _on_init_completed
                        attached_any = True
                    except Exception as exc:
                        _log_overlay_diag("init_logger_attach_error", repr(exc))
                if attached_any:
                    overlay_state["init_logger_attached"] = True

            def _mask_overlay_early_ui() -> None:
                """Hide the overlay via pure Win32 extended styles + LWA_ALPHA=0 WITHOUT recreating handles.
                CRITICAL: Never assign Form.ShowInTaskbar or Form.Opacity — ShowInTaskbar calls WinForms
                RecreateHandle(), which destroys WebView2.Handle and aborts in-flight EnsureCoreWebView2Async
                with HRESULT 0x80004004 (E_ABORT), leaving a permanent blank #0b101d slab.
                """
                native_form = getattr(overlay_win, "native", None)
                if native_form is None:
                    return
                _attach_overlay_init_logger(native_form)
                w = _get_overlay_win32()
                u32 = w["u32"]
                ov_hwnd = _get_overlay_hwnd()
                if ov_hwnd and u32.IsWindow(ov_hwnd):
                    owner_after = _detach_overlay_parking_owner(ov_hwnd)
                    ex_after = _set_overlay_ex_style(ov_hwnd, visible_interactive=False)
                    alpha_ok, alpha_err = _set_overlay_alpha(ov_hwnd, 0)
                    _log_overlay_diag(
                        "mask_early_done",
                        f"hwnd={ov_hwnd} ex=0x{ex_after:x} owner_after={owner_after} "
                        f"alpha_ok={alpha_ok} alpha_err={alpha_err} loaded={overlay_loaded.is_set()}",
                    )

            def _demote_and_park_win32(ov_hwnd: int, park_x: int, park_y: int, park_w: int, park_h: int) -> tuple[bool, int, int]:
                """Clear WS_EX_TOPMOST via HWND_NOTOPMOST before sending to HWND_BOTTOM.
                In Win32, stripping WS_EX_TOPMOST via SetWindowLongPtrW alone does not leave the topmost band.
                """
                w = _get_overlay_win32()
                u32 = w["u32"]
                wintypes = w["wintypes"]
                ctypes_mod = w["ctypes"]
                HWND_NOTOPMOST = wintypes.HWND(-2)
                HWND_BOTTOM = wintypes.HWND(1)
                SWP_NOSIZE = 0x0001
                SWP_NOMOVE = 0x0002
                SWP_NOACTIVATE = 0x0010
                SWP_FRAMECHANGED = 0x0020
                SWP_NOOWNERZORDER = 0x0200
                u32.SetWindowPos(
                    ov_hwnd,
                    HWND_NOTOPMOST,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED | SWP_NOOWNERZORDER,
                )
                ctypes_mod.set_last_error(0)
                swp_ok = bool(
                    u32.SetWindowPos(
                        ov_hwnd,
                        HWND_BOTTOM,
                        int(park_x),
                        int(park_y),
                        int(park_w),
                        int(park_h),
                        SWP_NOACTIVATE | SWP_FRAMECHANGED | SWP_NOOWNERZORDER,
                    )
                )
                swp_err = int(ctypes_mod.get_last_error()) if not swp_ok else 0
                ex_after = int(w["get_wl"](ov_hwnd, -20))
                return swp_ok, swp_err, ex_after

            def _park_overlay_invisible_ui(anchor_hwnd=None, *, expected_seq=None) -> None:
                """Park the warmed-up WinForms overlay invisibly at 1x1 HWND_BOTTOM on the right monitor edge
                using Win32 LWA_ALPHA=0 + WS_EX_TRANSPARENT + HWND_NOTOPMOST.
                CRITICAL: Never calls Form.Hide() / SW_HIDE or mutates Form.Opacity / Form.ShowInTaskbar,
                preserving Form.Visible=True, CoreWebView2Controller.IsVisible=True, and window handles.
                """
                # Re-verify state on the UI thread to eliminate TOCTOU races with concurrent _show_overlay().
                with overlay_state["lock"]:
                    if overlay_state["visible"]:
                        return
                    if expected_seq is not None and overlay_state["seq"] != expected_seq:
                        return
                native_form = getattr(overlay_win, "native", None)
                if native_form is None:
                    return
                w = _get_overlay_win32()
                u32 = w["u32"]
                ov_hwnd = _get_overlay_hwnd()
                if not ov_hwnd or not u32.IsWindow(ov_hwnd):
                    return
                _detach_overlay_parking_owner(ov_hwnd)
                _set_overlay_ex_style(ov_hwnd, visible_interactive=False)
                alpha_ok, alpha_err = _set_overlay_alpha(ov_hwnd, 0)
                park_x, park_y = _compute_monitor_park_pos(anchor_hwnd)
                swp_ok, swp_err, ex_after = _demote_and_park_win32(ov_hwnd, park_x, park_y, 1, 1)
                for ctrl in _iter_webview_controls(native_form):
                    try:
                        controller = _get_webview2_controller(ctrl)
                        notify_fn = getattr(controller, "NotifyParentWindowPositionChanged", None) if controller is not None else None
                        if callable(notify_fn):
                            notify_fn()
                    except Exception:
                        pass
                _log_overlay_diag(
                    "park_done",
                    f"hwnd={ov_hwnd} ex=0x{ex_after:x} topmost={bool(ex_after & 0x8)} "
                    f"alpha_ok={alpha_ok} alpha_err={alpha_err} swp_ok={swp_ok} swp_err={swp_err} "
                    f"form_vis={getattr(native_form, 'Visible', None)} pos=({park_x},{park_y},1x1)",
                )

            def _warmup_overlay_once() -> bool:
                """Perform a one-time invisible managed Form.Show() so WinForms WebView2 initializes
                Chrome_RenderWidgetHostHWND and CoreWebView2Controller cleanly without any visible Desktop flash
                or handle recreation (never touches Form.ShowInTaskbar or Form.Opacity).
                """
                if sys.platform != "win32" or overlay_win is None:
                    return False
                with overlay_state["warmup_lock"]:
                    if overlay_state["warmed_up"]:
                        return True
                    native_form = getattr(overlay_win, "native", None)
                    if native_form is None:
                        _log_overlay_diag("warmup_skip", "native_form is None")
                        return False
                    _log_overlay_diag("warmup_start", f"overlay_loaded={overlay_loaded.is_set()}")

                    def _do_warmup_show_ui() -> None:
                        w = _get_overlay_win32()
                        u32 = w["u32"]
                        _attach_overlay_init_logger(native_form)
                        h_before = _get_overlay_hwnd()
                        if h_before and u32.IsWindow(h_before):
                            _detach_overlay_parking_owner(h_before)
                            _set_overlay_ex_style(h_before, visible_interactive=False)
                            _set_overlay_alpha(h_before, 0)
                        # Managed Form.Show() transitions Form.Visible -> True (required for WebView2
                        # to create Chrome_RenderWidgetHostHWND and set CoreWebView2Controller.IsVisible=True).
                        # Pure Win32 WS_EX_TOOLWINDOW | WS_EX_LAYERED | WS_EX_NOACTIVATE | WS_EX_TRANSPARENT
                        # + LWA_ALPHA=0 hides the form from Desktop, taskbar, and Alt+Tab without RecreateHandle().
                        if not getattr(native_form, "Visible", False):
                            native_form.Show()
                        ov_hwnd = _get_overlay_hwnd()
                        owner_after = 0
                        ex_after = 0
                        park_x, park_y = _compute_monitor_park_pos()
                        if ov_hwnd and u32.IsWindow(ov_hwnd):
                            owner_after = _detach_overlay_parking_owner(ov_hwnd)
                            _set_overlay_ex_style(ov_hwnd, visible_interactive=False)
                            _set_overlay_alpha(ov_hwnd, 0)
                            # Keep real size (404x840) at LWA_ALPHA=0 + WS_EX_TRANSPARENT + HWND_BOTTOM on the
                            # right edge so WebView2 commits an initial non-zero surface before shrinking to 1x1.
                            warmup_x = park_x + 1 - 404
                            _swp_ok, _swp_err, ex_after = _demote_and_park_win32(ov_hwnd, warmup_x, park_y, 404, 840)
                        rect_obj = getattr(native_form, "ClientRectangle", None)
                        ctrl_vis = None
                        for ctrl in _iter_webview_controls(native_form):
                            try:
                                ctrl.Visible = True
                                if rect_obj is not None:
                                    ctrl.Bounds = rect_obj
                                controller = _get_webview2_controller(ctrl)
                                if controller is not None:
                                    controller.IsVisible = True
                                    if rect_obj is not None:
                                        controller.Bounds = rect_obj
                                    notify_fn = getattr(controller, "NotifyParentWindowPositionChanged", None)
                                    if callable(notify_fn):
                                        notify_fn()
                                    ctrl_vis = getattr(controller, "IsVisible", None)
                            except Exception as exc:
                                _log_overlay_diag("warmup_ctrl_error", repr(exc))
                        ov_hwnd2 = _get_overlay_hwnd()
                        if ov_hwnd2 and u32.IsWindow(ov_hwnd2):
                            ex_after = int(w["get_wl"](ov_hwnd2, -20))
                        children = _inspect_overlay_children(ov_hwnd2) if ov_hwnd2 else []
                        _log_overlay_diag(
                            "warmup_shown",
                            f"hwnd={ov_hwnd2} handle_changed={ov_hwnd2 != h_before} ex=0x{ex_after:x} "
                            f"topmost={bool(ex_after & 0x8)} owner_after={owner_after} ctrl_vis={ctrl_vis} "
                            f"form_vis={getattr(native_form, 'Visible', None)} children={children}",
                        )

                    ok = _run_on_overlay_ui_thread(_do_warmup_show_ui, wait=True)
                    if ok:
                        overlay_state["warmed_up"] = True
                        with overlay_state["lock"]:
                            warmup_seq = overlay_state["seq"]

                        def _finish_warmup_park(park_seq: int) -> None:
                            # Allow WinForms message loop + Chromium to finish initial document load & first paint
                            # while 100% invisible (LWA_ALPHA=0 + WS_EX_TRANSPARENT + HWND_BOTTOM), then park to 1x1.
                            loaded_ok = overlay_loaded.wait(timeout=3.5)
                            if not loaded_ok:
                                _log_overlay_diag("warmup_park_timeout", "overlay_loaded did not fire within 3.5s")
                            time.sleep(0.25)
                            with overlay_state["lock"]:
                                if overlay_state["visible"] or overlay_state["seq"] != park_seq:
                                    return
                            _run_on_overlay_ui_thread(
                                lambda: _park_overlay_invisible_ui(expected_seq=park_seq),
                                wait=True,
                            )

                        threading.Thread(
                            target=_finish_warmup_park,
                            args=(warmup_seq,),
                            name="ImageXOverlayWarmupPark",
                            daemon=True,
                        ).start()
                    return ok

            def _force_hide_overlay_win32(*, expected_seq=None) -> None:
                """Hide overlay cleanly. After warm-up, parks invisibly with LWA_ALPHA=0 + WS_EX_TRANSPARENT
                + HWND_NOTOPMOST + HWND_BOTTOM (never calling Form.Hide()/SW_HIDE so WebView2 never reverts
                to a blank #0b101d slab).
                """
                if overlay_win is None:
                    return
                if sys.platform != "win32":
                    try:
                        overlay_win.hide()
                    except Exception:
                        pass
                    return
                if overlay_state["warmed_up"]:
                    _run_on_overlay_ui_thread(
                        lambda: _park_overlay_invisible_ui(expected_seq=expected_seq),
                        wait=True,
                    )
                    return
                # Pre-warmup safety: keep hidden via LWA_ALPHA=0 + HWND_NOTOPMOST + SW_HIDE without parking at -32000
                try:
                    w = _get_overlay_win32()
                    u32 = w["u32"]
                    wintypes = w["wintypes"]
                    ov_hwnd = _get_overlay_hwnd()
                    if ov_hwnd and u32.IsWindow(ov_hwnd):
                        _detach_overlay_parking_owner(ov_hwnd)
                        _set_overlay_ex_style(ov_hwnd, visible_interactive=False)
                        _set_overlay_alpha(ov_hwnd, 0)
                        u32.SetWindowPos(
                            ov_hwnd,
                            wintypes.HWND(-2),
                            0,
                            0,
                            0,
                            0,
                            0x0001 | 0x0002 | 0x0010 | 0x0020 | 0x0200,
                        )
                        u32.ShowWindow(ov_hwnd, 0)
                except Exception as exc:
                    _log_overlay_diag("pre_warmup_hide_error", repr(exc))

            def _present_overlay_window_win32(anchor_hwnd=None, *, first_open: bool = False, expected_seq=None):
                if sys.platform != "win32" or overlay_win is None:
                    return None
                w = _get_overlay_win32()
                u32 = w["u32"]
                wintypes = w["wintypes"]
                ctypes_mod = w["ctypes"]
                result: dict[str, object] = {"hwnd": None}

                def _do_present_ui() -> None:
                    # Re-verify state on the UI thread to prevent stale show callbacks from racing with _hide_overlay().
                    with overlay_state["lock"]:
                        if not overlay_state["visible"]:
                            return
                        if expected_seq is not None and overlay_state["seq"] != expected_seq:
                            return
                    native_form = getattr(overlay_win, "native", None)
                    if native_form is None:
                        return
                    _attach_overlay_init_logger(native_form)
                    ov_hwnd = _get_overlay_hwnd()
                    if not ov_hwnd or not u32.IsWindow(ov_hwnd):
                        if not getattr(native_form, "Visible", False):
                            native_form.Show()
                        ov_hwnd = _get_overlay_hwnd()
                    if not ov_hwnd or not u32.IsWindow(ov_hwnd):
                        _log_overlay_diag("present_no_hwnd", "unable to obtain valid overlay HWND")
                        return

                    # Guard against ever revealing a blank opaque #0b101d slab if CoreWebView2 failed or is unready.
                    has_core_wv2 = any(
                        getattr(ctrl, "CoreWebView2", None) is not None
                        for ctrl in _iter_webview_controls(native_form)
                    )
                    if not has_core_wv2:
                        _set_overlay_ex_style(ov_hwnd, visible_interactive=False)
                        _set_overlay_alpha(ov_hwnd, 0)
                        park_x, park_y = _compute_monitor_park_pos(anchor_hwnd)
                        _demote_and_park_win32(ov_hwnd, park_x, park_y, 1, 1)
                        _log_overlay_diag(
                            "present_abort_no_core_webview2",
                            f"hwnd={ov_hwnd} loaded={overlay_loaded.is_set()} "
                            f"init_failed={bool(overlay_state.get('webview2_init_failed'))} "
                            f"children={_inspect_overlay_children(ov_hwnd)}",
                        )
                        return

                    # Ensure managed WinForms Form.Visible is True before positioning (masked via Win32, zero handle recreation)
                    if not getattr(native_form, "Visible", False):
                        _detach_overlay_parking_owner(ov_hwnd)
                        _set_overlay_ex_style(ov_hwnd, visible_interactive=False)
                        _set_overlay_alpha(ov_hwnd, 0)
                        native_form.Show()
                        ov_hwnd = _get_overlay_hwnd()
                        if not ov_hwnd or not u32.IsWindow(ov_hwnd):
                            _log_overlay_diag("present_no_hwnd", "handle lost after Form.Show()")
                            return

                    fg_before = u32.GetForegroundWindow()
                    mi = w["MONITORINFO"]()
                    mi.cbSize = ctypes_mod.sizeof(mi)
                    ref_hwnd = anchor_hwnd if anchor_hwnd and u32.IsWindow(anchor_hwnd) else ov_hwnd
                    h_mon = u32.MonitorFromWindow(ref_hwnd, 2)
                    mon_left, mon_top, mon_right, mon_bottom = 0, 0, 1920, 1080
                    if h_mon and u32.GetMonitorInfoW(h_mon, ctypes_mod.byref(mi)):
                        mon_left = int(mi.rcMonitor.left)
                        mon_top = int(mi.rcMonitor.top)
                        mon_right = int(mi.rcMonitor.right)
                        mon_bottom = int(mi.rcMonitor.bottom)

                    dpi = 96
                    if w["get_dpi"] is not None:
                        try:
                            dpi_val = int(w["get_dpi"](ref_hwnd))
                            if dpi_val >= 72:
                                dpi = dpi_val
                        except Exception:
                            dpi = 96

                    mon_width = max(320, mon_right - mon_left)
                    mon_height = max(480, mon_bottom - mon_top)
                    panel_w = _compute_overlay_panel_width(mon_width, dpi)
                    x = mon_right - panel_w

                    # Detach hidden non-topmost WinForms ParkingWindow owner if still attached, then apply
                    # Win32 WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_NOACTIVATE directly.
                    # Never write Form.Opacity or Form.ShowInTaskbar here.
                    owner_after = _detach_overlay_parking_owner(ov_hwnd)
                    _set_overlay_ex_style(ov_hwnd, visible_interactive=True)
                    HWND_TOPMOST = wintypes.HWND(-1)
                    SWP_NOSIZE = 0x0001
                    SWP_NOMOVE = 0x0002
                    SWP_SHOWWINDOW = 0x0040
                    SWP_NOACTIVATE = 0x0010
                    SWP_FRAMECHANGED = 0x0020
                    SWP_NOOWNERZORDER = 0x0200
                    ctypes_mod.set_last_error(0)
                    swp_ok = bool(
                        u32.SetWindowPos(
                            ov_hwnd,
                            HWND_TOPMOST,
                            int(x),
                            int(mon_top),
                            int(panel_w),
                            int(mon_height),
                            SWP_SHOWWINDOW | SWP_NOACTIVATE | SWP_FRAMECHANGED | SWP_NOOWNERZORDER,
                        )
                    )
                    swp_err = int(ctypes_mod.get_last_error()) if not swp_ok else 0
                    u32.ShowWindow(ov_hwnd, 4)  # SW_SHOWNOACTIVATE

                    # Wake & resize WebView2 controls and private _coreWebView2Controller on the UI thread
                    rect_obj = getattr(native_form, "ClientRectangle", None)
                    ctrl_diag: list[str] = []
                    for ctrl in _iter_webview_controls(native_form):
                        try:
                            controller = _get_webview2_controller(ctrl)
                            ctrl_was_vis = getattr(controller, "IsVisible", None) if controller is not None else None
                            # WebView2Feedback #898/#1077: only bounce Visible if controller actually hid.
                            if ctrl_was_vis is False:
                                ctrl.Visible = False
                            ctrl.Visible = True
                            if rect_obj is not None:
                                ctrl.Bounds = rect_obj
                            controller = _get_webview2_controller(ctrl)
                            core_wv2 = getattr(ctrl, "CoreWebView2", None)
                            src_url = getattr(core_wv2, "Source", None) if core_wv2 is not None else None
                            notify_called = False
                            if controller is not None:
                                controller.IsVisible = True
                                if rect_obj is not None:
                                    controller.Bounds = rect_obj
                                notify_fn = getattr(controller, "NotifyParentWindowPositionChanged", None)
                                if callable(notify_fn):
                                    notify_fn()
                                    notify_called = True
                            upd_fn = getattr(ctrl, "UpdateWindowPos", None)
                            if callable(upd_fn):
                                upd_fn()
                            inv_fn = getattr(ctrl, "Invalidate", None)
                            if callable(inv_fn):
                                inv_fn(True)
                            ctrl_diag.append(
                                f"{type(ctrl).__name__}(vis={getattr(ctrl, 'Visible', None)},ctrl_vis={getattr(controller, 'IsVisible', None) if controller else None},notify_pos={notify_called},src={src_url})"
                            )
                        except Exception as exc:
                            ctrl_diag.append(f"ctrl_err={exc!r}")

                    # Also ensure direct Win32 child HWNDs are visible & fill client area
                    try:
                        WNDENUMPROC = w["WNDENUMPROC"]
                        direct_children: list[int] = []

                        def _collect_direct(ch_hwnd, _lp):
                            if u32.GetParent(ch_hwnd) == ov_hwnd:
                                direct_children.append(ch_hwnd)
                            return True

                        u32.EnumChildWindows(ov_hwnd, WNDENUMPROC(_collect_direct), 0)
                        for ch_hwnd in direct_children:
                            u32.ShowWindow(ch_hwnd, 4)
                            u32.MoveWindow(ch_hwnd, 0, 0, int(panel_w), int(mon_height), True)
                    except Exception as exc:
                        _log_overlay_diag("direct_child_resize_error", repr(exc))

                    try:
                        perform_layout = getattr(native_form, "PerformLayout", None)
                        if callable(perform_layout):
                            perform_layout()
                        invalidate = getattr(native_form, "Invalidate", None)
                        if callable(invalidate):
                            invalidate(True)
                        update_fn = getattr(native_form, "Update", None)
                        if callable(update_fn):
                            update_fn()
                    except Exception as exc:
                        _log_overlay_diag("form_layout_error", repr(exc))

                    # Reveal purely via Win32 LWA_ALPHA=255 + re-assert GWL_EXSTYLE & HWND_TOPMOST last.
                    live_ex = _set_overlay_ex_style(ov_hwnd, visible_interactive=True)
                    alpha_ok, alpha_err = _set_overlay_alpha(ov_hwnd, 255)
                    ctypes_mod.set_last_error(0)
                    swp2_ok = bool(
                        u32.SetWindowPos(
                            ov_hwnd,
                            HWND_TOPMOST,
                            0,
                            0,
                            0,
                            0,
                            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED | SWP_NOOWNERZORDER,
                        )
                    )
                    swp2_err = int(ctypes_mod.get_last_error()) if not swp2_ok else 0
                    live_ex = int(w["get_wl"](ov_hwnd, -20))
                    if not (live_ex & 0x00000008):
                        live_ex = _set_overlay_ex_style(ov_hwnd, visible_interactive=True)
                        u32.SetWindowPos(
                            ov_hwnd,
                            HWND_TOPMOST,
                            0,
                            0,
                            0,
                            0,
                            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED | SWP_NOOWNERZORDER,
                        )
                        live_ex = int(w["get_wl"](ov_hwnd, -20))
                    # Final position sync for WebView2 after all Win32 style/size changes settle.
                    for ctrl in _iter_webview_controls(native_form):
                        try:
                            controller = _get_webview2_controller(ctrl)
                            notify_fn = getattr(controller, "NotifyParentWindowPositionChanged", None) if controller is not None else None
                            if callable(notify_fn):
                                notify_fn()
                        except Exception:
                            pass
                    fg_after = u32.GetForegroundWindow()
                    prev_z = _describe_prev_z_window(ov_hwnd)
                    children = _inspect_overlay_children(ov_hwnd)
                    _log_overlay_diag(
                        "present_done",
                        f"hwnd={ov_hwnd} ex=0x{live_ex:x} topmost={bool(live_ex & 0x8)} noact={bool(live_ex & 0x08000000)} "
                        f"tool={bool(live_ex & 0x80)} owner={owner_after} prev_z={prev_z} "
                        f"alpha_ok={alpha_ok} alpha_err={alpha_err} swp_ok={swp_ok}/{swp2_ok} swp_err={swp_err}/{swp2_err} "
                        f"dpi={dpi} rect=({x},{mon_top},{panel_w}x{mon_height}) "
                        f"form_vis={getattr(native_form, 'Visible', None)} "
                        f"fg_before={fg_before} fg_after={fg_after} ctrls={ctrl_diag} children={children}",
                    )
                    result["hwnd"] = ov_hwnd

                _run_on_overlay_ui_thread(_do_present_ui, wait=True)
                return result["hwnd"]

            def _spawn_deferred_warmup(trigger: str) -> None:
                if sys.platform != "win32" or overlay_win is None or overlay_state["warmed_up"]:
                    return
                with overlay_state["lock"]:
                    if overlay_state.get("warmup_thread_running"):
                        return
                    overlay_state["warmup_thread_running"] = True

                def _deferred_warmup() -> None:
                    try:
                        deadline = time.monotonic() + 15.0
                        while not force_quit["value"] and time.monotonic() < deadline:
                            if getattr(overlay_win, "native", None) is not None:
                                break
                            time.sleep(0.15)
                        if force_quit["value"]:
                            return
                        if getattr(overlay_win, "native", None) is not None:
                            _log_overlay_diag("deferred_warmup_ready", f"trigger={trigger} loaded={overlay_loaded.is_set()}")
                            # Immediately apply pure Win32 mask & attach WebView2 init logger without recreating handles.
                            _run_on_overlay_ui_thread(_mask_overlay_early_ui, wait=True)
                            # Let EnsureCoreWebView2Async finish cleanly before warm-up Form.Show().
                            if not overlay_loaded.is_set():
                                loaded_ok = overlay_loaded.wait(timeout=12.0)
                                _log_overlay_diag("deferred_warmup_wait_loaded", f"ok={loaded_ok}")
                            if force_quit["value"]:
                                return
                            _warmup_overlay_once()
                        else:
                            _log_overlay_diag("warmup_wait_timeout", f"trigger={trigger} native_form remained None for 15s")
                    finally:
                        with overlay_state["lock"]:
                            overlay_state["warmup_thread_running"] = False

                threading.Thread(
                    target=_deferred_warmup,
                    name="ImageXOverlayWarmup",
                    daemon=True,
                ).start()

            def _on_overlay_loaded(*_args, **_kwargs) -> None:
                overlay_loaded.set()
                try:
                    if overlay_win is not None:
                        overlay_win.evaluate_js(
                            _build_host_bootstrap_js(desktop_os_key, "overlay", str(_desktop_app_version or ""))
                        )
                except Exception:
                    pass
                _log_overlay_diag("overlay_event_loaded", f"warmed_up={overlay_state['warmed_up']} visible={overlay_state['visible']}")
                _spawn_deferred_warmup("overlay_loaded")

            def _on_overlay_closing(*_args, **_kwargs):
                if force_quit["value"] or sys.platform != "win32":
                    return True
                _log_overlay_diag("overlay_closing_intercepted", "hiding instead of disposing")
                threading.Thread(target=lambda: _hide_overlay(restore_focus=False), daemon=True).start()
                return False

            if overlay_win is not None and hasattr(overlay_win, "events"):
                if hasattr(overlay_win.events, "loaded"):
                    overlay_win.events.loaded += _on_overlay_loaded
                if hasattr(overlay_win.events, "closing"):
                    overlay_win.events.closing += _on_overlay_closing

            def _show_overlay(*, require_game: bool = True) -> bool:
                if overlay_win is None or not gui_ready.is_set():
                    _log_overlay_diag("show_abort", f"overlay_win={overlay_win is not None} gui_ready={gui_ready.is_set()}")
                    return False
                # Strict defense-in-depth: never open overlay when disabled, and enforce active-game check
                # for all hotkey / toggle triggers (bypassed only by explicit Settings preview button).
                if not overlay_service.get_config().get("enabled"):
                    _log_overlay_diag("show_blocked", "disabled")
                    _force_hide_overlay_win32()
                    return False
                if require_game and not overlay_service.is_game_active():
                    _log_overlay_diag("show_blocked", "no_active_game")
                    _force_hide_overlay_win32()
                    return False
                # Wait briefly for WebView2 initial load on cold startup so we never show an empty slab
                if sys.platform == "win32" and not overlay_loaded.is_set():
                    loaded_ok = overlay_loaded.wait(timeout=4.0)
                    _log_overlay_diag("show_wait_loaded", f"ok={loaded_ok}")
                    if not loaded_ok:
                        _force_hide_overlay_win32()
                        return False
                # Guarantee one-time WinForms WebView2 warm-up has run before first presentation
                if sys.platform == "win32" and not overlay_state["warmed_up"]:
                    _warmup_overlay_once()
                with overlay_state["lock"]:
                    if overlay_state["visible"]:
                        return True
                    prev_hwnd = None
                    if sys.platform == "win32":
                        try:
                            w = _get_overlay_win32()
                            fg = w["u32"].GetForegroundWindow()
                            ov_h = _get_overlay_hwnd()
                            if fg and fg != ov_h:
                                prev_hwnd = fg
                        except Exception as exc:
                            _log_overlay_diag("capture_prev_hwnd_error", repr(exc))
                            prev_hwnd = None
                    overlay_state["seq"] += 1
                    my_seq = overlay_state["seq"]
                    first_open = not bool(overlay_state["opened_once"])
                    overlay_state["opened_once"] = True
                    overlay_state["prev_hwnd"] = prev_hwnd
                    overlay_state["visible"] = True
                try:
                    _log_overlay_diag("show_start", f"seq={my_seq} first_open={first_open} prev_hwnd={prev_hwnd}")
                    ov_hwnd = _present_overlay_window_win32(anchor_hwnd=prev_hwnd, first_open=first_open, expected_seq=my_seq)
                    if sys.platform == "win32" and ov_hwnd:
                        # Dispatch open event AFTER WebView2 is visible (plus a 150ms follow-up for cold wake)
                        def _notify_overlay_open(open_seq: int) -> None:
                            if not overlay_loaded.is_set():
                                _log_overlay_diag("notify_open_skipped", "overlay_loaded is False")
                                return
                            for delay_s in (0.0, 0.15):
                                if delay_s > 0:
                                    time.sleep(delay_s)
                                with overlay_state["lock"]:
                                    if not overlay_state["visible"] or overlay_state["seq"] != open_seq:
                                        return
                                if not overlay_loaded.is_set():
                                    return
                                try:
                                    mounted = overlay_win.evaluate_js(
                                        "(() => { window.dispatchEvent(new CustomEvent('imagex:overlay-open')); "
                                        "return { mounted: Boolean(window.__IMAGEX_OVERLAY_MOUNTED__), hash: window.location.hash, "
                                        "rootChildCount: document.getElementById('root')?.childElementCount ?? -1 }; })()"
                                    )
                                    if delay_s == 0.0:
                                        _log_overlay_diag("dom_probe", repr(mounted))
                                except Exception as exc:
                                    _log_overlay_diag("notify_open_js_error", repr(exc))

                        threading.Thread(
                            target=_notify_overlay_open,
                            args=(my_seq,),
                            name="ImageXOverlayNotifyOpen",
                            daemon=True,
                        ).start()

                        # Auto-hide watcher: dismiss on Esc, click outside overlay (back in game), game exit, or Alt+Tab
                        def _watch_active_game(watch_seq: int, game_hwnd, overlay_hwnd, *, preview_mode: bool = False) -> None:
                            started_at = time.monotonic()
                            last_reassert_ts = 0.0
                            exit_reason = "loop_exit"
                            w = _get_overlay_win32()
                            u32 = w["u32"]
                            wintypes = w["wintypes"]
                            ctypes_mod = w["ctypes"]
                            # Seed mouse state so a button held down while clicking "Test overlay" doesn't dismiss immediately.
                            prev_mouse_down = bool((u32.GetAsyncKeyState(0x01) & 0x8000) or (u32.GetAsyncKeyState(0x02) & 0x8000))
                            _log_overlay_diag(
                                "watcher_start",
                                f"seq={watch_seq} game_hwnd={game_hwnd} overlay_hwnd={overlay_hwnd} preview={preview_mode}",
                            )
                            try:
                                while True:
                                    with overlay_state["lock"]:
                                        if not overlay_state["visible"] or overlay_state["seq"] != watch_seq:
                                            exit_reason = "seq_changed_or_hidden"
                                            return
                                    try:
                                        if game_hwnd and not u32.IsWindow(game_hwnd):
                                            exit_reason = "game_window_closed"
                                            _log_overlay_diag("watcher_hide", exit_reason)
                                            _hide_overlay(restore_focus=False)
                                            return
                                        if not preview_mode:
                                            fg_now = u32.GetForegroundWindow()
                                            if fg_now and fg_now != overlay_hwnd and fg_now != game_hwnd:
                                                if not overlay_service.is_game_active():
                                                    exit_reason = f"alt_tab_non_game fg={fg_now}"
                                                    _log_overlay_diag("watcher_hide", exit_reason)
                                                    _hide_overlay(restore_focus=False)
                                                    return
                                        # Close on Escape even while game retains keyboard focus
                                        if time.monotonic() - started_at >= 0.25 and bool(u32.GetAsyncKeyState(0x1B) & 0x8000):
                                            exit_reason = "escape_key"
                                            _log_overlay_diag("watcher_hide", exit_reason)
                                            _hide_overlay(restore_focus=False)
                                            return
                                        # Close on fresh left/right click outside overlay rect (clicking back into game)
                                        mouse_down = bool((u32.GetAsyncKeyState(0x01) & 0x8000) or (u32.GetAsyncKeyState(0x02) & 0x8000))
                                        if mouse_down and not prev_mouse_down and (time.monotonic() - started_at >= 0.30):
                                            pt = wintypes.POINT()
                                            rect = wintypes.RECT()
                                            if u32.GetCursorPos(ctypes_mod.byref(pt)) and u32.GetWindowRect(overlay_hwnd, ctypes_mod.byref(rect)):
                                                inside = (rect.left <= pt.x <= rect.right) and (rect.top <= pt.y <= rect.bottom)
                                                if not inside:
                                                    exit_reason = f"outside_click pt=({pt.x},{pt.y})"
                                                    _log_overlay_diag("watcher_hide", exit_reason)
                                                    _hide_overlay(restore_focus=False)
                                                    return
                                        # Re-assert WS_EX_TOPMOST asynchronously on the UI thread (throttled) if stripped
                                        now_m = time.monotonic()
                                        if overlay_hwnd and (now_m - last_reassert_ts >= 0.5):
                                            cur_ex = int(w["get_wl"](overlay_hwnd, -20))
                                            if not (cur_ex & 0x00000008):
                                                last_reassert_ts = now_m

                                                def _reassert_topmost_ui(expected=watch_seq, target_hwnd=overlay_hwnd, prev_ex=cur_ex) -> None:
                                                    with overlay_state["lock"]:
                                                        if not overlay_state["visible"] or overlay_state["seq"] != expected:
                                                            return
                                                    _detach_overlay_parking_owner(target_hwnd)
                                                    _set_overlay_ex_style(target_hwnd, visible_interactive=True)
                                                    _set_overlay_alpha(target_hwnd, 255)
                                                    HWND_TOPMOST = wintypes.HWND(-1)
                                                    SWP_NOOWNERZORDER = 0x0200
                                                    SWP_ASYNCWINDOWPOS = 0x4000
                                                    u32.SetWindowPos(
                                                        target_hwnd,
                                                        HWND_TOPMOST,
                                                        0,
                                                        0,
                                                        0,
                                                        0,
                                                        0x0002 | 0x0001 | 0x0010 | 0x0020 | SWP_NOOWNERZORDER | SWP_ASYNCWINDOWPOS,
                                                    )
                                                    new_ex = int(w["get_wl"](target_hwnd, -20))
                                                    _log_overlay_diag(
                                                        "watcher_reassert_topmost",
                                                        f"hwnd={target_hwnd} prev_ex=0x{prev_ex:x} new_ex=0x{new_ex:x}",
                                                    )

                                                _run_on_overlay_ui_thread(_reassert_topmost_ui, wait=False)
                                        prev_mouse_down = mouse_down
                                    except Exception as exc:
                                        _log_overlay_diag("watcher_error", f"{exc!r}\n{traceback.format_exc()}")
                                    time.sleep(0.06)
                            finally:
                                _log_overlay_diag("watcher_exit", f"seq={watch_seq} reason={exit_reason}")

                        threading.Thread(
                            target=_watch_active_game,
                            args=(my_seq, prev_hwnd, ov_hwnd),
                            kwargs={"preview_mode": not require_game},
                            name="ImageXOverlayGameWatch",
                            daemon=True,
                        ).start()
                    elif sys.platform == "win32":
                        # Never fall back to focus-stealing overlay_win.show() on Win32
                        _log_overlay_diag("show_abort", "present_returned_no_hwnd")
                        with overlay_state["lock"]:
                            if overlay_state["seq"] == my_seq:
                                overlay_state["visible"] = False
                                overlay_state["prev_hwnd"] = None
                        _force_hide_overlay_win32(expected_seq=my_seq)
                        return False
                    else:
                        overlay_win.show()
                    return True
                except Exception as exc:
                    _log_overlay_diag("show_exception", f"{exc!r}\n{traceback.format_exc()}")
                    with overlay_state["lock"]:
                        overlay_state["visible"] = False
                    _force_hide_overlay_win32()
                    return False

            def _hide_overlay(restore_focus: bool = False) -> bool:
                if overlay_win is None:
                    return False
                with overlay_state["lock"]:
                    was_visible = bool(overlay_state["visible"])
                    overlay_state["seq"] += 1
                    hide_seq = overlay_state["seq"]
                    overlay_state["visible"] = False
                    overlay_state["prev_hwnd"] = None
                try:
                    _log_overlay_diag("hide_start", f"seq={hide_seq} was_visible={was_visible} restore_focus={restore_focus}")
                    # Park invisibly via Win32 FIRST so hiding is always instant (<5ms) and never blocked by JS.
                    _force_hide_overlay_win32(expected_seq=hide_seq)
                    if overlay_loaded.is_set():
                        def _notify_overlay_close() -> None:
                            try:
                                overlay_win.evaluate_js("window.dispatchEvent(new CustomEvent('imagex:overlay-close'))")
                            except Exception as exc:
                                _log_overlay_diag("hide_js_error", repr(exc))

                        threading.Thread(
                            target=_notify_overlay_close,
                            name="ImageXOverlayNotifyClose",
                            daemon=True,
                        ).start()
                    return True
                except Exception as exc:
                    _log_overlay_diag("hide_exception", f"{exc!r}\n{traceback.format_exc()}")
                    _force_hide_overlay_win32(expected_seq=hide_seq)
                    return False

            def _is_overlay_actually_visible() -> bool:
                with overlay_state["lock"]:
                    logical_vis = bool(overlay_state["visible"])
                if not logical_vis:
                    return False
                if sys.platform != "win32" or overlay_win is None:
                    return True
                try:
                    w = _get_overlay_win32()
                    u32 = w["u32"]
                    wintypes = w["wintypes"]
                    ctypes_mod = w["ctypes"]
                    ov_hwnd = _get_overlay_hwnd()
                    if not ov_hwnd or not u32.IsWindow(ov_hwnd) or not u32.IsWindowVisible(ov_hwnd):
                        return False
                    rect = wintypes.RECT()
                    if u32.GetWindowRect(ov_hwnd, ctypes_mod.byref(rect)):
                        if (rect.right - rect.left) <= 4 or (rect.bottom - rect.top) <= 4:
                            return False
                except Exception:
                    return logical_vis
                return True

            def _toggle_overlay(*, require_game: bool = True) -> bool:
                with overlay_state["lock"]:
                    logical_vis = bool(overlay_state["visible"])
                actually_vis = _is_overlay_actually_visible()
                if logical_vis and not actually_vis:
                    _log_overlay_diag("toggle_resync_stale_visible", "logical=True actual=False; forcing show")
                    with overlay_state["lock"]:
                        overlay_state["visible"] = False
                        overlay_state["prev_hwnd"] = None
                    return _show_overlay(require_game=require_game)
                return _hide_overlay(restore_focus=False) if actually_vis else _show_overlay(require_game=require_game)

            overlay_service.register_controller(
                toggle_overlay=_toggle_overlay,
                preview_overlay=lambda: _toggle_overlay(require_game=False),
                hide_overlay=_hide_overlay,
                is_overlay_visible=_is_overlay_actually_visible,
                diag_logger=_log_overlay_diag,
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
                if sys.platform == "win32":
                    tray_manager.start()
                server_start_t = time.monotonic()
                try:
                    desktop_server.start(timeout=(90.0 if background else 30.0))
                except RuntimeError as exc:
                    if force_quit["value"]:
                        return
                    _report_startup_failure(exc, detail=desktop_server.startup_traceback)
                    return
                if force_quit["value"]:
                    return
                if background:
                    _log_startup_error(
                        f"ImageX background startup ready on port {desktop_server.port} "
                        f"in {time.monotonic() - server_start_t:.1f}s",
                        background=True,
                    )
                try:
                    from src.server.tailscale_remote_service import get_tailscale_remote_service
                    get_tailscale_remote_service(default_port=desktop_server.port).reconcile_on_startup(
                        port=desktop_server.port,
                        blocking=False,
                    )
                except Exception:
                    pass
                if sys.platform == "win32":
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
                    _log_overlay_diag("webview_started", f"overlay_win={overlay_win is not None}")
                    _spawn_deferred_warmup("webview_started")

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
    except Exception:
        _log_startup_error(
            f"Fatal main error:\n{traceback.format_exc()}",
            background=True,
        )
        raise SystemExit(1)
