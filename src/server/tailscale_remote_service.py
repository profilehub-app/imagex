"""
Private HTTPS Remote Access via Tailscale Serve (`tailscale serve --bg <port>`).

- Strictly private to the user's own Tailscale account/devices (never uses `tailscale funnel`).
- Persists user preference in `data/tailscale_remote.json` so startup reconciliation can
  automatically restore `tailscale serve --bg <port>` when IMAGEX starts with Windows.
- Mutating toggle endpoint is restricted to localhost/loopback requests.
"""
from __future__ import annotations

import json
import logging
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from src.core.runtime_paths import get_app_base_dir

logger = logging.getLogger("imagex.tailscale_remote")

TAILSCALE_DOWNLOAD_URL = "https://tailscale.com/download"
DEFAULT_RECONCILE_RETRY_DELAYS: tuple[float, ...] = (
    5.0, 10.0, 15.0, 20.0, 30.0, 30.0, 30.0, 60.0, 60.0, 60.0,
)
_LOCAL_HOSTS = frozenset({"127.0.0.1", "::1", "localhost"})
_SERVE_SETUP_URL_RE = re.compile(
    r"""(?:^|\s)(https://login\.tailscale\.com/f/serve\?node=[A-Za-z0-9_-]{1,128})(?=$|[\s"'<>])"""
)


def _serve_setup_url(*streams: str | bytes | None) -> str | None:
    """Extract only the official Serve authorization URL, including on timeout."""
    for stream in streams:
        output = stream.decode("utf-8", errors="replace") if isinstance(stream, bytes) else stream
        if output:
            match = _SERVE_SETUP_URL_RE.search(output)
            if match:
                return match.group(1)
    return None


def _default_config_path() -> Path:
    return get_app_base_dir() / "data" / "tailscale_remote.json"


def _subprocess_kwargs() -> dict[str, Any]:
    kwargs: dict[str, Any] = {
        "capture_output": True,
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
    }
    if sys.platform == "win32":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
    return kwargs


def find_tailscale_cli() -> str | None:
    """Locate the `tailscale` executable across PATH and standard Windows install paths."""
    found = shutil.which("tailscale")
    if found:
        return found
    if sys.platform == "win32":
        candidates = [
            Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "Tailscale" / "tailscale.exe",
            Path(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)")) / "Tailscale" / "tailscale.exe",
            Path(os.environ.get("LOCALAPPDATA", "")) / "Tailscale" / "tailscale.exe",
        ]
        for cand in candidates:
            if cand.is_file():
                return str(cand)
    return None


def _serve_json_targets_port(serve_data: Any, port: int) -> bool:
    """Inspect `tailscale serve status --json` output to check if HTTPS proxy targets `port`."""
    if not isinstance(serve_data, dict) or not serve_data:
        return False
    port_re = re.compile(rf"(?::|localhost:|127\.0\.0\.1:){int(port)}(?:$|[/\s])", re.I)

    def _walk(node: Any) -> bool:
        if isinstance(node, str):
            return bool(port_re.search(node.strip()))
        if isinstance(node, dict):
            proxy = node.get("Proxy")
            if isinstance(proxy, str) and port_re.search(proxy.strip()):
                return True
            return any(_walk(v) for v in node.values())
        if isinstance(node, list):
            return any(_walk(item) for item in node)
        return False

    web = serve_data.get("Web")
    if isinstance(web, dict) and web:
        return _walk(web)
    return _walk(serve_data)


