"""Local HTTP server ownership for the desktop window."""

from __future__ import annotations

import errno
import json
import logging
import os
import socket
import threading
import time
import traceback
from urllib.request import ProxyHandler, Request, build_opener

import uvicorn


_logger = logging.getLogger(__name__)


def _probe_existing_desktop(port: int, background: bool) -> tuple[bool, str]:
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
    except (OSError, ValueError) as exc:
        return False, f"no valid desktop response ({type(exc).__name__})"
    key = "desktopHostActive" if background else "ok"
    if isinstance(data, dict) and data.get(key) is True:
        return True, "ok"
    return False, f"port responded without {key}=true"


def _existing_desktop(port: int, background: bool) -> bool:
    ready, _reason = _probe_existing_desktop(port, background)
    return ready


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
        self._startup_error: BaseException | None = None
        self._startup_traceback: str | None = None
        self._startup_exit_code: object = None

    @property
    def startup_traceback(self) -> str | None:
        return self._startup_traceback

    @classmethod
    def reserve(
        cls, app, host: str, port: int, *, background: bool = False, timeout: float = 30.0
    ) -> DesktopServer | None:
        """Reserve our socket or let an active desktop instance handle this launch."""
        deadline = time.monotonic() + timeout
        last_reason = "port in use"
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
                ready, last_reason = _probe_existing_desktop(port, background)
                if ready:
                    return None
                if time.monotonic() >= deadline:
                    raise TimeoutError(f"Desktop port {port} did not become available ({last_reason})") from exc
                time.sleep(0.15)
            else:
                return cls(app, listener)

    def _run(self) -> None:
        try:
            self._server.run(sockets=[self._listener])
        except SystemExit as exc:
            self._startup_exit_code = exc.code
            _logger.error("Desktop server exited during startup: %s", exc.code)
        except Exception as exc:
            self._startup_error = exc
            self._startup_traceback = traceback.format_exc()
            _logger.error("Desktop server crashed during startup: %s", exc, exc_info=True)
        finally:
            self._listener.close()

    @property
    def accepting(self) -> bool:
        return self._server.started and self._thread.is_alive() and not self._server.should_exit

    def start(self, timeout: float = 30.0) -> None:
        started_at = time.monotonic()
        deadline = started_at + timeout
        self._thread.start()
        while (
            self._thread.is_alive()
            and not self.accepting
            and not self._server.should_exit
            and time.monotonic() < deadline
        ):
            time.sleep(0.05)
        if not self.accepting:
            elapsed = time.monotonic() - started_at
            if self._startup_error is not None:
                raise RuntimeError(
                    f"Desktop server did not start on port {self.port} after {elapsed:.1f}s "
                    f"({type(self._startup_error).__name__}: {self._startup_error})"
                ) from self._startup_error
            if not self._thread.is_alive():
                raise RuntimeError(
                    f"Desktop server did not start on port {self.port}: "
                    f"server thread exited after {elapsed:.1f}s (exit={self._startup_exit_code})"
                )
            if self._server.should_exit:
                raise RuntimeError(
                    f"Desktop server did not start on port {self.port}: "
                    f"shutdown requested after {elapsed:.1f}s"
                )
            raise RuntimeError(
                f"Desktop server did not start on port {self.port}: "
                f"timed out after {elapsed:.1f}s (limit={timeout:.1f}s)"
            )

    def stop_accepting(self) -> None:
        self._server.should_exit = True

    def close(self) -> None:
        self.stop_accepting()
        if self._thread.ident is None:
            self._listener.close()
        else:
            self._thread.join(timeout=7.0)
