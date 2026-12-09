"""Dedicated, minimal FastAPI app for trusted LAN HTTPS testing of Music Library Lab (A8).

Security guarantees:
  - Binds/serves ONLY private LAN and loopback clients (public IPs and proxy headers -> 404).
  - Exposes ZERO main-app APIs (no /api/albums, /api/videos, /api/profile-hub, /api/settings, etc.).
  - Serves ONLY the Music Lab router (/api/music/*, protected by IMAGEX_MUSIC_LAN_TOKEN + Safe Mode),
    a minimal read-only /api/content-safety/status endpoint so the PWA shell hydrates, and static
    frontend build assets (/, /index.html, /sw.js, /manifest.webmanifest, /icon-*.png, /assets/*).
"""
from __future__ import annotations

import ipaddress
import os
from pathlib import Path
import re
from shutil import which
from typing import Callable

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse

from .music_router import create_music_router

_LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}
_PROXY_HEADERS = ("cf-connecting-ip", "x-forwarded-for", "forwarded")
_ALLOWED_ROOT_FILES = frozenset({
    "index.html",
    "sw.js",
    "manifest.webmanifest",
    "favicon.ico",
    "favicon.svg",
    "favicon.png",
    "favicon-16x16.png",
    "favicon-32x32.png",
    "app-icon.png",
    "apple-touch-icon.png",
})
_ICON_FILE_RE = re.compile(r"^icon-\d+\.png$", re.IGNORECASE)
_HEADERS = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}


def _is_private_or_loopback(host: str | None) -> bool:
    if not host:
        return False
    if host in _LOCAL_HOSTS:
        return True
    try:
        ip = ipaddress.ip_address(host.strip("[]"))
        if ip.is_private or ip.is_loopback:
            return True
        if isinstance(ip, ipaddress.IPv4Address):
            return ip in ipaddress.ip_network("100.64.0.0/10")
        return ip in ipaddress.ip_network("fd7a:115c:a1e0::/48")
    except ValueError:
        return False


def create_music_lan_app(
    *,
    data_dir: Path,
    dist_dir: Path,
    ffprobe: Path | None,
    safe_mode_enabled: Callable[[], bool],
    global_safe_mode_enabled: Callable[[], bool] | None = None,
    allow_music_hub_in_safe_mode: Callable[[], bool] | None = None,
    ffmpeg_path: Callable[[], str | None] | None = None,
    youtube_audio: Callable | None = None,
    youtube_preview_public: Callable | None = None,
) -> FastAPI:
    """Build an isolated FastAPI app exposing ONLY Music Lab + static PWA shell on private LAN."""
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    resolved_dist = dist_dir.resolve()

    @app.middleware("http")
    async def private_lan_only_middleware(request: Request, call_next):
        if not request.client or any(h in request.headers for h in _PROXY_HEADERS):
            return JSONResponse({"detail": "Not Found"}, status_code=404, headers=_HEADERS)
        if not _is_private_or_loopback(request.client.host):
            return JSONResponse({"detail": "Not Found"}, status_code=404, headers=_HEADERS)
        return await call_next(request)

    app.include_router(
        create_music_router(
            data_dir,
            ffprobe,
            safe_mode_enabled,
            ffmpeg_path=ffmpeg_path,
            youtube_audio=youtube_audio,
            youtube_preview_public=youtube_preview_public,
        )
    )

    @app.get("/api/content-safety/status")
    def minimal_safety_status():
        """Read-only status so the frontend shell hydrates Safe Mode without exposing main APIs."""
        if global_safe_mode_enabled is None and allow_music_hub_in_safe_mode is None:
            enabled = bool(safe_mode_enabled())
            allow_music = not enabled
        else:
            enabled = (
                bool(global_safe_mode_enabled())
                if global_safe_mode_enabled is not None
                else bool(safe_mode_enabled())
            )
            allow_music = (
                bool(allow_music_hub_in_safe_mode())
                if allow_music_hub_in_safe_mode is not None
                else (not bool(safe_mode_enabled()))
            )
        return JSONResponse(
            {
                "enabled": enabled,
                "hydrated": True,
                "locked": enabled,
                "policies": {"allowMusicHubInSafeMode": allow_music},
                "musicHubBlocked": bool(enabled and not allow_music),
            },
            headers=_HEADERS,
        )

    def _safe_dist_file(rel_path: str) -> Path:
        candidate = (resolved_dist / rel_path).resolve()
        if not candidate.is_relative_to(resolved_dist) or candidate.is_symlink() or not candidate.is_file():
            raise HTTPException(404)
        return candidate

    @app.get("/")
    def root_index():
        return FileResponse(_safe_dist_file("index.html"), media_type="text/html")

    @app.get("/assets/{asset_path:path}")
    def serve_static_asset(asset_path: str):
        if not asset_path or ".." in asset_path.split("/"):
            raise HTTPException(404)
        return FileResponse(_safe_dist_file(f"assets/{asset_path}"))

    @app.get("/{filename}")
    def serve_root_shell_file(filename: str):
        if filename in _ALLOWED_ROOT_FILES or _ICON_FILE_RE.fullmatch(filename):
            target = _safe_dist_file(filename)
            if filename == "sw.js":
                return FileResponse(
                    target,
                    media_type="application/javascript",
                    headers={"Service-Worker-Allowed": "/", "Cache-Control": "no-cache"},
                )
            return FileResponse(target)
        raise HTTPException(404)

    return app


def create_default_lan_app() -> FastAPI:
    """Factory entry point for uvicorn: `src.server.music_lan_app:create_default_lan_app --factory`."""
    if os.getenv("IMAGEX_MUSIC_LAB") != "1":
        raise RuntimeError("IMAGEX_MUSIC_LAB=1 is required to start the Music Lab LAN server.")
    if len(os.getenv("IMAGEX_MUSIC_LAN_TOKEN", "").strip()) < 24:
        raise RuntimeError("IMAGEX_MUSIC_LAN_TOKEN (>=24 chars) is required for the Music Lab LAN server.")

    from src.core.runtime_paths import get_app_base_dir
    from .content_safety_service import get_content_safety_service
    from .music_sources.youtube import public_playlist_preview
    from .resilient_downloader import download_public_youtube_audio, get_ffmpeg_path

    base = get_app_base_dir()
    ffprobe_bin = which("ffprobe")
    return create_music_lan_app(
        data_dir=base / "data" / "music",
        dist_dir=base / "frontend-mobile-preview" / "dist",
        ffprobe=Path(ffprobe_bin) if ffprobe_bin else None,
        safe_mode_enabled=lambda: get_content_safety_service().is_music_hub_blocked(),
        global_safe_mode_enabled=lambda: get_content_safety_service().is_enabled(),
        allow_music_hub_in_safe_mode=lambda: get_content_safety_service().get_policies().allow_music_hub_in_safe_mode,
        ffmpeg_path=get_ffmpeg_path,
        youtube_audio=download_public_youtube_audio,
        youtube_preview_public=public_playlist_preview,
    )