class TailscaleRemoteService:
    def __init__(
        self,
        config_path: Path | None = None,
        default_port: int = 8100,
        retry_delays: tuple[float, ...] = DEFAULT_RECONCILE_RETRY_DELAYS,
    ):
        self.config_path = Path(config_path) if config_path is not None else _default_config_path()
        self.default_port = int(default_port)
        self._retry_delays = tuple(max(0.0, float(d)) for d in retry_delays)
        self._lock = threading.RLock()
        self._op_lock = threading.Lock()
        self._reconcile_cancel = threading.Event()
        self._reconcile_thread: threading.Thread | None = None
        self._last_save_error: str | None = None

    def load_config(self) -> dict[str, Any]:
        with self._lock:
            try:
                if self.config_path.is_file():
                    raw = json.loads(self.config_path.read_text(encoding="utf-8"))
                    if isinstance(raw, dict):
                        return {
                            "enabled": bool(raw.get("enabled", False)),
                            "port": int(raw.get("port") or self.default_port),
                        }
            except Exception as exc:
                logger.warning("Failed to read tailscale config: %s", exc)
            return {"enabled": False, "port": self.default_port}

    def save_config(self, *, enabled: bool, port: int | None = None) -> dict[str, Any]:
        cfg = {
            "enabled": bool(enabled),
            "port": int(port or self.default_port),
        }
        with self._lock:
            self._last_save_error = None
            tmp_name: str | None = None
            try:
                self.config_path.parent.mkdir(parents=True, exist_ok=True)
                fd, tmp_name = tempfile.mkstemp(
                    prefix=".tailscale_",
                    suffix=".tmp",
                    dir=str(self.config_path.parent),
                )
                with os.fdopen(fd, "w", encoding="utf-8") as handle:
                    json.dump(cfg, handle, indent=2)
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(tmp_name, self.config_path)
                tmp_name = None
            except Exception as exc:
                self._last_save_error = f"Falha ao salvar preferencia do Tailscale: {exc}"
                logger.warning("Failed to save tailscale config: %s", exc)
            finally:
                if tmp_name and os.path.exists(tmp_name):
                    try:
                        os.remove(tmp_name)
                    except OSError:
                        pass
        return cfg

    def _run_cli(self, cli: str, args: list[str], timeout: float = 5.0) -> subprocess.CompletedProcess[str]:
        return subprocess.run([cli, *args], timeout=timeout, **_subprocess_kwargs())

    def get_status(self, port: int | None = None) -> dict[str, Any]:
        cfg = self.load_config()
        target_port = int(port or cfg.get("port") or self.default_port)
        base: dict[str, Any] = {
            "installed": False,
            "connected": False,
            "backend_state": "NotInstalled",
            "serve_active": False,
            "enabled_preference": bool(cfg.get("enabled", False)),
            "url": None,
            "dns_name": None,
            "hostname": None,
            "port": target_port,
            "private_mode": True,
            "download_url": TAILSCALE_DOWNLOAD_URL,
            "action_url": None,
            "error": None,
        }
        cli = find_tailscale_cli()
        if not cli:
            return base
        base["installed"] = True

        try:
            proc = self._run_cli(cli, ["status", "--json"], timeout=4.0)
        except Exception as exc:
            base["backend_state"] = "Error"
            base["error"] = f"Falha ao consultar Tailscale: {exc}"
            return base

        if proc.returncode != 0 and not (proc.stdout or "").strip():
            base["backend_state"] = "Stopped"
            err_txt = (proc.stderr or proc.stdout or "").strip()
            base["error"] = err_txt or "Tailscale nao esta em execucao."
            return base

        try:
            st = json.loads(proc.stdout or "{}")
        except Exception:
            base["backend_state"] = "Error"
            base["error"] = "Resposta invalida do comando tailscale status --json."
            return base

        backend_state = str(st.get("BackendState") or "Unknown")
        base["backend_state"] = backend_state
        self_node = st.get("Self") if isinstance(st.get("Self"), dict) else {}
        raw_dns = str(self_node.get("DNSName") or "").strip().rstrip(".")
        hostname = str(self_node.get("HostName") or "").strip() or None
        base["hostname"] = hostname
        if raw_dns:
            base["dns_name"] = raw_dns
            base["url"] = f"https://{raw_dns}"

        connected = backend_state == "Running"
        base["connected"] = connected
        if not connected:
            return base

        # Check whether `tailscale serve` is currently forwarding HTTPS to target_port
        try:
            s_proc = self._run_cli(cli, ["serve", "status", "--json"], timeout=4.0)
            if s_proc.returncode == 0 and (s_proc.stdout or "").strip():
                serve_json = json.loads(s_proc.stdout)
                base["serve_active"] = _serve_json_targets_port(serve_json, target_port)
        except Exception as exc:
            logger.warning("tailscale serve status --json failed: %s", exc)

        return base

    def enable_serve(self, port: int | None = None, *, persist_preference: bool = True) -> dict[str, Any]:
        cfg = self.load_config()
        target_port = int(port or cfg.get("port") or self.default_port)
        save_err: str | None = None
        if persist_preference:
            self.save_config(enabled=True, port=target_port)
            save_err = self._last_save_error
        with self._op_lock:
            if not persist_preference and (self._reconcile_cancel.is_set() or not self.load_config().get("enabled")):
                return self.get_status(target_port)
            cli = find_tailscale_cli()
            if not cli:
                status = self.get_status(target_port)
                status["error"] = "Tailscale nao encontrado neste computador."
                return status

            status = self.get_status(target_port)
            if not status.get("connected"):
                status["error"] = "Conecte-se a sua conta no app Tailscale antes de ativar."
                return status

            try:
                proc = self._run_cli(cli, ["serve", "--bg", str(target_port)], timeout=12.0)
            except subprocess.TimeoutExpired as exc:
                status = self.get_status(target_port)
                if not status.get("serve_active"):
                    status["action_url"] = _serve_setup_url(exc.stdout, exc.stderr)
                    if not status["action_url"]:
                        status["error"] = "Tempo limite ao ativar o Tailscale Serve. Tente novamente."
                if save_err and not status.get("error"):
                    status["error"] = save_err
                return status
            except Exception as exc:
                status = self.get_status(target_port)
                status["error"] = f"Erro ao ativar tailscale serve: {exc}"
                return status

            updated = self.get_status(target_port)
            if proc.returncode != 0 and not updated.get("serve_active"):
                updated["action_url"] = _serve_setup_url(proc.stdout, proc.stderr)
                if not updated["action_url"]:
                    updated["error"] = (proc.stderr or proc.stdout or "").strip() or "Nao foi possivel ativar o Tailscale Serve."
            if save_err and not updated.get("error"):
                updated["error"] = save_err
            if updated.get("serve_active"):
                with self._lock:
                    if threading.current_thread() is not self._reconcile_thread:
                        self._reconcile_cancel.set()
            return updated

    def disable_serve(self, port: int | None = None) -> dict[str, Any]:
        cfg = self.load_config()
        target_port = int(port or cfg.get("port") or self.default_port)
        self.save_config(enabled=False, port=target_port)
        save_err = self._last_save_error
        self.stop_reconcile()
        with self._op_lock:
            cli = find_tailscale_cli()
            if not cli:
                status = self.get_status(target_port)
                if save_err and not status.get("error"):
                    status["error"] = save_err
                return status

            # Try targeted HTTPS off first (newer CLI), then `serve off` / `serve reset`
            for cmd in (["serve", "--https=443", "off"], ["serve", "off"], ["serve", "reset"]):
                try:
                    proc = self._run_cli(cli, cmd, timeout=8.0)
                    if proc.returncode == 0:
                        break
                except Exception:
                    continue

            status = self.get_status(target_port)
            if save_err and not status.get("error"):
                status["error"] = save_err
            return status

    def stop_reconcile(self, timeout: float = 0.0) -> None:
        """Cancel any pending background startup reconciliation thread."""
        with self._lock:
            self._reconcile_cancel.set()
            thread = self._reconcile_thread
        if timeout > 0 and thread is not None and thread.is_alive() and threading.current_thread() is not thread:
            thread.join(timeout=timeout)

    def _reconcile_once(self, target_port: int) -> dict[str, Any]:
        status = self.get_status(target_port)
        if status.get("serve_active"):
            logger.info(
                "Tailscale Serve already active on port %s (%s)",
                target_port,
                status.get("url") or "unknown",
            )
            return status
        if not status.get("installed"):
            logger.info("Tailscale CLI not installed; skipping startup reconcile.")
            return status
        if status.get("connected"):
            if self._reconcile_cancel.is_set() or not self.load_config().get("enabled"):
                return status
            updated = self.enable_serve(target_port, persist_preference=False)
            if updated.get("serve_active"):
                logger.info(
                    "Tailscale Serve restored on startup for port %s (%s)",
                    target_port,
                    updated.get("url") or "unknown",
                )
            elif updated.get("action_url"):
                logger.warning(
                    "Tailscale Serve requires one-time authorization before startup restore can complete."
                )
            elif updated.get("error"):
                logger.warning("Tailscale Serve startup activation failed: %s", updated["error"])
            return updated
        return status

    def _reconcile_loop(self, target_port: int, delays: tuple[float, ...]) -> None:
        last_state = "Unknown"
        try:
            for attempt, delay in enumerate(delays, start=1):
                if delay > 0:
                    if self._reconcile_cancel.wait(delay):
                        return
                elif self._reconcile_cancel.is_set():
                    return

                cfg = self.load_config()
                if not cfg.get("enabled"):
                    return

                try:
                    status = self._reconcile_once(target_port)
                except Exception as exc:
                    logger.warning(
                        "Tailscale startup reconcile attempt %d/%d raised: %s",
                        attempt,
                        len(delays),
                        exc,
                    )
                    continue

                last_state = str(status.get("backend_state") or "Unknown")
                if status.get("serve_active"):
                    return
                if not status.get("installed"):
                    logger.info("Tailscale CLI not installed; stopping startup reconcile.")
                    return
                if status.get("action_url"):
                    return

                logger.info(
                    "Tailscale not ready yet on startup attempt %d/%d (backend_state=%s); retrying.",
                    attempt,
                    len(delays),
                    last_state,
                )

            logger.warning(
                "Tailscale startup reconcile did not activate Serve after %d attempts (last backend_state=%s).",
                len(delays),
                last_state,
            )
        finally:
            with self._lock:
                if self._reconcile_thread is threading.current_thread():
                    self._reconcile_thread = None

    def _start_reconcile_thread(self, target_port: int, delays: tuple[float, ...]) -> bool:
        if not delays:
            return False
        with self._lock:
            if self._reconcile_thread is not None and self._reconcile_thread.is_alive():
                return False
            self._reconcile_cancel.clear()
            thread = threading.Thread(
                target=self._reconcile_loop,
                args=(target_port, tuple(delays)),
                name="imagex-tailscale-reconcile",
                daemon=True,
            )
            self._reconcile_thread = thread
            thread.start()
            return True

    def reconcile_on_startup(
        self,
        port: int | None = None,
        *,
        schedule_retry: bool = True,
        blocking: bool = True,
    ) -> dict[str, Any]:
        """Ensure Tailscale Serve is active on startup when enabled, retrying in background while Tailscale connects."""
        cfg = self.load_config()
        target_port = int(port or cfg.get("port") or self.default_port)
        if not cfg.get("enabled"):
            if blocking:
                return self.get_status(target_port)
            return {
                "enabled_preference": False,
                "serve_active": False,
                "port": target_port,
            }

        if not blocking:
            delays = (0.0,) + (self._retry_delays if schedule_retry else ())
            self._start_reconcile_thread(target_port, delays)
            return {
                "enabled_preference": True,
                "serve_active": False,
                "port": target_port,
                "reconciling": True,
            }

        try:
            status = self._reconcile_once(target_port)
        except Exception as exc:
            logger.warning("Tailscale startup reconcile failed: %s", exc)
            status = self.get_status(target_port)

        if (
            schedule_retry
            and status.get("installed")
            and not status.get("serve_active")
            and not status.get("action_url")
        ):
            self._start_reconcile_thread(target_port, self._retry_delays)
        return status


