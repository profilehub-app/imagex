"""Local HTTP server ownership for the desktop window."""

from __future__ import annotations

import errno
import json
import logging
import os
import socket
import threading
import time
from urllib.request import ProxyHandler, Request, build_opener

import uvicorn


_logger = logging.getLogger(__name__)


def _existing_desktop(port: int, background: bool) -> bool:
    opener = build_opener(ProxyHandler({}))
    base = f"http://127.0.0.1:{port}/api/desktop"
    request = (
        Request(f"{base}/background/config")
        if background
        else Request(f"{base}/show-window", data=b"{}", headers={"Content-Type": "application/json"})
    )
    try:
        with opener.open(request, timeout=0.8) as response:
            data = json.load(response)
    except (OSError, ValueError):
        return False
    key = "desktopHostActive" if background else "ok"
    return isinstance(data, dict) and data.get(key) is True


class DesktopServer:
    def __init__(self, app, listener: socket.socket) -> None:
        self._listener = listener
        self.port = listener.getsockname()[1]
        self._server = uvicorn.Server(
            uvicorn.Config(
                app, host=listener.getsockname()[0], port=self.port,
                loop="asyncio", workers=1, timeout_graceful_shutdown=5,
            )
        )
        self._thread = threading.Thread(target=self._run, name="imagex-desktop-http", daemon=True)

    @classmethod
    def reserve(
        cls, app, host: str, port: int, *, background: bool = False, timeout: float = 30.0
    ) -> DesktopServer | None:
        """Reserve our socket or let an active desktop instance handle this launch."""
        deadline = time.monotonic() + timeout
        family = socket.AF_INET6 if ":" in host else socket.AF_INET
        while True:
            listener = socket.socket(family, socket.SOCK_STREAM)
            try:
                if os.name != "nt":
                    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                listener.bind((host, port))
            except OSError as exc:
                listener.close()
                if exc.errno != errno.EADDRINUSE and getattr(exc, "winerror", None) not in (10013, 10048):
                    raise
                if _existing_desktop(port, background):
                    return None
                if time.monotonic() >= deadline:
                    raise TimeoutError(f"Desktop port {port} did not become available") from exc
                time.sleep(0.15)
            else:
                return cls(app, listener)

    def _run(self) -> None:
        try:
            self._server.run(sockets=[self._listener])
        except SystemExit as exc:
            _logger.error("Desktop server exited during startup: %s", exc.code)
        finally:
            self._listener.close()

    @property
    def accepting(self) -> bool:
        return self._server.started and self._thread.is_alive() and not self._server.should_exit

    def start(self, timeout: float = 30.0) -> None:
        deadline = time.monotonic() + timeout
        self._thread.start()
        while self._thread.is_alive() and not self.accepting and time.monotonic() < deadline:
            time.sleep(0.05)
        if not self.accepting:
            raise RuntimeError(f"Desktop server did not start on port {self.port}")

    def stop_accepting(self) -> None:
        self._server.should_exit = True

    def close(self) -> None:
        self.stop_accepting()
        if self._thread.ident is None:
            self._listener.close()
        else:
            self._thread.join(timeout=7.0)
