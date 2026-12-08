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
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel

logger = logging.getLogger("imagex.tailscale_remote")

TAILSCALE_DOWNLOAD_URL = "https://tailscale.com/download"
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
    data_dir = Path(os.environ.get("IMAGEX_DATA_DIR") or (Path.cwd() / "data"))
    return data_dir / "tailscale_remote.json"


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
    port_tokens = (f":{port}", f"localhost:{port}", f"127.0.0.1:{port}")

    def _walk(node: Any) -> bool:
        if isinstance(node, str):
            low = node.strip().lower()
            return any(tok in low for tok in port_tokens)
        if isinstance(node, dict):
            # Look specifically for Proxy values or Web handlers
            proxy = node.get("Proxy")
            if isinstance(proxy, str) and any(tok in proxy.lower() for tok in port_tokens):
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
    def __init__(self, config_path: Path | None = None, default_port: int = 8100):
        self.config_path = config_path or _default_config_path()
        self.default_port = int(default_port)

    def load_config(self) -> dict[str, Any]:
        try:
            if self.config_path.is_file():
                raw = json.loads(self.config_path.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    return {
                        "enabled": bool(raw.get("enabled", False)),
                        "port": int(raw.get("port") or self.default_port),
                    }
        except Exception as exc:
            logger.debug("Failed to read tailscale config: %s", exc)
        return {"enabled": False, "port": self.default_port}

    def save_config(self, *, enabled: bool, port: int | None = None) -> dict[str, Any]:
        cfg = {
            "enabled": bool(enabled),
            "port": int(port or self.default_port),
        }
        try:
            self.config_path.parent.mkdir(parents=True, exist_ok=True)
            self.config_path.write_text(json.dumps(cfg, indent=2), encoding="utf-8")
        except Exception as exc:
            logger.warning("Failed to save tailscale config: %s", exc)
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
            logger.debug("tailscale serve status --json failed: %s", exc)

        return base

    def enable_serve(self, port: int | None = None) -> dict[str, Any]:
        target_port = int(port or self.default_port)
        self.save_config(enabled=True, port=target_port)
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
        return updated

    def disable_serve(self, port: int | None = None) -> dict[str, Any]:
        target_port = int(port or self.default_port)
        self.save_config(enabled=False, port=target_port)
        cli = find_tailscale_cli()
        if not cli:
            return self.get_status(target_port)

        # Try targeted HTTPS off first (newer CLI), then `serve off` / `serve reset`
        for cmd in (["serve", "--https=443", "off"], ["serve", "off"], ["serve", "reset"]):
            try:
                proc = self._run_cli(cli, cmd, timeout=8.0)
                if proc.returncode == 0:
                    break
            except Exception:
                continue

        return self.get_status(target_port)

    def reconcile_on_startup(self, port: int | None = None) -> dict[str, Any]:
        """Called during server startup: if user enabled Tailscale Serve and Tailscale is running, ensure mapping is active."""
        cfg = self.load_config()
        target_port = int(port or cfg.get("port") or self.default_port)
        status = self.get_status(target_port)
        if cfg.get("enabled") and status.get("installed") and status.get("connected") and not status.get("serve_active"):
            try:
                return self.enable_serve(target_port)
            except Exception as exc:
                logger.warning("Tailscale startup reconcile failed: %s", exc)
        return status


_singleton_service: TailscaleRemoteService | None = None


def get_tailscale_remote_service(default_port: int = 8100) -> TailscaleRemoteService:
    global _singleton_service
    if _singleton_service is None:
        _singleton_service = TailscaleRemoteService(default_port=default_port)
    return _singleton_service


class TailscaleToggleInput(BaseModel):
    enabled: bool
    port: int | None = None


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
