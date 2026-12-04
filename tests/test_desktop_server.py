"""Desktop startup and port handoff regressions."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from threading import Event

import pytest
from fastapi import FastAPI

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