_singleton_service: TailscaleRemoteService | None = None
_singleton_lock = threading.Lock()


def get_tailscale_remote_service(default_port: int = 8100) -> TailscaleRemoteService:
    global _singleton_service
    if _singleton_service is None:
        with _singleton_lock:
            if _singleton_service is None:
                _singleton_service = TailscaleRemoteService(default_port=default_port)
    return _singleton_service


class TailscaleToggleInput(BaseModel):
    enabled: bool
    port: int | None = Field(default=None, ge=1, le=65535)


def _is_loopback_request(request: Request) -> bool:
    if not request.client:
        return False
    host = (request.client.host or "").strip().lower()
    return host in _LOCAL_HOSTS


def create_tailscale_remote_router(service: TailscaleRemoteService | None = None) -> APIRouter:
    router = APIRouter(prefix="/api/remote-access/tailscale", tags=["remote-access"])
    svc = service or get_tailscale_remote_service()

    @router.get("/status")
    def tailscale_status(port: int | None = None):
        return svc.get_status(port=port)

    @router.post("/toggle")
    def tailscale_toggle(payload: TailscaleToggleInput, request: Request):
        if not _is_loopback_request(request):
            raise HTTPException(
                status_code=403,
                detail="Tailscale Serve so pode ser ativado ou desativado localmente no computador host.",
            )
        if payload.enabled:
            return svc.enable_serve(port=payload.port)
        return svc.disable_serve(port=payload.port)

    return router
