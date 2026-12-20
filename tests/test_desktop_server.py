"""Desktop startup and port handoff regressions."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
import os
from pathlib import Path
import subprocess
import sys
from threading import Event
from types import SimpleNamespace

import pytest
from fastapi import FastAPI

from src import main as main_mod
from src.core.desktop_server import DesktopServer
from src.server.desktop_background_router import create_desktop_background_router
from src.server.desktop_background_service import DesktopBackgroundService


def test_relaunch_waits_for_port_if_old_window_cannot_be_shown(tmp_path):
    old_app = FastAPI()
    old_app.get("/api/health")(lambda: {"status": "ok"})
    controller = DesktopBackgroundService(tmp_path)
    old_app.include_router(create_desktop_background_router(controller))
    old_server = DesktopServer.reserve(old_app, "127.0.0.1", 0)
    old_server.start()
    newer = None
    try:
        shown = Event()
        controller.register_controller(show_window=shown.set)
        assert DesktopServer.reserve(FastAPI(), "127.0.0.1", old_server.port) is None
        assert shown.is_set()

        attempted_wake = Event()

        def closing_window():
            attempted_wake.set()
            return False

        controller.register_controller(show_window=closing_window)
        with ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(DesktopServer.reserve, FastAPI(), "127.0.0.1", old_server.port)
            assert attempted_wake.wait(timeout=3)
            assert not pending.done()
            old_server.close()
            newer = pending.result(timeout=4)
            assert newer is not None
            newer.start()
            assert newer.accepting
    finally:
        if newer is not None:
            newer.close()
        old_server.close()


def test_startup_failure_never_reports_ready_and_releases_port():
    @asynccontextmanager
    async def broken_lifespan(_app):
        raise RuntimeError("Failed during application startup")
        yield

    server = DesktopServer.reserve(FastAPI(lifespan=broken_lifespan), "127.0.0.1", 0)
    try:
        with pytest.raises(RuntimeError, match="Desktop server did not start"):
            server.start(timeout=3)
        assert not server.accepting
    finally:
        server.close()

    replacement = DesktopServer.reserve(FastAPI(), "127.0.0.1", server.port, timeout=2)
    replacement.close()


def test_main_script_launches_from_outside_repo_cwd_without_module_not_found(tmp_path: Path):
    repo_root = Path(__file__).resolve().parents[1]
    main_script = repo_root / "src" / "main.py"
    env = os.environ.copy()
    env.pop("PYTHONPATH", None)

    proc = subprocess.run(
        [sys.executable, str(main_script), "--help"],
        cwd=str(tmp_path),
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert proc.returncode == 0, f"stderr={proc.stderr}\nstdout={proc.stdout}"
    assert "ModuleNotFoundError" not in proc.stderr
    assert "--background" in proc.stdout


def test_show_desktop_window_succeeds_in_background_mode_when_gui_ready_without_shown_event():
    calls: list[str] = []
    shown_event = Event()  # Remains unset in --background (hidden=True) mode.
    gui_ready = Event()
    fake_server = SimpleNamespace(accepting=True)
    fake_win = SimpleNamespace(
        events=SimpleNamespace(shown=shown_event),
        show=lambda: calls.append("show"),
        restore=lambda: calls.append("restore"),
    )

    # Not ready yet before webview.start(func=...) runs.
    assert main_mod._show_desktop_window_impl(
        desktop_server=fake_server,
        win=fake_win,
        gui_ready=gui_ready,
    ) is False
    assert calls == []

    # Once gui_ready is set by webview.start(func=...), wake works even though shown_event is still unset.
    gui_ready.set()
    assert not shown_event.is_set()
    assert main_mod._show_desktop_window_impl(
        desktop_server=fake_server,
        win=fake_win,
        gui_ready=gui_ready,
    ) is True
    assert calls == ["show", "restore"]

    # If server stops accepting, wake returns False.
    fake_server.accepting = False
    assert main_mod._show_desktop_window_impl(
        desktop_server=fake_server,
        win=fake_win,
        gui_ready=gui_ready,
    ) is False


def test_log_startup_error_writes_and_caps_desktop_startup_log(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(main_mod, "get_app_base_dir", lambda: tmp_path)
    monkeypatch.setattr(main_mod, "_STDERR_WAS_NONE", False)

    # Normal foreground launch with stderr present does not create log.
    main_mod._log_startup_error("ignored foreground message", background=False)
    log_path = tmp_path / "data" / "desktop_startup.log"
    assert not log_path.exists()

    # Background launch persists startup error.
    main_mod._log_startup_error("background boot failure", background=True)
    assert log_path.exists()
    assert "background boot failure" in log_path.read_text(encoding="utf-8")

    # Oversized log is safely truncated before appending.
    log_path.write_bytes(b"x" * (main_mod._STARTUP_LOG_MAX_BYTES + 1024))
    main_mod._log_startup_error("after truncation", background=True)
    content = log_path.read_text(encoding="utf-8")
    assert "after truncation" in content
    assert log_path.stat().st_size < main_mod._STARTUP_LOG_MAX_BYTES


def test_desktop_server_start_distinguishes_timeout_and_exception():
    # 1. Timeout while lifespan is still running.
    unblock = Event()

    @asynccontextmanager
    async def slow_lifespan(_app):
        unblock.wait(timeout=5)
        yield

    slow_server = DesktopServer.reserve(FastAPI(lifespan=slow_lifespan), "127.0.0.1", 0)
    try:
        with pytest.raises(RuntimeError, match="Desktop server did not start on port .*timed out"):
            slow_server.start(timeout=0.2)
        assert slow_server.startup_traceback is None
    finally:
        unblock.set()
        slow_server.close()

    # 2. Exception raised directly inside _server.run() is captured with traceback.
    exc_server = DesktopServer.reserve(FastAPI(), "127.0.0.1", 0)

    def _boom(**_kwargs):
        raise ValueError("uvicorn boom")

    exc_server._server.run = _boom
    try:
        with pytest.raises(RuntimeError, match=r"Desktop server did not start on port .*ValueError: uvicorn boom") as exc_info:
            exc_server.start(timeout=2)
        assert isinstance(exc_info.value.__cause__, ValueError)
        assert exc_server.startup_traceback is not None
        assert "uvicorn boom" in exc_server.startup_traceback
    finally:
        exc_server.close()


def test_reserve_reports_non_desktop_http_holder(tmp_path):
    server_app = FastAPI()
    controller = DesktopBackgroundService(tmp_path)
    server_app.include_router(create_desktop_background_router(controller))
    holder = DesktopServer.reserve(server_app, "127.0.0.1", 0)
    holder.start()
    try:
        with pytest.raises(TimeoutError, match="without desktopHostActive=true"):
            DesktopServer.reserve(FastAPI(), "127.0.0.1", holder.port, background=True, timeout=0.3)
    finally:
        holder.close()


async def test_on_app_startup_runs_os_reconcile_in_background_with_snapshot(monkeypatch):
    from src.server import server as server_mod

    started = Event()
    release = Event()
    captured: dict[str, object] = {}
    sample_albums = [{"session_id": "alb-1"}]
    sample_videos = [{"id": "vid-1"}]

    monkeypatch.setattr(server_mod, "_install_windows_proactor_disconnect_guard", lambda _loop=None: None)
    monkeypatch.setattr(server_mod.browser_runtime, "prepare", lambda: {"phase": "unmanaged"})
    monkeypatch.setattr(server_mod, "_load_albums_from_disk", lambda: None)
    monkeypatch.setattr(server_mod, "_load_jobs_from_disk", lambda clear_zombies=False: None)
    monkeypatch.setattr(server_mod, "_ensure_content_safety_hooks_registered", lambda: None)
    monkeypatch.setattr(server_mod, "_rebuild_safe_asset_allowlist", lambda: (sample_albums, sample_videos))
    monkeypatch.setattr(server_mod.video_service, "auto_heal_all_thumbnails", lambda background=True: None)

    async def _noop_palettes():
        return None

    monkeypatch.setattr(server_mod, "auto_migrate_palettes_in_background", _noop_palettes)
    monkeypatch.setattr(server_mod, "_notifications_scheduler", None)
    monkeypatch.setenv("IMAGEX_SKIP_STARTUP_MAINTENANCE", "0")

    def _blocking_reconcile(*, albums=None, videos=None):
        captured["albums"] = albums
        captured["videos"] = videos
        started.set()
        release.wait(timeout=5)

    monkeypatch.setattr(server_mod, "_reconcile_safety_os_files", _blocking_reconcile)

    try:
        # Must return even while _reconcile_safety_os_files is blocked.
        await server_mod.on_app_startup()
        assert started.wait(timeout=2)
        assert captured["albums"] is sample_albums
        assert captured["videos"] is sample_videos
    finally:
        release.set()


def test_main_has_no_local_import_shadowing_module_time():
    import ast
    from pathlib import Path

    source = Path(main_mod.__file__).read_text(encoding="utf-8")
    tree = ast.parse(source)
    main_fn = next(
        node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == "main"
    )
    local_imports = []
    for node in ast.walk(main_fn):
        if isinstance(node, ast.Import):
            for alias in node.names:
                name = alias.asname or alias.name.split(".")[0]
                if name == "time":
                    local_imports.append((node.lineno, name))
        elif isinstance(node, ast.ImportFrom) and node.module == "time":
            local_imports.append((node.lineno, node.module))
    assert local_imports == []

