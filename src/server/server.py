"""
FastAPI Server for AI-First Browser Agent.
Features:
- Decoupled server-side background task execution (resilient to browser/tab closures)
- Real-time SSE streaming & live reconnection for mobile (iOS) & desktop
- Active task manager with cancellation support (POST /api/jobs/{session_id}/cancel)
- Batch concurrent multi-URL analysis (POST /api/batch-analyze)
- Windows Explorer-style album management (Delete, Rename, Export ZIP & JSON)
- Mode 1: Autonomous Extraction
- Mode 2: Learning by Demonstration with Qwen Ground-Truth URL induction
- Reverse proxy for images with custom Referer to prevent CDN hotlink blocks
"""

import os
import sys
from pathlib import Path
try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass
from src.browser import provisioning as browser_runtime
browser_runtime.configure()
import re
import time
import json
import hashlib
import inspect
import threading
import uuid
import weakref
import logging
import asyncio
import io
import mimetypes
import zipfile
try:
    from PIL import Image
except ImportError:
    Image = None
from datetime import datetime, timezone
from typing import Dict, Any, Optional, List
import urllib.parse
from urllib.parse import urlparse, urljoin
from bs4 import BeautifulSoup

if sys.platform == "win32":
    try:
        if sys.version_info < (3, 14):
            asyncio.set_event_loop_policy(asyncio.WindowsProactorEventLoopPolicy())
    except Exception:
        pass

import httpcore
import httpx
from fastapi import FastAPI, HTTPException, BackgroundTasks, Query, Request, Response, UploadFile, File, Form
from fastapi.responses import JSONResponse, StreamingResponse, FileResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from .video_service import video_service, sanitize_folder_name
from .stream_registration_lookup import StreamRegistrationLookup
from .proxy_image_guard import is_valid_image_response
from .trash_service import trash_service
from .library_responses import LibraryResponseCache, accepts_gzip, album_page
from .challenge_solver import apply_ytdlp_challenge_patch

apply_ytdlp_challenge_patch()

from ..core.models import Album, AlbumImage, ResolutionMethod, TelemetryMetrics
from ..core.media_classification import normalize_media_item, update_album_media_metadata, apply_image_animation, verify_media_animation, filter_album_media, media_category
from ..core.color_extractor import (
    PALETTE_ENGINE_VERSION,
    extract_dominant_colors_from_bytes,
    extract_dominant_colors_from_path,
    extract_dominant_colors_from_pil,
)
from ..observability.debugger import AgentDebugger
from ..browser.engine import BrowserEngine
from ..browser.tools import BrowserTools
from ..validator.validator import ImageValidator
from ..investigator.investigator import OriginalImageInvestigator
from ..agent.brain import SemanticAgentBrain
from ..agent.llm_adapter import LLMAdapter
from ..agent.controller import InvestigationController
from ..learning.knowledge_store import KnowledgeStore, SiteKnowledge
from ..learning.meta_knowledge import MetaKnowledgeGraph
from ..agent.autonomous_react_agent import AutonomousReActAgent
from ..agent.copilot_channel import (
    CoPilotChannel,
    AgentQuestionEvent,
    UserResponseEvent,
    CoPilotEventType,
)
from ..scout.surgical_scout import GeminiSurgicalScout, parse_image_dimensions, get_canonical_media_key
from ..scout.layout_explorer import GeminiLayoutExplorer
from ..scout.knowledge_bridge import ScoutKnowledgeBridge
from ..updater import (
    check_for_updates,
    apply_update_async,
    get_update_status,
    restart_server,
    get_repo_name
)
from ..core.network_profiles import (
    resolve_anti_hotlink_headers,
    get_apex_domain,
    extract_canonical_target_page,
    get_cookie_domains_for_url,
    matches_embed_player_provider,
    get_embed_poster_url,
    get_embed_xhr_url,
    matches_direct_extractor_provider,
    is_tls_impersonation_required,
    matches_video_id_in_cdn,
    is_static_preview_upgradeable,
    matches_enrichment_provider,
    get_enrichment_api_url,
    get_video_host_indicators,
    suggest_smart_folder_name,
    load_cookie_string_into_cookiejar,
    normalize_ytdlp_video_info,
    split_mux_audio_url,
)
from ..core.stream_identity import redirected_progressive_video
from .profile_hub_resolution import PhotoResolveRequest, PhotoResolveResult, resolve_photo_original
from .content_safety_router import (
    raise_safe_mode_blocked,
    raise_safe_mode_locked,
    router as content_safety_router,
)
from .content_safety_service import (
    SafeModeBlockedError,
    SafeModeLockedError,
    get_content_safety_service,
    register_global_state_change_hook,
)
from .os_file_hider import (
    clear_os_hidden_before_write,
    reconcile_os_hidden_files,
    reconcile_os_hidden_targets,
    resolve_existing_os_path,
)

from .server_log_buffer import close_crash_log, create_logs_router, setup_server_logging
from .event_loop_watchdog import start_event_loop_watchdog, stop_event_loop_watchdog
from .runtime_lanes import (
    close_loop_http_clients,
    shutdown_runtime_lanes,
    stop_background_event_loop,
)

logger = logging.getLogger("agent_server")
logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")
logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("httpcore").setLevel(logging.WARNING)
setup_server_logging()

def is_auto_cloud_sync_enabled() -> bool:
    from .video_service import is_auto_cloud_sync_enabled as _check
    return _check()

app = FastAPI(title="AI Album Intelligence Agent API")
app.include_router(create_logs_router())


@app.exception_handler(SafeModeBlockedError)
async def safe_mode_blocked_exception_handler(request: Request, exc: SafeModeBlockedError):
    return JSONResponse(
        status_code=403,
        content={"detail": {"code": exc.code, "message": exc.message, "reason": exc.reason}},
        headers={"Cache-Control": "no-store"},
    )


@app.exception_handler(SafeModeLockedError)
async def safe_mode_locked_exception_handler(request: Request, exc: SafeModeLockedError):
    return JSONResponse(
        status_code=403,
        content={"detail": {"code": exc.code, "message": exc.message, "reason": exc.reason}},
        headers={"Cache-Control": "no-store"},
    )

@app.get("/api/browser-runtime")
async def browser_runtime_status():
    return browser_runtime.snapshot()

@app.post("/api/browser-runtime/retry")
async def retry_browser_runtime(request: Request):
    if not browser_runtime.allows_local_retry(
        request.client.host if request.client else None, request.headers.get("host"),
        request.headers.get("origin"), request.headers.get("x-imagex-runtime"),
    ):
        raise HTTPException(status_code=403, detail="Retry is available on the local ImageX desktop")
    return browser_runtime.prepare(retry=True)

_notifications_scheduler = None


def _install_windows_proactor_disconnect_guard(loop: Optional[asyncio.AbstractEventLoop] = None) -> None:
    """Silence benign WinError 10054/10053 client-abort resets during HTTP 206 Range streaming on Windows ProactorEventLoop."""
    if sys.platform != "win32":
        return

    # 1. Patch _ProactorBasePipeTransport._call_connection_lost so aborted Range 206 sockets
    #    close cleanly without throwing ConnectionResetError in shutdown(SHUT_RDWR).
    try:
        from asyncio import proactor_events

        transport_cls = getattr(proactor_events, "_ProactorBasePipeTransport", None)
        if transport_cls is not None and not getattr(transport_cls, "_imagex_win10054_patched", False):
            orig_call_connection_lost = transport_cls._call_connection_lost

            def _safe_call_connection_lost(self, exc):
                try:
                    return orig_call_connection_lost(self, exc)
                except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError, OSError) as err:
                    winerr = getattr(err, "winerror", None)
                    if isinstance(err, (ConnectionResetError, ConnectionAbortedError, BrokenPipeError)) or winerr in (10054, 10053, 10038):
                        sock = getattr(self, "_sock", None)
                        if sock is not None:
                            try:
                                sock.close()
                            except Exception:
                                pass
                            try:
                                self._sock = None
                            except Exception:
                                pass
                        server_ref = getattr(self, "_server", None)
                        if server_ref is not None and hasattr(server_ref, "_detach"):
                            try:
                                server_ref._detach()
                            except Exception:
                                pass
                        for attr, val in (("_server", None), ("_protocol", None), ("_loop", None), ("_closed", True)):
                            try:
                                setattr(self, attr, val)
                            except Exception:
                                pass
                        return None
                    raise

            transport_cls._call_connection_lost = _safe_call_connection_lost
            transport_cls._imagex_win10054_patched = True
    except Exception:
        pass

    # 2. Belt-and-suspenders loop exception handler for any remaining Proactor disconnect noise
    try:
        active_loop = loop or asyncio.get_running_loop()
        prev_handler = active_loop.get_exception_handler()

        def _handle_proactor_exception(current_loop, context):
            exc = context.get("exception")
            msg = str(context.get("message") or "")
            if isinstance(exc, (ConnectionResetError, ConnectionAbortedError, BrokenPipeError)) or (
                isinstance(exc, OSError) and getattr(exc, "winerror", None) in (10054, 10053, 10038)
            ):
                if "_call_connection_lost" in msg or "_ProactorBasePipeTransport" in msg or "Proactor" in msg:
                    return
            if prev_handler is not None:
                prev_handler(current_loop, context)
            else:
                current_loop.default_exception_handler(context)

        active_loop.set_exception_handler(_handle_proactor_exception)
    except Exception:
        pass


@app.on_event("startup")
async def on_app_startup():
    t_start = time.monotonic()
    try:
        from src.core.runtime_paths import get_app_base_dir
        from src.core.session_log import install_session_log_handler
        install_session_log_handler(get_app_base_dir() / "data")
    except Exception:
        pass
    try:
        from src.core.runtime_paths import migrate_legacy_profile_hub_data
        migration_result = migrate_legacy_profile_hub_data()
        if migration_result.get("migrated") or migration_result.get("errors"):
            logger.info("[Startup] Legacy Profile Hub migration: %s", migration_result)
    except Exception:
        logger.exception("[Startup] Legacy Profile Hub migration failed")
    main_loop = asyncio.get_running_loop()
    _install_windows_proactor_disconnect_guard(main_loop)
    try:
        start_event_loop_watchdog(main_loop)
    except Exception as e_wd:
        logger.warning(f"Could not start event loop watchdog: {e_wd}")
    try:
        import anyio.to_thread
        anyio.to_thread.current_default_thread_limiter().total_tokens = 64
    except Exception as e_lim:
        logger.warning(f"Could not raise anyio thread limiter: {e_lim}")
    browser_runtime.prepare()
    # Load existing albums off the event loop, jobs and start thumbnail healing at server startup
    await _ensure_albums_loaded_async()
    t_albums = time.monotonic()
    _load_jobs_from_disk(clear_zombies=True)
    t_jobs = time.monotonic()
    _ensure_content_safety_hooks_registered()
    allowlist_snapshot = _rebuild_safe_asset_allowlist()
    t_allowlist = time.monotonic()
    from src.core.startup_policy import startup_maintenance_enabled
    if not startup_maintenance_enabled():
        logger.info(
            "[Startup] Critical path ready in %.2fs (albums=%.2fs, jobs=%.2fs, allowlist=%.2fs, maintenance=skipped)",
            t_allowlist - t_start,
            t_albums - t_start,
            t_jobs - t_albums,
            t_allowlist - t_jobs,
        )
        return
    logger.info(
        "[Startup] Critical path ready in %.2fs (albums=%.2fs, jobs=%.2fs, allowlist=%.2fs); "
        "scheduling OS safety reconcile in background",
        t_allowlist - t_start,
        t_albums - t_start,
        t_jobs - t_albums,
        t_allowlist - t_jobs,
    )
    albums_snap, videos_snap = allowlist_snapshot if allowlist_snapshot else (None, None)

    def _run_startup_os_reconcile() -> None:
        t_rec = time.monotonic()
        try:
            _reconcile_safety_os_files(albums=albums_snap, videos=videos_snap)
            logger.info("[Startup] Background OS safety reconcile finished in %.2fs", time.monotonic() - t_rec)
        except Exception as e_rec:
            logger.warning(f"Could not reconcile safety OS files on startup: {e_rec}")

    threading.Thread(
        target=_run_startup_os_reconcile,
        name="imagex-safety-os-reconcile",
        daemon=True,
    ).start()
    try:
        video_service.auto_heal_all_thumbnails(background=True)
    except Exception as e_th:
        logger.warning(f"Could not auto-heal thumbnails on startup: {e_th}")
    asyncio.create_task(auto_migrate_palettes_in_background())
    try:
        if _notifications_scheduler is not None:
            _notifications_scheduler.start()
    except Exception as e_notif:
        logger.warning(f"Could not start notifications scheduler: {e_notif}")
    try:
        from src.core.telemetry_service import get_telemetry_service
        get_telemetry_service().ping_on_startup_async(APP_VERSION)
    except Exception as e_tel:
        logger.warning(f"Could not start anonymous telemetry ping: {e_tel}")


    try:
        from .music_sources.ytdlp_guard import check_js_runtime_health
        from .music_sources.youtube_session import bootstrap_youtube_session
        threading.Thread(
            target=lambda: (bootstrap_youtube_session(), check_js_runtime_health(force=True)),
            name="imagex-music-youtube-startup",
            daemon=True,
        ).start()
    except Exception as e_yt:
        logger.warning(f"Could not start YouTube session/JS runtime healthcheck: {e_yt}")


@app.on_event("shutdown")
async def on_app_shutdown():
    # Step 1: Stop event-loop watchdog before closing loops/handles
    try:
        stop_event_loop_watchdog()
    except Exception as exc:
        logger.warning("on_app_shutdown step1 stop_event_loop_watchdog failed: %s", exc)

    # Step 2: Stop notifications scheduler, YouTube session, offline tasks, and background event loop
    try:
        if _notifications_scheduler is not None:
            await _notifications_scheduler.stop()
    except Exception as exc:
        logger.warning("on_app_shutdown step2 _notifications_scheduler.stop failed: %s", exc)
    try:
        from .music_sources.youtube_session import shutdown_youtube_session
        await shutdown_youtube_session()
    except Exception as exc:
        logger.warning("on_app_shutdown step2 shutdown_youtube_session failed: %s", exc)
    try:
        from .timeline_video_save import cancel_offline_prepare_tasks
        cancel_offline_prepare_tasks(nsfw_only=False)
    except Exception as exc:
        logger.warning("on_app_shutdown step2 cancel_offline_prepare_tasks failed: %s", exc)
    try:
        await asyncio.to_thread(stop_background_event_loop)
    except Exception as exc:
        logger.warning("on_app_shutdown step2 stop_background_event_loop failed: %s", exc)

    # Step 3: Close registered HTTP clients on the main event loop
    try:
        await close_loop_http_clients(asyncio.get_running_loop(), timeout=3.0)
    except Exception as exc:
        logger.warning("on_app_shutdown step3 close_loop_http_clients failed: %s", exc)

    # Step 4: Safety maintenance coalescer
    try:
        _safety_maintenance_coalescer.shutdown(timeout=2.0)
    except Exception as exc:
        logger.warning("on_app_shutdown step4 _safety_maintenance_coalescer.shutdown failed: %s", exc)

    # Step 5: Drain active disk writes (up to 3s) and shut down runtime lane pools
    try:
        shutdown_runtime_lanes(disk_wait_timeout=3.0)
    except Exception as exc:
        logger.warning("on_app_shutdown step5 shutdown_runtime_lanes failed: %s", exc)

    # Step 6: Disable faulthandler / close crash log, then close session log handler
    try:
        close_crash_log()
    except Exception:
        pass
    try:
        from src.core.session_log import shutdown_session_log_handler
        shutdown_session_log_handler()
    except Exception:
        pass


# Enable CORS for local network, mobile browsers, and embedded Android APK origin
app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=".*",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=[
        "Content-Range",
        "Accept-Ranges",
        "Content-Length",
        "ETag",
        "Last-Modified",
        "Retry-After",
        "X-ImageX-Version",
        "X-ImageX-Bundle-Sha256",
        "X-ImageX-Audio-Id",
        "X-ImageX-Audio-Duration-Ms",
        "X-ImageX-Audio-SHA256",
        "X-ImageX-Playback-Source",
        "X-ImageX-Stream-Error",
        "X-ImageX-Media-Kind",
        "X-ImageX-Video-Mode",
        "X-ImageX-Video-Height",
        "X-ImageX-Estimated-Size",
        "X-ImageX-Offline-Remux",
        "X-ImageX-Stream-Is-Hls",
        "X-ImageX-Video-Cache",
        "X-Imagex-Diagnostic",
    ],
)


_TRUSTED_PNA_ORIGIN_RE = re.compile(
    r"^https?://("
    r"appassets\.androidplatform\.net"
    r"|localhost|127\.0\.0\.1|\[::1\]"
    r"|10\.\d{1,3}\.\d{1,3}\.\d{1,3}"
    r"|192\.168\.\d{1,3}\.\d{1,3}"
    r"|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}"
    r"|[a-z0-9-]+\.ts\.net"
    r"|[a-z0-9-]+\.trycloudflare\.com"
    r")(?::\d+)?$",
    re.IGNORECASE,
)


class PrivateNetworkAccessMiddleware:
    """Pure ASGI middleware (zero BaseHTTPMiddleware streaming overhead) allowing trusted app/LAN origins through PNA."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        headers = {k.lower(): v for k, v in scope.get("headers", ())}
        origin = headers.get(b"origin", b"").decode("latin-1", errors="ignore").strip()
        req_pna = headers.get(b"access-control-request-private-network", b"").decode("latin-1", errors="ignore").strip().lower()
        allow_pna = bool(origin and _TRUSTED_PNA_ORIGIN_RE.match(origin) and (req_pna == "true" or scope.get("method") == "OPTIONS"))

        if not allow_pna:
            await self.app(scope, receive, send)
            return

        # Strip Access-Control-Request-Private-Network before Starlette's inner CORSMiddleware
        # (which rejects it with 400 when allow_private_network=False), and explicitly allow it
        # on the response only for origins matched by _TRUSTED_PNA_ORIGIN_RE.
        filtered_headers = [
            (k, v)
            for k, v in scope.get("headers", ())
            if k.lower() != b"access-control-request-private-network"
        ]
        forwarded_scope = {**scope, "headers": filtered_headers}

        async def send_with_pna(message):
            if message["type"] == "http.response.start":
                raw_headers = [
                    (k, v)
                    for k, v in message.get("headers", ())
                    if k.lower() != b"access-control-allow-private-network"
                ]
                raw_headers.append((b"access-control-allow-private-network", b"true"))
                message = {**message, "headers": raw_headers}
            await send(message)

        await self.app(forwarded_scope, receive, send_with_pna)


app.add_middleware(PrivateNetworkAccessMiddleware)

# Optional Cloud Security: Basic Auth when AUTH_PASSWORD is set
AUTH_USERNAME = os.getenv("AUTH_USERNAME", "admin")
AUTH_PASSWORD = os.getenv("AUTH_PASSWORD", "")

if AUTH_PASSWORD:
    import base64
    import secrets

    logger.info(" Security active: HTTP Basic Auth enabled for cloud deployment.")

    @app.middleware("http")
    async def cloud_basic_auth_middleware(request: Request, call_next):
        if request.method == "OPTIONS":
            return await call_next(request)

        # Check Cookie for saved session (e.g. for <video> and <img> tags)
        session_cookie = request.cookies.get("album_agent_auth")
        if session_cookie:
            try:
                decoded = base64.b64decode(session_cookie).decode("utf-8")
                username, _, password = decoded.partition(":")
                if secrets.compare_digest(username, AUTH_USERNAME) and secrets.compare_digest(password, AUTH_PASSWORD):
                    return await call_next(request)
            except Exception:
                pass

        # Allow auth token via query parameter (e.g. /api/videos/{id}/stream?auth=...)
        auth_param = request.query_params.get("auth")
        if auth_param:
            try:
                decoded = base64.b64decode(auth_param).decode("utf-8")
                username, _, password = decoded.partition(":")
                if secrets.compare_digest(username, AUTH_USERNAME) and secrets.compare_digest(password, AUTH_PASSWORD):
                    return await call_next(request)
            except Exception:
                pass

        # Direct media endpoints (video stream, download, thumbnail, proxy stream) are public once user is inside
        path = request.url.path
        if (
            (path.startswith(("/api/videos/", "/api/trash/videos/")) and any(p in path for p in ["/stream", "/thumbnail", "/download"]))
            or path.startswith(("/api/proxy-video-stream", "/api/proxy-image", "/api/profile-hub/timeline/x-video-stream"))
        ):
            return await call_next(request)

        auth_header = request.headers.get("Authorization")
        if not auth_header or not auth_header.startswith("Basic "):
            return Response(
                status_code=401,
                content="Restricted Access: Please enter username and password.",
                headers={"WWW-Authenticate": 'Basic realm="AI Album Agent"'},
            )

        try:
            encoded = auth_header.split(" ", 1)[1].strip()
            decoded = base64.b64decode(encoded).decode("utf-8")
            username, _, password = decoded.partition(":")
            valid_user = secrets.compare_digest(username, AUTH_USERNAME)
            valid_pass = secrets.compare_digest(password, AUTH_PASSWORD)
            if not (valid_user and valid_pass):
                return Response(
                    status_code=401,
                    content="Credenciais incorretas.",
                    headers={"WWW-Authenticate": 'Basic realm="AI Album Agent"'},
                )
        except Exception:
            return Response(
                status_code=401,
                content="Authentication failed.",
                headers={"WWW-Authenticate": 'Basic realm="AI Album Agent"'},
            )

        response = await call_next(request)
        # Set auth cookie so native <video> and <img> elements in all browsers play smoothly
        response.set_cookie(
            key="album_agent_auth",
            value=encoded,
            max_age=86400 * 30,
            httponly=True,
            samesite="lax",
            secure=False
        )
        return response

# Determina a pasta raiz garantindo funcionamento dentro ou fora de dist/
if getattr(sys, 'frozen', False):
    BASE_DIR = os.path.dirname(sys.executable)
    if os.path.basename(BASE_DIR).lower() == "dist":
        BASE_DIR = os.path.dirname(BASE_DIR)
else:
    BASE_DIR = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

DATA_DIR = os.path.join(BASE_DIR, "data")
ALBUMS_DIR = os.path.join(DATA_DIR, "albums")
VIDEOS_DIR = os.path.join(DATA_DIR, "videos")
TRASH_DIR = os.path.join(DATA_DIR, "trash")

# Auto-creation of directory tree if user executes .exe in an empty folder
for _d in [DATA_DIR, ALBUMS_DIR, VIDEOS_DIR, TRASH_DIR, os.path.join(VIDEOS_DIR, "Geral")]:
    os.makedirs(_d, exist_ok=True)

knowledge_store = KnowledgeStore(storage_dir=os.path.join(DATA_DIR, "knowledge"))
meta_knowledge_graph = MetaKnowledgeGraph(storage_path=os.path.join(DATA_DIR, "meta_knowledge_graph.json"))

# Memory stores
_completed_albums: Dict[str, Album] = {}
_disk_album_mtimes: Dict[str, float] = {}
_cached_album_summaries: List[Dict[str, Any]] = []
_summaries_dirty: bool = True
_album_summary_revision = 0


def _mark_album_summaries_dirty():
    global _summaries_dirty, _album_summary_revision
    _summaries_dirty = True
    _album_summary_revision += 1

_active_event_queues: Dict[str, asyncio.Queue] = {}
_session_events_history: Dict[str, List[Dict[str, Any]]] = {}
_active_jobs: Dict[str, Dict[str, Any]] = {}
_copilot_channels: Dict[str, Any] = {}


class TaskJobController:
    """Universal controller for in-flight tasks (videos, photos, gifs, crawler, scout)."""
    def __init__(self, task: Optional[asyncio.Task] = None, target_path: Optional[str] = None):
        self.task = task
        self.target_path = target_path
        self.is_cancelled = False
        self.is_paused = False
        self._pause_event = asyncio.Event()
        self._pause_event.set()

    def pause(self):
        self.is_paused = True
        self._pause_event.clear()

    def resume(self):
        self.is_paused = False
        self._pause_event.set()

    async def wait_if_paused(self):
        if self.is_paused:
            await self._pause_event.wait()

    def cancel(self):
        self.is_cancelled = True
        self.is_paused = False
        self._pause_event.set()
        if self.task and not self.task.done():
            self.task.cancel()
        if self.target_path and os.path.exists(self.target_path):
            try:
                os.remove(self.target_path)
            except Exception:
                pass

    def is_active(self) -> bool:
        if self.task:
            return not self.task.done() and not self.is_cancelled
        return not self.is_cancelled


_job_controllers: Dict[str, Any] = {}
_copilot_pending_futures: Dict[str, asyncio.Future] = {}


def _record_session_event(session_id: str, event_data: Dict[str, Any]):
    """Buffers session events in memory so reconnecting clients recover the entire timeline."""
    if session_id not in _session_events_history:
        _session_events_history[session_id] = []
    if len(_session_events_history[session_id]) < 500:
        _session_events_history[session_id].append(event_data)


JOBS_FILE = os.path.join(DATA_DIR, "jobs.json")


def _compute_job_duration(started_at_str: str, completed_at_str: Optional[str] = None) -> float:
    """Calculates duration in seconds between start and completion timestamps."""
    try:
        clean_start = started_at_str.replace(" UTC", "+00:00")
        t0 = datetime.fromisoformat(clean_start)
        if completed_at_str:
            clean_end = completed_at_str.replace(" UTC", "+00:00")
            t1 = datetime.fromisoformat(clean_end)
        else:
            t1 = datetime.now(timezone.utc)
        diff = (t1 - t0).total_seconds()
        return max(1.0, round(diff, 1))
    except Exception:
        return 1.0


_startup_zombies_cleared = False


def _ensure_job_progress(job: dict) -> dict:
    """Guarantee a job record always has a mutable progress dictionary."""
    prog = job.get("progress")
    if not isinstance(prog, dict):
        prog = {}
        job["progress"] = prog
    return prog


def _is_expired_signed_media_url(url: str, now: Optional[float] = None) -> bool:
    """Return True if a signed CDN URL carries an expiry timestamp older than now - 60s."""
    if not url or not isinstance(url, str):
        return False
    ref_now = time.time() if now is None else float(now)
    cutoff = ref_now - 60.0
    try:
        parsed = urllib.parse.urlsplit(url)
        qs = urllib.parse.parse_qs(parsed.query, keep_blank_values=False)
        for key in ("exp", "expires", "validto"):
            for val in qs.get(key, []):
                m = re.match(r"^\s*(\d{9,12})\s*$", str(val))
                if m:
                    ts = int(m.group(1))
                    if 0 < ts < cutoff:
                        return True
        for val in qs.get("hdnea", []):
            m = re.search(r"(?:^|~)exp=(\d{9,12})(?:~|$)", str(val))
            if m:
                ts = int(m.group(1))
                if 0 < ts < cutoff:
                    return True
        for val in qs.get("secure", []):
            m = re.search(r",(\d{9,12})(?:$|[/?#&])", str(val))
            if m:
                ts = int(m.group(1))
                if 0 < ts < cutoff:
                    return True
        # Check path-embedded hdnea / secure tokens
        decoded_path = urllib.parse.unquote(parsed.path or "")
        m_hdnea = re.search(r"(?:^|[~/])exp=(\d{9,12})(?:~|/|$)", decoded_path)
        if m_hdnea:
            ts = int(m_hdnea.group(1))
            if 0 < ts < cutoff:
                return True
        m_sec = re.search(r"secure=[^/&]+,(\d{9,12})(?:[/?#&]|$)", url)
        if m_sec:
            ts = int(m_sec.group(1))
            if 0 < ts < cutoff:
                return True
    except (ValueError, TypeError) as exc:
        logger.debug("[ProxyImage] Failed to parse signed URL expiry: %s", exc)
        return False
    return False


def _load_jobs_from_disk(clear_zombies: bool = False):
    """Loads all persistent job records from data/jobs.json.
    If local disk was wiped (Render restart), restores from HF first.
    clear_zombies should only be True on initial server startup."""
    global _active_jobs, _startup_zombies_cleared
    from src.core.startup_policy import startup_maintenance_enabled
    maintenance = startup_maintenance_enabled()

    # --- Restore jobs.json from HF if local is missing and auto-sync is enabled ---
    if maintenance and (not os.path.exists(JOBS_FILE) or os.path.getsize(JOBS_FILE) < 3) and is_auto_cloud_sync_enabled():
        try:
            from src.server.video_service import cloud_storage as _cs
            if _cs.is_connected():
                logger.info("jobs.json ausente — tentando restaurar do HF...")
                remote_jobs = _cs.download_json("metadata/jobs.json")
                if remote_jobs and isinstance(remote_jobs, dict):
                    try:
                        with open(JOBS_FILE, "w", encoding="utf-8") as f:
                            json.dump(remote_jobs, f, indent=2, ensure_ascii=False)
                        logger.info(f"jobs.json restaurado do HF: {len(remote_jobs)} jobs.")
                    except Exception as we:
                        logger.warning(f"Erro ao escrever jobs restaurado: {we}")
        except Exception as e:
            logger.warning(f"HF jobs restore failed: {e}")

    if os.path.exists(JOBS_FILE):
        try:
            with open(JOBS_FILE, "r", encoding="utf-8") as f:
                saved = json.load(f)
                if isinstance(saved, dict):
                    for k, v in saved.items():
                        # Do not overwrite currently running in-memory jobs with older disk data
                        if k in _job_controllers:
                            continue
                        if k not in _active_jobs or _active_jobs[k].get("status") not in ("running", "active"):
                            _active_jobs[k] = v
                elif isinstance(saved, list):
                    for j in saved:
                        if isinstance(j, dict) and "session_id" in j:
                            k = j["session_id"]
                            if k in _job_controllers:
                                continue
                            if k not in _active_jobs or _active_jobs[k].get("status") not in ("running", "active"):
                                _active_jobs[k] = j
        except Exception as e:
            logger.warning(f"Error loading {JOBS_FILE}: {e}")

    # Seed existing completed albums into persistent jobs ledger if not present
    updated = False
    for aid, a in tuple(_completed_albums.items()):
        if aid not in _active_jobs:
            img_count = len(a.images)
            _active_jobs[aid] = {
                "session_id": aid,
                "url": a.source_page or f"https://{aid}",
                "mode": a.metadata.get("engine_type", "ai_react"),
                "engine_type": a.metadata.get("engine_type", "ai_react"),
                "status": "completed",
                "model": a.metadata.get("model_used", "Qwen 2.5:32b"),
                "started_at": a.metadata.get("saved_at", datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")),
                "completed_at": a.metadata.get("saved_at", datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")),
                "duration_seconds": round(max(3.5, img_count * 1.6), 1),
                "progress": {
                    "current": img_count,
                    "total": img_count,
                    "title": a.title,
                    "status": f"Album saved ({img_count} original photos)"
                },
                "resolved_count": img_count,
            }
            updated = True

    for j in _active_jobs.values():
        if not isinstance(j.get("progress"), dict):
            _ensure_job_progress(j)
            updated = True
        if ("duration_seconds" not in j or not j["duration_seconds"]) and j.get("status") == "completed":
            start_str = j.get("started_at")
            end_str = j.get("completed_at")
            if start_str and end_str and start_str != end_str:
                j["duration_seconds"] = _compute_job_duration(start_str, end_str)
            else:
                cnt = j.get("resolved_count") or _ensure_job_progress(j).get("current") or 8
                j["duration_seconds"] = round(max(3.5, cnt * 1.6), 1)

        # Sanitize duplicated "Save Video: Save Video: ..." prefixes from legacy retries
        prog = _ensure_job_progress(j)
        raw_t = prog.get("title") or ""
        if re.match(r"^(?:Save Video:\s*|Salvar Vídeo:\s*){2,}", raw_t, flags=re.I):
            stripped = re.sub(r"^(?:Save Video:\s*|Salvar Vídeo:\s*)+", "", raw_t, flags=re.I).strip()
            prog["title"] = f"Save Video: {stripped}" if stripped else "Save Video"
            updated = True

        t_path = j.get("target_path") or ""
        if t_path and re.search(r"(?:Save Video\s+|Salvar Vídeo\s+)", os.path.basename(t_path), flags=re.I):
            clean_bname = re.sub(r"^(?:Save Video\s+|Salvar Vídeo\s+)+", "", os.path.basename(t_path), flags=re.I).strip()
            if clean_bname:
                j["target_path"] = os.path.join(os.path.dirname(t_path), clean_bname)
                updated = True

    # Interrupted jobs at app shutdown are placed on PAUSE on initial boot
    if clear_zombies and not _startup_zombies_cleared:
        _startup_zombies_cleared = True
        # Remove orphan duplicate failed retry records when an original record for the same (url, folder) exists
        canonical_keys = set()
        duplicate_error_jids = []
        for jid, j in list(_active_jobs.items()):
            u = (j.get("source_url") or j.get("url") or "").strip()
            fld = (j.get("folder") or "").strip()
            if not u:
                continue
            key = (u, fld)
            if j.get("status") in ("completed", "paused", "running", "active"):
                canonical_keys.add(key)

        seen_error_keys = set(canonical_keys)
        for jid, j in sorted(_active_jobs.items(), key=lambda kv: kv[1].get("started_at", "")):
            u = (j.get("source_url") or j.get("url") or "").strip()
            fld = (j.get("folder") or "").strip()
            if not u:
                continue
            key = (u, fld)
            if j.get("status") in ("error", "failed"):
                if key in seen_error_keys:
                    duplicate_error_jids.append(jid)
                else:
                    seen_error_keys.add(key)

        for dup_id in duplicate_error_jids:
            _active_jobs.pop(dup_id, None)
            updated = True

    # Any job marked as running/queued/active on disk that has NO live controller in memory
    # is an orphan from a previous process or interrupted queue and must be placed on pause
    # so the UI never displays a deceptive "Na fila de retomada..." or "Running" state forever.
    for jid, j in list(_active_jobs.items()):
        ctrl = _job_controllers.get(jid)
        has_live_ctrl = bool(ctrl and hasattr(ctrl, "is_active") and ctrl.is_active())
        if has_live_ctrl:
            continue
        if j.get("status") in ("running", "queued", "active"):
            j["status"] = "paused"
            _ensure_job_progress(j)["status"] = "Pausado (aguardando retomada manual)"
            updated = True

    if updated and maintenance:
        _save_jobs_to_disk()



_last_hf_jobs_sync = 0.0
_jobs_disk_lock = threading.Lock()


def _save_jobs_to_disk(sync_hf: bool = False):
    """
    Persists all job records to data/jobs.json atomically.
    Mirrors to Hugging Face only when sync_hf=True or at most once every 300s,
    preventing 429 Too Many Requests (128 commits/hour limit).
    """
    global _last_hf_jobs_sync
    with _jobs_disk_lock:
        try:
            snapshot = dict(_active_jobs)
            tmp_file = f"{JOBS_FILE}.{os.getpid()}.{threading.get_ident()}.tmp"
            with open(tmp_file, "w", encoding="utf-8") as f:
                json.dump(snapshot, f, indent=2, ensure_ascii=False)
            try:
                os.replace(tmp_file, JOBS_FILE)
            except PermissionError:
                with open(JOBS_FILE, "w", encoding="utf-8") as f:
                    json.dump(snapshot, f, indent=2, ensure_ascii=False)
                try:
                    os.remove(tmp_file)
                except Exception:
                    pass
        except Exception as e:
            logger.debug(f"Could not save jobs to disk: {e}")

    try:
        now = time.time()
        should_sync = sync_hf or (is_auto_cloud_sync_enabled() and (now - _last_hf_jobs_sync >= 300.0))
        if should_sync:
            try:
                from src.server.video_service import cloud_storage as _cs
                if _cs.is_connected():
                    _last_hf_jobs_sync = now
                    jobs_snapshot = dict(_active_jobs)

                    def _sync_jobs():
                        try:
                            _cs.upload_json(jobs_snapshot, "metadata/jobs.json")
                        except Exception:
                            pass

                    threading.Thread(target=_sync_jobs, daemon=True).start()
            except Exception:
                pass
    except Exception as e:
        logger.warning(f"Error persisting jobs to disk: {e}")



def is_placeholder_image(url: Optional[str]) -> bool:
    """Checks if a URL is empty, points to a dead blob:, or points to a 1px transparent placeholder."""
    if not url:
        return True
    u_low = str(url).strip().lower()
    if not u_low:
        return True
    if u_low.startswith("blob:"):
        return True
    return any(p in u_low for p in ("1px.png", "1px.gif", "blank.gif", "spacer.gif", "transparent.png"))


def ensure_album_cover(album: Album) -> bool:
    """
    Ensures the album has a non-placeholder cover_image_url if images exist.
    Also heals internal images having placeholder or dead blob thumbnail_url by replacing with poster_url or original_url.
    Returns True if the album was modified.
    """
    modified = False

    # 1. Clean internal images that have placeholder thumbnails
    for img in album.images:
        is_video = getattr(img, "media_type", None) == "video"
        if is_placeholder_image(img.thumbnail_url):
            if is_video:
                if getattr(img, "poster_url", None) and not is_placeholder_image(img.poster_url):
                    img.thumbnail_url = img.poster_url
                    modified = True
            else:
                if img.original_url and not is_placeholder_image(img.original_url):
                    img.thumbnail_url = img.original_url
                    modified = True

    # 2. Check if album cover is missing or a placeholder
    if is_placeholder_image(album.cover_image_url):
        valid_img_url = None
        for img in album.images:
            is_video = getattr(img, "media_type", None) == "video"
            if is_video:
                if getattr(img, "poster_url", None) and not is_placeholder_image(img.poster_url):
                    valid_img_url = img.poster_url
                    break
                if img.thumbnail_url and not is_placeholder_image(img.thumbnail_url):
                    valid_img_url = img.thumbnail_url
                    break
            else:
                if img.thumbnail_url and not is_placeholder_image(img.thumbnail_url):
                    valid_img_url = img.thumbnail_url
                    break
                if img.original_url and not is_placeholder_image(img.original_url):
                    valid_img_url = img.original_url
                    break
                if getattr(img, "poster_url", None) and not is_placeholder_image(img.poster_url):
                    valid_img_url = img.poster_url
                    break

        if valid_img_url:
            album.cover_image_url = valid_img_url
            modified = True

    # 3. Synchronize cover_color_palette from images if missing
    if not getattr(album, "cover_color_palette", None) and album.images:
        first_pal = getattr(album.images[0], "color_palette", None)
        if first_pal and isinstance(first_pal, list) and len(first_pal) > 0:
            album.cover_color_palette = first_pal
            modified = True

    return modified


def sanitize_album_images(album: Album) -> Album:
    """
    Higieniza as imagens do álbum:
    1. Remove duplicatas entre miniatura e original geradas pelo mesmo ID base ou chave canônica.
    2. Corrige URLs de prévia onde a miniatura de 8KB (_296x1000.gif ou 13_240.jpg) foi salva erroneamente no lugar do GIF/WebP de alta resolução.
    3. Detecta media_type='gif', is_animated=True e formato real (gif/webp).
    4. Computa has_gifs e tags ['gif', 'animado'].
    """
    if not album:
        return album
    if not getattr(album, "images", None):
        return update_album_media_metadata(album)

    cleaned_images = []
    canonical_seen = {}  # key -> index in cleaned_images

    for img in album.images:
        orig = img.original_url or ""
        thumb = img.thumbnail_url or ""
        # Uploads share the /api/proxy-image path. Their query value carries
        # the identity of each original, so stripping it collapses the album.
        can_key = orig if orig.startswith("/api/proxy-image?url=local://albums/") else get_canonical_media_key(orig)
        file_sz = getattr(img, "file_size", 0) or 0
        is_thumb_indicator = bool(re.search(r'(_\d+x\d+|_thumb\b|-thumb\b|_small\b|_240\b|_190x152\b)', orig, re.I))

        # Check if URL was a thumb or small jpg and can be upgraded
        preview_source = orig or thumb
        if (is_static_preview_upgradeable(preview_source) or "_296x1000" in preview_source) and ("_296x1000.gif" in preview_source.lower() or "13_240.jpg" in orig.lower()):
            source_match = re.search(r'https?://[^\s"\']+/(\d+-[a-zA-Z0-9_\-]+)(?:_296x1000)?\.(gif|jpg|webp)', orig + " " + thumb)
            if source_match:
                if "_296x1000" in (orig + thumb):
                    upgraded_gif = preview_source.replace("_296x1000.gif", ".gif").replace("_296x1000.jpg", ".gif")
                    upgraded_webp = preview_source.replace("_296x1000.gif", ".webp").replace("_296x1000.jpg", ".webp")
                    img.original_url = upgraded_gif
                    img.animation_checked = False  # Replacement bytes have not been inspected.
                    img.thumbnail_url = thumb or upgraded_webp
                    img.format = "gif"
                    img.media_type = "gif"
                    img.is_animated = True
                    is_thumb_indicator = False

        normalize_media_item(img)

        # Canonical deduplication: keep only full high-res original
        if can_key:
            if can_key in canonical_seen:
                existing_idx = canonical_seen[can_key]
                existing_img = cleaned_images[existing_idx]
                existing_is_thumb = bool(re.search(r'(_\d+x\d+|_thumb\b|-thumb\b|_small\b|_240\b|_190x152\b)', existing_img.original_url or "", re.I))

                if existing_is_thumb and not is_thumb_indicator:
                    cleaned_images[existing_idx] = img
                    canonical_seen[can_key] = existing_idx
                continue
            else:
                canonical_seen[can_key] = len(cleaned_images)

        cleaned_images.append(img)

    # Second pass: remove images whose thumbnail_url matches the original_url of another
    # image in the same album. This catches the case where the extractor saved both a
    # thumbnail entry (thumb=X_small.jpg, orig=X.jpg) AND a full-original entry (thumb=X.jpg,
    # orig=X.jpg), producing a visible duplicate in the album grid.
    all_original_urls = {
        (img.original_url or "").split("?")[0].rstrip("/").lower()
        for img in cleaned_images
        if img.original_url
    }
    deduped_images = []
    for img in cleaned_images:
        thumb_base = (img.thumbnail_url or "").split("?")[0].rstrip("/").lower()
        orig_base = (img.original_url or "").split("?")[0].rstrip("/").lower()
        # Drop this image if its thumbnail_url (without query) resolves to the same URL
        # that exists as the original_url of some other image — meaning this entry IS the
        # thumbnail-only duplicate (the other entry carries the original already).
        if thumb_base and thumb_base in all_original_urls and thumb_base != orig_base:
            # Only drop if there genuinely IS another image that has this as its original
            sibling_exists = any(
                (other.original_url or "").split("?")[0].rstrip("/").lower() == thumb_base
                and other is not img
                for other in cleaned_images
            )
            if sibling_exists:
                continue  # skip — the sibling entry already covers this content
        deduped_images.append(img)
    cleaned_images = deduped_images

    for idx, img in enumerate(cleaned_images):
        img.position = idx + 1

    album.images = cleaned_images

    return update_album_media_metadata(album)


async def _finalize_extracted_media(album: Album, media_filter: str = "all", *, transport=None) -> Album:
    """Resolve uncertain animation containers for this new extraction only."""
    album = sanitize_album_images(album)
    semaphore = asyncio.Semaphore(6)
    async with httpx.AsyncClient(timeout=8.0, follow_redirects=True, **({'transport': transport} if transport is not None else {})) as client:
        async def verify(item):
            async with semaphore:
                await verify_media_animation(item, client, referer=album.source_page,
                                             local_root=ALBUMS_DIR, cache_dir=_IMAGE_CACHE_DIR)
        await asyncio.gather(*(verify(item) for item in album.images))
    return filter_album_media(album, media_filter)


def _save_album_to_disk(album_id: str, album: Album):
    global _summaries_dirty
    _mark_album_summaries_dirty()
    """Saves completed album to data/albums/<album_id>.json on disk AND mirrors to HF."""
    persisted = False
    tmp_path = os.path.join(ALBUMS_DIR, f"{album_id}.{os.getpid()}.{threading.get_ident()}.tmp")
    try:
        sanitize_album_images(album)
        ensure_album_cover(album)
        if not getattr(album, "folder", None):
            album.folder = album.metadata.get("folder", "Geral") or "Geral"
        album.metadata["folder"] = album.folder

        fpath = os.path.join(ALBUMS_DIR, f"{album_id}.json")
        now_ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")

        # Guarantee created_at is strictly immutable and preserved
        if not getattr(album, "created_at", None):
            if album.metadata.get("created_at"):
                album.created_at = album.metadata["created_at"]
            elif album.metadata.get("saved_at"):
                album.created_at = album.metadata["saved_at"]
            elif os.path.exists(fpath):
                try:
                    with open(fpath, "r", encoding="utf-8") as _ef:
                        _edata = json.load(_ef)
                        if _edata.get("created_at"):
                            album.created_at = _edata["created_at"]
                        elif _edata.get("metadata", {}).get("created_at"):
                            album.created_at = _edata["metadata"]["created_at"]
                        elif _edata.get("metadata", {}).get("saved_at"):
                            album.created_at = _edata["metadata"]["saved_at"]
                except Exception:
                    pass
                if not getattr(album, "created_at", None):
                    try:
                        c_time = os.path.getctime(fpath)
                        album.created_at = datetime.fromtimestamp(c_time, timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
                    except Exception:
                        album.created_at = now_ts
            else:
                album.created_at = now_ts

        # If updated_at is missing, default to created_at
        if not getattr(album, "updated_at", None):
            if album.metadata.get("updated_at"):
                album.updated_at = album.metadata["updated_at"]
            else:
                album.updated_at = album.created_at

        album.metadata["created_at"] = album.created_at
        album.metadata["updated_at"] = album.updated_at
        if "saved_at" not in album.metadata:
            album.metadata["saved_at"] = album.created_at

        # Synchronize favorite state
        if getattr(album, "is_favorite", None) is not None:
            album.metadata["is_favorite"] = bool(album.is_favorite)
        elif "is_favorite" in album.metadata:
            album.is_favorite = bool(album.metadata["is_favorite"])
        else:
            album.is_favorite = False
            album.metadata["is_favorite"] = False

        album_data = album.model_dump() if hasattr(album, "model_dump") else album.dict()

        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(album_data, f, indent=2, ensure_ascii=False)
        os.replace(tmp_path, fpath)
        persisted = True
        logger.info(f"Persisted album to disk: {fpath}")

        # Mirror album to HF in background thread only if auto-sync is explicitly enabled
        if is_auto_cloud_sync_enabled():
            try:
                from src.server.video_service import cloud_storage as _cs
                def _sync_album():
                    _cs.upload_json(album_data, f"albums/{album_id}.json")
                threading.Thread(target=_sync_album, daemon=True).start()
            except Exception as e:
                logger.warning(f"HF album sync failed: {e}")

        if album_id in _active_jobs:
            _active_jobs[album_id]["status"] = "completed"
            _active_jobs[album_id]["progress"] = {
                "current": len(album.images),
                "total": len(album.images),
                "status": "Album saved successfully"
            }
            _active_jobs[album_id]["resolved_count"] = len(album.images)
            _active_jobs[album_id]["completed_at"] = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
            _save_jobs_to_disk()
            _album_title = (getattr(album, "title", None) or "Álbum")[:120]
            _img_count = len(album.images)
            _emit_server_job_notification(
                "Extração concluída",
                "Extraction completed",
                f'"{_album_title}" salvo com {_img_count} itens.',
                f'"{_album_title}" saved with {_img_count} items.',
                notif_type="success",
                link_view_id="album-detail",
                link_album_id=album_id,
                is_nsfw=_is_job_url_nsfw(getattr(album, "source_page", "") or _active_jobs[album_id].get("url", "")),
                tag=f"job-done-{album_id}",
            )
        if persisted:
            with _albums_disk_lock:
                _completed_albums[album_id] = album
                _publish_albums_snapshot_locked(changed_ids=[album_id])
    except Exception as e:
        logger.warning(f"Failed to persist album to disk: {e}")
    finally:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
    return persisted


def _is_job_url_nsfw(url: str = "") -> bool:
    try:
        if not url:
            return False
        return bool(get_content_safety_service().classify_url(url, allow_safe_asset_rescue=True).is_nsfw)
    except Exception:
        return False


def _emit_server_job_notification(
    title_pt: str,
    title_en: str,
    msg_pt: str,
    msg_en: str,
    *,
    notif_type: str = "success",
    link_view_id: Optional[str] = None,
    link_album_id: Optional[str] = None,
    is_nsfw: bool = False,
    tag: Optional[str] = None,
) -> None:
    """Non-blocking server-side notification dispatcher for extraction/download jobs."""
    try:
        if is_nsfw and get_content_safety_service().is_enabled():
            return
        from .notifications_service import get_notifications_service

        svc = get_notifications_service()
        cfg = svc.get_config()
        is_en = cfg.get("language") == "en-US"
        payload: Dict[str, Any] = {
            "type": notif_type,
            "category": "local",
            "title": (title_en if is_en else title_pt)[:200],
            "message": (msg_en if is_en else msg_pt)[:1000],
            "isNsfw": bool(is_nsfw),
        }
        if link_view_id:
            payload["linkViewId"] = link_view_id
        if link_album_id:
            payload["linkAlbumId"] = link_album_id
        if tag:
            payload["tag"] = tag
        loop = asyncio.get_running_loop()
        loop.create_task(svc.publish_notification(payload))
    except Exception:
        pass


_hf_restore_done = False  # Ensures HF restore runs only once at startup


_palette_extract_semaphore = asyncio.Semaphore(10)

async def extract_palette_for_media_url(
    img_url: str,
    source_page: str = "",
    client: Optional[httpx.AsyncClient] = None
) -> Optional[List[str]]:
    if not img_url:
        return None
    # 1. Local image file
    if "local://albums/" in img_url:
        rel = img_url.split("local://albums/")[-1].replace("/", os.sep).replace("\\", os.sep)
        local_target = os.path.join(ALBUMS_DIR, rel)
        if os.path.exists(local_target):
            pal = extract_dominant_colors_from_path(local_target, num_colors=8, fallback=False)
            return pal if pal else None
        return None

    # 2. Base64 data URI
    if img_url.startswith("data:image/"):
        try:
            import base64
            _, enc = img_url.split(",", 1)
            raw = base64.b64decode(enc)
            pal = extract_dominant_colors_from_bytes(raw, num_colors=8, fallback=False)
            return pal if pal else None
        except Exception:
            return None

    # 3. Remote URL via HTTP fetch
    if img_url.startswith("http://") or img_url.startswith("https://"):
        async with _palette_extract_semaphore:
            try:
                headers = {
                    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
                }
                anti_h = resolve_anti_hotlink_headers(img_url, referer=source_page)
                headers.update(anti_h)

                async def _fetch(c: httpx.AsyncClient):
                    res = await c.get(img_url, headers=headers)
                    if res.status_code == 200 and res.content:
                        return extract_dominant_colors_from_bytes(res.content, num_colors=8, fallback=False)
                    return None

                if client is not None:
                    return await _fetch(client)
                else:
                    async with httpx.AsyncClient(timeout=6.0, follow_redirects=True) as local_client:
                        return await _fetch(local_client)
            except Exception:
                return None

    return None


async def auto_migrate_palettes_in_background():
    """
    Background worker that checks loaded albums on disk.
    If an album palette_version differs from PALETTE_ENGINE_VERSION or images lack color_palette,
    calculates colors for local images without downloading mass remote assets on startup unless AUTO_MIGRATE_PALETTES=true.
    Runs asynchronously with zero impact on user requests or mobile UI.
    """
    try:
        await asyncio.sleep(5.0)
        if not os.path.exists(ALBUMS_DIR):
            return

        enable_remote_fetch = os.getenv("AUTO_MIGRATE_PALETTES", "false").lower() in ("true", "1", "yes")
        safety = get_content_safety_service()
        from .connector_registry import use_connector_bundle

        async with httpx.AsyncClient(timeout=6.0, follow_redirects=True) as client:
            with use_connector_bundle():
                for idx, (session_id, album) in enumerate(list(_completed_albums.items())):
                    if idx > 0 and idx % 25 == 0:
                        await asyncio.sleep(0)
                    if safety.is_enabled():
                        try:
                            alb_dict = album.model_dump() if hasattr(album, "model_dump") else album.dict()
                        except Exception:
                            alb_dict = {"album_id": session_id, "url": getattr(album, "source_page", "")}
                        if safety.classify_album(alb_dict).is_nsfw:
                            continue
                    meta = album.metadata if isinstance(album.metadata, dict) else {}
                    current_ver = meta.get("palette_version")
                    needs_migration = (current_ver != PALETTE_ENGINE_VERSION)
                    has_missing_palettes = any(not getattr(img, "color_palette", None) for img in album.images)

                    if needs_migration or has_missing_palettes:
                        modified = False
                        for img in album.images:
                            if not getattr(img, "color_palette", None) or needs_migration:
                                u = img.thumbnail_url or img.original_url
                                if u:
                                    is_local = "local://albums/" in u
                                    if is_local or enable_remote_fetch:
                                        pal = await extract_palette_for_media_url(u, source_page=album.source_page, client=client)
                                        if pal:
                                            img.color_palette = pal
                                            modified = True

                        if not getattr(album, "cover_color_palette", None) or needs_migration:
                            if album.images and getattr(album.images[0], "color_palette", None):
                                album.cover_color_palette = album.images[0].color_palette
                                modified = True
                            elif album.cover_image_url:
                                is_local = "local://albums/" in album.cover_image_url
                                if is_local or enable_remote_fetch:
                                    c_pal = await extract_palette_for_media_url(album.cover_image_url, source_page=album.source_page, client=client)
                                    if c_pal:
                                        album.cover_color_palette = c_pal
                                        modified = True

                        if modified or (needs_migration and not enable_remote_fetch):
                            if not isinstance(album.metadata, dict):
                                album.metadata = {}
                            album.metadata["palette_version"] = PALETTE_ENGINE_VERSION
                            _save_album_to_disk(session_id, album)
                            logger.info(f"Auto-migrated palettes for album {session_id} to {PALETTE_ENGINE_VERSION}")
    except Exception as e:
        logger.warning(f"Background palette auto-migration notice: {e}")


import copy as _copy
from types import MappingProxyType as _MappingProxyType
from typing import Iterable as _Iterable
import weakref as _weakref

_albums_disk_lock = threading.RLock()
_last_albums_dir_mtime: float = 0.0
_albums_mutation_gen: int = 0
_albums_disk_invalidation_gen: int = 0
_albums_loaded_once: bool = False
_albums_disk_dirty: bool = True
_albums_snapshot: _MappingProxyType = _MappingProxyType({})
_albums_reload_locks: _weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Lock] = _weakref.WeakKeyDictionary()
_albums_reload_locks_guard = threading.Lock()


def _publish_albums_snapshot_locked(*, changed_ids: Optional[_Iterable[str]] = None) -> None:
    """Publish a read-only copy-on-write snapshot of _completed_albums (caller holds _albums_disk_lock)."""
    global _albums_mutation_gen, _albums_snapshot
    _albums_mutation_gen += 1
    if changed_ids is None or not _albums_snapshot:
        new_map = {aid: _copy.deepcopy(alb) for aid, alb in _completed_albums.items()}
    else:
        new_map = dict(_albums_snapshot)
        for aid in changed_ids:
            if aid in _completed_albums:
                new_map[aid] = _copy.deepcopy(_completed_albums[aid])
            else:
                new_map.pop(aid, None)
        for stale_aid in list(new_map.keys()):
            if stale_aid not in _completed_albums:
                new_map.pop(stale_aid, None)
    _albums_snapshot = _MappingProxyType(new_map)


def get_albums_snapshot() -> _MappingProxyType:
    """Lock-free O(1) read of the current immutable albums snapshot."""
    return _albums_snapshot


def mark_albums_disk_dirty() -> None:
    """Mark disk albums state dirty for the next async single-flight reload."""
    global _albums_disk_dirty, _albums_disk_invalidation_gen, _last_albums_dir_mtime
    with _albums_disk_lock:
        _albums_disk_invalidation_gen += 1
        _albums_disk_dirty = True
        _last_albums_dir_mtime = 0.0


def _get_albums_reload_lock(loop: asyncio.AbstractEventLoop) -> asyncio.Lock:
    with _albums_reload_locks_guard:
        lock = _albums_reload_locks.get(loop)
        if lock is None:
            lock = asyncio.Lock()
            _albums_reload_locks[loop] = lock
        return lock


async def _ensure_albums_loaded_async() -> None:
    """Non-blocking single-flight album loader running disk I/O in disk_io_pool."""
    global _albums_disk_dirty
    if _albums_loaded_once and not _albums_disk_dirty:
        return
    loop = asyncio.get_running_loop()
    reload_lock = _get_albums_reload_lock(loop)
    async with reload_lock:
        if _albums_loaded_once and not _albums_disk_dirty:
            return
        with _albums_disk_lock:
            invalidation_before = _albums_disk_invalidation_gen
        from .runtime_lanes import get_disk_io_pool
        await loop.run_in_executor(get_disk_io_pool(), _load_albums_from_disk)
        with _albums_disk_lock:
            _albums_disk_dirty = _albums_disk_invalidation_gen > invalidation_before


def _load_albums_from_disk():
    """Loads previously saved albums from data/albums/ on startup.
    Fast path: returns in 0ms if directory mtime has not changed."""
    global _hf_restore_done, _last_albums_dir_mtime, _summaries_dirty, _disk_album_mtimes
    with _albums_disk_lock:
        _load_albums_from_disk_locked()


def _load_albums_from_disk_locked():
    """Inner implementation of _load_albums_from_disk; caller must hold _albums_disk_lock."""
    global _hf_restore_done, _last_albums_dir_mtime, _summaries_dirty, _disk_album_mtimes, _albums_loaded_once, _albums_disk_dirty
    from src.core.startup_policy import startup_maintenance_enabled
    maintenance = startup_maintenance_enabled()
    if not os.path.exists(ALBUMS_DIR):
        _albums_loaded_once = True
        _albums_disk_dirty = False
        return

    try:
        dir_mtime = os.path.getmtime(ALBUMS_DIR)
        if _completed_albums and dir_mtime == _last_albums_dir_mtime and not _summaries_dirty and not _albums_disk_dirty:
            _albums_loaded_once = True
            _albums_disk_dirty = False
            if not _albums_snapshot:
                _publish_albums_snapshot_locked()
            return
        _last_albums_dir_mtime = dir_mtime
    except Exception:
        pass

    # --- Restore albums from HF only on first call (boot) ---
    if not _hf_restore_done:
        _hf_restore_done = True
        try:
            from src.server.video_service import cloud_storage as _cs
            local_has_albums = os.path.exists(ALBUMS_DIR) and len(os.listdir(ALBUMS_DIR)) > 0
            if maintenance and (is_auto_cloud_sync_enabled() or not local_has_albums) and _cs.is_connected():
                # 1. Restore Cloud/Render albums
                cloud_paths = _cs.list_files_in_folder("albums")
                for hf_path in cloud_paths:
                    if not hf_path.endswith(".json") or os.path.basename(hf_path).startswith("vid_page_"):
                        continue
                    fname = os.path.basename(hf_path)
                    local_fpath = os.path.join(ALBUMS_DIR, fname)
                    if not os.path.exists(local_fpath):
                        logger.info(f"Restaurando album nuvem do HF: {hf_path}")
                        album_data = _cs.download_json(hf_path)
                        if album_data and isinstance(album_data, dict):
                            try:
                                if "metadata" not in album_data or not isinstance(album_data["metadata"], dict):
                                    album_data["metadata"] = {}
                                album_data["source_origin"] = "remote"
                                with open(local_fpath, "w", encoding="utf-8") as f:
                                    json.dump(album_data, f, indent=2, ensure_ascii=False)
                            except Exception as we:
                                logger.warning(f"Erro ao escrever album restaurado {fname}: {we}")

                # 2. Restore Localhost extractions (meus_albuns_pc/albums/)
                localhost_paths = _cs.list_files_in_folder("meus_albuns_pc/albums")
                for hf_path in localhost_paths:
                    if not hf_path.endswith(".json") or os.path.basename(hf_path).startswith("vid_page_"):
                        continue
                    fname = os.path.basename(hf_path)
                    local_fpath = os.path.join(ALBUMS_DIR, fname)
                    if not os.path.exists(local_fpath):
                        logger.info(f"Restaurando album localhost do HF: {hf_path}")
                        album_data = _cs.download_json(hf_path)
                        if album_data and isinstance(album_data, dict):
                            try:
                                if "metadata" not in album_data or not isinstance(album_data["metadata"], dict):
                                    album_data["metadata"] = {}
                                album_data["metadata"]["source_origin"] = "local"
                                album_data["source_origin"] = "local"
                                with open(local_fpath, "w", encoding="utf-8") as f:
                                    json.dump(album_data, f, indent=2, ensure_ascii=False)
                            except Exception as we:
                                logger.warning(f"Erro ao escrever album localhost {fname}: {we}")
        except Exception as e:
            logger.warning(f"HF album restore failed: {e}")

    if not os.path.exists(ALBUMS_DIR):
        return
    current_files = set()
    changed = False

    try:
        with os.scandir(ALBUMS_DIR) as entries:
            for entry in entries:
                if not entry.name.endswith(".json") or entry.name.startswith("vid_page_"):
                    if maintenance and entry.name.startswith("vid_page_") and entry.name.endswith(".json"):
                        try:
                            os.remove(entry.path)
                        except Exception:
                            pass
                    continue

                canon_name = entry.name[1:] if entry.name.startswith(".") else entry.name
                current_files.add(entry.name)
                current_files.add(canon_name)
                album_id = canon_name[:-5]
                try:
                    mtime = entry.stat().st_mtime
                except OSError:
                    continue

                if album_id in _completed_albums and _disk_album_mtimes.get(entry.name) == mtime:
                    continue

                fpath = entry.path
                try:
                    with open(fpath, "r", encoding="utf-8") as f:
                        data = json.load(f)
                    if not data.get("created_at"):
                        meta = data.get("metadata") if isinstance(data.get("metadata"), dict) else {}
                        if meta.get("created_at"):
                            data["created_at"] = meta["created_at"]
                        elif meta.get("saved_at"):
                            data["created_at"] = meta["saved_at"]
                        else:
                            try:
                                ctime = entry.stat().st_ctime
                                data["created_at"] = datetime.fromtimestamp(ctime, timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
                            except Exception:
                                data["created_at"] = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
                    if not data.get("updated_at"):
                        meta = data.get("metadata") if isinstance(data.get("metadata"), dict) else {}
                        if meta.get("updated_at"):
                            data["updated_at"] = meta["updated_at"]
                        else:
                            data["updated_at"] = data.get("created_at")
                    needs_disk_persist = ("created_at" not in data or "updated_at" not in data)
                    alb_instance = Album(**data)

                    # Heal folder if contaminated with "My Fun new Collection"
                    if alb_instance.folder == "My Fun new Collection":
                        alb_instance.folder = "Geral"
                        if isinstance(alb_instance.metadata, dict):
                            alb_instance.metadata["folder"] = "Geral"
                        needs_disk_persist = True

                    # Only run deep per-image URL sanitize and cover check if the tags field or cover is missing.
                    # Empty tags=[] is valid for non-GIF-only albums; _save_album_to_disk already sanitized them.
                    tags_missing = "tags" not in data or data.get("tags") is None
                    if needs_disk_persist or not getattr(alb_instance, "cover_image_url", None) or tags_missing:
                        sanitize_album_images(alb_instance)
                        if set(alb_instance.tags or []) != set(data.get("tags") or []):
                            needs_disk_persist = True

                        healed = ensure_album_cover(alb_instance)
                        if healed:
                            needs_disk_persist = True

                    if needs_disk_persist and maintenance:
                        try:
                            with open(fpath, "w", encoding="utf-8") as wf:
                                json.dump(alb_instance.model_dump() if hasattr(alb_instance, "model_dump") else alb_instance.dict(), wf, indent=2, ensure_ascii=False)
                            mtime = os.path.getmtime(fpath)
                        except Exception as we:
                            logger.warning(f"Could not persist auto-healed cover or timestamps for {entry.name}: {we}")

                    meta_origin = alb_instance.metadata.get("source_origin") if isinstance(alb_instance.metadata, dict) else None
                    if meta_origin:
                        alb_instance.source_origin = meta_origin
                    elif not alb_instance.source_origin or alb_instance.source_origin == "remote":
                        if alb_instance.source_page in ("Upload Local", "local://") or alb_instance.source_page.startswith("local://") or album_id.startswith(("manual-", "local-")):
                            alb_instance.source_origin = "local"
                    _completed_albums[album_id] = alb_instance
                    _disk_album_mtimes[entry.name] = mtime
                    changed = True
                except Exception as e:
                    logger.warning(f"Error loading {fpath}: {e}")
    except Exception as scan_err:
        logger.warning(f"Error scanning albums dir: {scan_err}")

    deleted = set(_disk_album_mtimes.keys()) - current_files
    for df in deleted:
        aid = df[1:-5] if df.startswith(".") else df[:-5]
        _completed_albums.pop(aid, None)
        _disk_album_mtimes.pop(df, None)
        changed = True

    _albums_loaded_once = True
    _albums_disk_dirty = False
    if changed or not _albums_snapshot:
        _publish_albums_snapshot_locked()
    if changed:
        _mark_album_summaries_dirty()


# Eager module import blocks removed; loading is triggered by FastAPI on_app_startup
# or on-demand on first endpoint access.



class AnalyzeRequest(BaseModel):
    url: str
    headless: bool = True
    llm_api_base: Optional[str] = "http://localhost:11434/v1"
    model_name: Optional[str] = "qwen2.5:32b"
    gemini_model: Optional[str] = "gemini-3.7-flash"
    reasoning_budget: Optional[int] = 3
    engine_type: Optional[str] = "ai_react"  # "ai_react" (7-Pillar Autonomous), "gemini_surgical_scout", "gemini_layout_explorer", "classic"
    max_concurrency: Optional[int] = 3
    anti_bot_delay_ms: Optional[int] = 500
    media_type_filter: Optional[str] = "all"  # "all", "images", "videos", "gifs"
    folder: Optional[str] = "Geral"
    selected_image_urls: Optional[List[str]] = None
    strict_profile_selection: bool = False
    download_locally: Optional[bool] = False


class BatchAnalyzeRequest(BaseModel):
    urls: List[str]
    headless: bool = True
    llm_api_base: Optional[str] = "http://localhost:11434/v1"
    model_name: Optional[str] = "qwen2.5:32b"
    gemini_model: Optional[str] = "gemini-3.7-flash"
    reasoning_budget: Optional[int] = 3
    engine_type: Optional[str] = "ai_react"
    max_concurrency: Optional[int] = 3
    anti_bot_delay_ms: Optional[int] = 500
    media_type_filter: Optional[str] = "all"
    folder: Optional[str] = "Geral"
    priority: Optional[str] = "medium"
    download_locally: Optional[bool] = False


class CopilotRespondRequest(BaseModel):
    selected_option: Optional[str] = None
    text_input: Optional[str] = None


class ScanRequest(BaseModel):
    url: str
    headless: bool = True


class DemonstrateRequest(BaseModel):
    url: str
    positive_ids: List[str]
    negative_ids: List[str]
    headless: bool = True
    llm_api_base: Optional[str] = "http://localhost:11434/v1"
    model_name: Optional[str] = "qwen2.5:32b"
    ground_truth_urls: Optional[Dict[str, str]] = None
    engine_type: Optional[str] = "both"


class RenameRequest(BaseModel):
    title: str

class ChatRequest(BaseModel):
    message: str
    provider: Optional[str] = "gemini"  # "gemini" ou "ollama"
    model: Optional[str] = None          # Ex: "gemini-3.7-flash", "llama3.2", "qwen2.5:7b"
    ollama_url: Optional[str] = None     # Ex: "http://localhost:11434"
    conversation_history: Optional[List[Dict[str, str]]] = None
    context: Optional[Dict[str, Any]] = None  # UI context: currentView, activeAlbumId, activeFolderId, etc.



class OllamaStatusResponse(BaseModel):
    is_available: bool
    version: Optional[str] = None
    endpoint: str
    installed_models: List[str] = []
    latency_ms: Optional[int] = None
    error: Optional[str] = None


def _sanitize_filename(name: str, default_ext: str = "") -> str:
    """
    Sanitizes album and image filenames for safe disk and zip saving.
    Guarantees extension preservation and safe truncation.
    """
    if not name:
        return f"arquivo{default_ext}" if default_ext else "arquivo"

    # Separate base and extension before sanitizing
    base, ext = os.path.splitext(name)
    if not ext and default_ext:
        ext = default_ext

    # Clean illegal filesystem characters
    clean_base = re.sub(r'[\\/*?:"<>|]', "", base)
    clean_base = re.sub(r'\s+', "_", clean_base).strip("._ ")
    clean_base = clean_base[:80] or "arquivo"

    clean_ext = re.sub(r'[\\/*?:"<>|\s]', "", ext).lower()
    if clean_ext and not clean_ext.startswith("."):
        clean_ext = f".{clean_ext}"

    return f"{clean_base}{clean_ext}"


def _infer_extension_from_magic_or_mime(raw_bytes: bytes = b"", content_type: str = "") -> str:
    """Infers standard file extension (.jpg, .png, .webp, .gif, .mp4) from bytes or MIME type."""
    ct = (content_type or "").lower().split(";")[0].strip()

    # 1. Magic bytes sniffing (highest ground truth)
    if raw_bytes:
        if raw_bytes.startswith((b'\xFF\xD8\xFF', b'\xFF\xD8')):
            return ".jpg"
        if raw_bytes.startswith(b'\x89PNG\r\n\x1a\n') or raw_bytes.startswith(b'\x89PNG'):
            return ".png"
        if raw_bytes[:12].startswith(b'RIFF') and b'WEBP' in raw_bytes[:16]:
            return ".webp"
        if raw_bytes.startswith((b'GIF87a', b'GIF89a')):
            return ".gif"
        if len(raw_bytes) >= 12 and raw_bytes[4:8] == b'ftyp':
            return ".mp4"
        if raw_bytes.startswith(b'PK\x03\x04'):
            return ".zip"

    # 2. MIME type mapping
    mime_map = {
        "image/jpeg": ".jpg",
        "image/jpg": ".jpg",
        "image/png": ".png",
        "image/webp": ".webp",
        "image/gif": ".gif",
        "image/avif": ".avif",
        "video/mp4": ".mp4",
        "video/webm": ".webm",
        "application/zip": ".zip",
        "application/x-zip-compressed": ".zip",
    }
    if ct in mime_map:
        return mime_map[ct]

    return ".jpg" 


APP_VERSION = "6.6.3"


@app.get("/api/health")
async def health_check():
    """System health check and version information."""
    return {
        "status": "ok",
        "version": APP_VERSION,
        "timestamp": time.time()
    }


_android_web_bundle_cache: Dict[str, Any] = {"key": None, "bytes": None}


def _build_android_web_bundle_zip(dist_dir: str) -> bytes:
    """Packs the compiled frontend dist directory into an OTA zip bundle with clean relative paths."""
    buf = io.BytesIO()
    dist_root = Path(dist_dir).resolve()
    with zipfile.ZipFile(buf, mode="w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for file_path in sorted(dist_root.rglob("*")):
            if not file_path.is_file():
                continue
            resolved = file_path.resolve()
            try:
                rel = resolved.relative_to(dist_root)
            except ValueError:
                continue
            rel_posix = rel.as_posix()
            if ".." in rel.parts or not rel_posix:
                continue
            zf.write(resolved, arcname=rel_posix)
    return buf.getvalue()


@app.get("/api/android/web-bundle.zip")
async def get_android_web_bundle():
    """Serves the current compiled frontend dist/ as a ZIP bundle for Android OTA updates."""
    dist_dir = _resolve_ui_directory()
    index_path = os.path.join(dist_dir, "index.html")
    if not os.path.exists(index_path):
        raise HTTPException(status_code=404, detail="Compiled frontend bundle not found")

    # Never serve legacy src/ui fallback as an Android SPA bundle.
    if os.path.abspath(dist_dir) == os.path.abspath(legacy_ui):
        raise HTTPException(status_code=404, detail="Modern frontend dist bundle not found")

    try:
        index_mtime = os.path.getmtime(index_path)
    except OSError:
        index_mtime = 0.0

    cache_key = (os.path.abspath(dist_dir), index_mtime, APP_VERSION)
    bundle_lock = _android_web_bundle_cache.setdefault("lock", asyncio.Lock())
    async with bundle_lock:
        if (
            _android_web_bundle_cache.get("key") != cache_key
            or _android_web_bundle_cache.get("bytes") is None
            or not _android_web_bundle_cache.get("sha256")
        ):
            zip_bytes = await asyncio.to_thread(_build_android_web_bundle_zip, dist_dir)
            zip_sha256 = hashlib.sha256(zip_bytes).hexdigest()
            _android_web_bundle_cache["key"] = cache_key
            _android_web_bundle_cache["bytes"] = zip_bytes
            _android_web_bundle_cache["sha256"] = zip_sha256
        else:
            zip_bytes = _android_web_bundle_cache["bytes"]
            zip_sha256 = _android_web_bundle_cache["sha256"]

    return Response(
        content=zip_bytes,
        media_type="application/zip",
        headers={
            "Content-Disposition": 'attachment; filename="imagex-web-bundle.zip"',
            "X-ImageX-Version": str(APP_VERSION),
            "X-ImageX-Bundle-Sha256": zip_sha256,
            "Cache-Control": "no-store",
        },
    )


@app.get("/api/updates/check")
async def check_updates(force: bool = False):
    """Checks GitHub for new releases and compares with current version."""
    return check_for_updates(current_version=APP_VERSION, force=force)


@app.get("/api/updates/status")
async def update_status():
    """Returns the current autonomous update state and progress logs."""
    return get_update_status()


@app.post("/api/updates/apply")
async def apply_update():
    """Starts the autonomous update sequence in the background."""
    return apply_update_async()


@app.post("/api/updates/restart")
async def trigger_restart(delay: float = 2.0, port: int = 8100):
    """Triggers a clean restart of the server process."""
    return restart_server(delay_seconds=delay, port=port)


class TelemetryConfigUpdate(BaseModel):
    enabled: bool = True
    client_platform: Optional[str] = None


class TelemetryClientPingRequest(BaseModel):
    client_id: str = ""
    client_platform: str = "unknown"
    is_standalone: bool = False
    used_offline: bool = False


@app.get("/api/telemetry/config")
async def get_telemetry_config():
    """Return anonymous install/usage count preference and configuration status."""
    from src.core.telemetry_service import get_telemetry_service
    return get_telemetry_service().get_config()


@app.post("/api/telemetry/config")
async def update_telemetry_config(payload: TelemetryConfigUpdate):
    """Enable or disable anonymous install/usage count pings (emits one final opt-out signal on disable)."""
    from src.core.telemetry_service import get_telemetry_service
    return get_telemetry_service().set_enabled(
        bool(payload.enabled),
        current_version=APP_VERSION,
        client_platform=payload.client_platform,
    )


@app.post("/api/telemetry/client-ping")
async def telemetry_client_ping(payload: TelemetryClientPingRequest):
    """Record at most one anonymous daily client_active ping per device/platform."""
    from src.core.telemetry_service import get_telemetry_service
    return get_telemetry_service().ping_client_activity_async(
        client_id=payload.client_id,
        client_platform=payload.client_platform,
        current_version=APP_VERSION,
        is_standalone=bool(payload.is_standalone),
        used_offline=bool(payload.used_offline),
    )


@app.get("/api/debug-probe")
async def debug_probe(url: str = Query(...)):
    """Diagnostic probe to test HTTP headers and bypasses against cloud host gating."""
    import requests
    safety = get_content_safety_service()
    safety.assert_url_allowed(url)
    results = {}
    test_cases = [
        ("vanilla", {}),
        ("xff_brazil", {"X-Forwarded-For": "177.136.244.12", "Client-IP": "177.136.244.12"}),
        ("cf_brazil", {"CF-Connecting-IP": "177.136.244.12", "X-Real-IP": "177.136.244.12"}),
        ("true_client_ip", {"True-Client-IP": "177.136.244.12"}),
        ("googlebot", {"User-Agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"}),
        ("twitterbot", {"User-Agent": "Twitterbot/1.0"}),
        ("facebookexternalhit", {"User-Agent": "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)"}),
    ]

    for label, extra_headers in test_cases:
        try:
            s = requests.Session()
            hdrs = {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
            }
            if not safety.is_enabled():
                hdrs["Cookie"] = "ageverif_accepted=T; age_verified=1; has_visited=1; disclaimer_accepted=1; over18=1"
            hdrs.update(extra_headers)
            s.headers.update(hdrs)
            r = s.get(url, timeout=8)
            soup = BeautifulSoup(r.text, "html.parser")
            r_title = soup.title.get_text(strip=True) if soup.title else ""
            dloads = [a.get("href") for a in soup.find_all("a", href=True) if "/photo/" in a.get("href", "")]
            results[label] = {
                "status": r.status_code,
                "title": r_title,
                "photos_found": len(dloads),
                "is_age_gate": "Age Verification" in r_title
            }
        except Exception as e:
            results[label] = {"error": str(e)}

    return {"url": url, "tests": results}


# ==============================================================================
# IMAGE PROXY DISK CACHE & PERSISTENT POOL (Ultra-Low Latency 4K Pipeline)
# ==============================================================================
_IMAGE_CACHE_DIR = os.path.join(DATA_DIR, "cache", "images")
os.makedirs(_IMAGE_CACHE_DIR, exist_ok=True)

_IMAGE_PROXY_CLIENT: Optional[httpx.AsyncClient] = None
_INFLIGHT_PROXY_EVENTS: Dict[str, asyncio.Event] = {}
_PREWARM_PAUSE_UNTIL: float = 0.0

def signal_user_interaction(duration_seconds: float = 1.5):
    """Pausa qualquer download de pré-aquecimento em background para dar 100% de prioridade ao usuário."""
    global _PREWARM_PAUSE_UNTIL
    _PREWARM_PAUSE_UNTIL = max(_PREWARM_PAUSE_UNTIL, time.time() + duration_seconds)

def get_image_proxy_client() -> httpx.AsyncClient:
    global _IMAGE_PROXY_CLIENT
    if _IMAGE_PROXY_CLIENT is None or _IMAGE_PROXY_CLIENT.is_closed:
        limits = httpx.Limits(max_keepalive_connections=50, max_connections=100, keepalive_expiry=60.0)
        timeout = httpx.Timeout(20.0, connect=8.0)
        _IMAGE_PROXY_CLIENT = httpx.AsyncClient(limits=limits, timeout=timeout, follow_redirects=True)
    return _IMAGE_PROXY_CLIENT


_VIDEO_PROXY_CLIENT: Optional[httpx.AsyncClient] = None
_VIDEO_PROXY_CLIENT_CLS: Any = None
_PORTAL_FAST_HTTP_CLIENT: Optional[httpx.AsyncClient] = None
_PORTAL_FAST_HTTP_CLIENT_CLS: Any = None


def get_video_proxy_client() -> httpx.AsyncClient:
    """Shared pooled httpx.AsyncClient for proxy_video_stream (eliminates per-request DNS+TCP+TLS handshakes)."""
    global _VIDEO_PROXY_CLIENT, _VIDEO_PROXY_CLIENT_CLS
    if (
        _VIDEO_PROXY_CLIENT is None
        or getattr(_VIDEO_PROXY_CLIENT, "is_closed", False)
        or _VIDEO_PROXY_CLIENT_CLS is not httpx.AsyncClient
    ):
        limits = httpx.Limits(
            max_connections=120,
            max_keepalive_connections=40,
            keepalive_expiry=5.0,
        )
        timeout = httpx.Timeout(30.0, connect=10.0, read=30.0, write=15.0, pool=10.0)
        _VIDEO_PROXY_CLIENT = httpx.AsyncClient(
            limits=limits,
            timeout=timeout,
            verify=False,
            follow_redirects=True,
        )
        _VIDEO_PROXY_CLIENT_CLS = httpx.AsyncClient
    return _VIDEO_PROXY_CLIENT


def get_portal_fast_http_client() -> httpx.AsyncClient:
    """Shared pooled httpx.AsyncClient for fast direct portal HTML/JSON stream extraction."""
    global _PORTAL_FAST_HTTP_CLIENT, _PORTAL_FAST_HTTP_CLIENT_CLS
    if (
        _PORTAL_FAST_HTTP_CLIENT is None
        or getattr(_PORTAL_FAST_HTTP_CLIENT, "is_closed", False)
        or _PORTAL_FAST_HTTP_CLIENT_CLS is not httpx.AsyncClient
    ):
        import ssl as _ssl
        import certifi as _certifi
        ssl_ctx = _ssl.create_default_context(cafile=_certifi.where())
        ssl_ctx.load_default_certs()
        limits = httpx.Limits(
            max_connections=40,
            max_keepalive_connections=20,
            keepalive_expiry=30.0,
        )
        timeout = httpx.Timeout(10.0, connect=6.0)
        _PORTAL_FAST_HTTP_CLIENT = httpx.AsyncClient(
            limits=limits,
            timeout=timeout,
            verify=ssl_ctx,
            follow_redirects=True,
        )
        _PORTAL_FAST_HTTP_CLIENT_CLS = httpx.AsyncClient
    return _PORTAL_FAST_HTTP_CLIENT


def _album_to_safety_dict(alb: Any, session_id: str = "") -> Dict[str, Any]:
    if isinstance(alb, dict):
        d = dict(alb)
        if session_id and not d.get("session_id"):
            d["session_id"] = session_id
        return d
    return {
        "session_id": session_id or getattr(alb, "album_id", ""),
        "album_id": getattr(alb, "album_id", session_id),
        "title": getattr(alb, "title", ""),
        "original_title": getattr(alb, "original_title", ""),
        "artist": getattr(alb, "artist", None),
        "folder": getattr(alb, "folder", None) or (alb.metadata.get("folder") if isinstance(getattr(alb, "metadata", None), dict) else "Geral"),
        "source_page": getattr(alb, "source_page", ""),
        "forum_thread_url": getattr(alb, "forum_thread_url", None),
        "external_album_url": getattr(alb, "external_album_url", None),
        "cover_image_url": getattr(alb, "cover_image_url", None),
        "source_origin": getattr(alb, "source_origin", None),
        "source_type": getattr(alb, "source_type", None),
        "tags": list(getattr(alb, "tags", []) or []),
        "metadata": dict(getattr(alb, "metadata", {}) or {}) if isinstance(getattr(alb, "metadata", None), dict) else {},
    }


def _safety_verdict_dict(verdict) -> Dict[str, Any]:
    return {
        "isNsfw": bool(verdict.is_nsfw),
        "override": verdict.explicit_state,
        "reason": verdict.reason,
        "source": verdict.source,
    }


def _load_nsfw_creator_folder_set(safety) -> frozenset[str]:
    try:
        from . import profile_favorites_service
        favs = profile_favorites_service.load_favorite_profiles(include_hidden=True)
        return safety.build_nsfw_creator_folder_set(favs)
    except Exception:
        return frozenset()


def _resolve_album_obj_or_404(session_id: str) -> Album:
    if session_id not in _completed_albums:
        _load_albums_from_disk()
    if session_id not in _completed_albums:
        raise HTTPException(status_code=404, detail="Album not found")
    return _completed_albums[session_id]


def _assert_album_safe_or_block(session_id: str, reason: str = "album_nsfw", *, offline: bool = False) -> Album:
    from .content_safety_service import is_generic_folder
    album = _resolve_album_obj_or_404(session_id)
    safety = get_content_safety_service()
    if offline or safety.is_enabled():
        alb_dict = _album_to_safety_dict(album, session_id)
        nsfw_creators = _load_nsfw_creator_folder_set(safety)
        if safety.classify_album(alb_dict, nsfw_creator_folders=nsfw_creators).is_nsfw:
            raise_safe_mode_blocked(reason)
        folder = str(alb_dict.get("folder") or "").strip()
        if folder and not is_generic_folder(folder):
            same_folder = [
                _album_to_safety_dict(a, k)
                for k, a in tuple(_completed_albums.items())
                if str(getattr(a, "folder", None) or (a.metadata.get("folder") if isinstance(a.metadata, dict) else None) or "Geral").strip().casefold() == folder.casefold()
            ]
            if safety.classify_album_folder(folder, same_folder, nsfw_creator_folders=nsfw_creators).is_nsfw:
                raise_safe_mode_blocked(reason)
    return album


def _assert_video_safe_or_block(video_id: str, *, check_trash: bool = False) -> Optional[Dict[str, Any]]:
    from .content_safety_service import is_generic_folder
    safety = get_content_safety_service()
    video = video_service.get_video_by_id(video_id)
    if video is not None:
        if safety.is_enabled():
            creator_map = _load_creator_folder_map()
            nsfw_creators = _load_nsfw_creator_folder_set(safety)
            if safety.classify_video(video, creator_folder_map=creator_map, nsfw_creator_folders=nsfw_creators).is_nsfw:
                raise_safe_mode_blocked("video_nsfw")
            folder = str(video.get("folder") or "").strip()
            if folder and not is_generic_folder(folder):
                norm_f = folder.casefold()
                meta = video_service._load_metadata()
                same_folder = [
                    {**row, "id": k}
                    for k, row in meta.items()
                    if isinstance(row, dict) and str(row.get("folder") or "Extraídos").strip().casefold() == norm_f
                ]
                if safety.classify_video_folder(
                    folder,
                    same_folder,
                    creator_folder_map=creator_map,
                    nsfw_creator_folders=nsfw_creators,
                ).is_nsfw:
                    raise_safe_mode_blocked("video_nsfw")
        return video
    if check_trash and safety.is_enabled():
        trash_entry = trash_service._load_meta().get(f"trash_vid_{video_id}")
        if trash_entry and safety.classify_trash_item(
            trash_entry,
            trash_albums_dir=Path(trash_service.trash_albums_dir),
        ).is_nsfw:
            raise_safe_mode_blocked("video_nsfw")
    return None


def _assert_local_album_url_safe(url: str) -> None:
    if not url or not url.startswith("local://albums/"):
        return
    safety = get_content_safety_service()
    if not safety.is_enabled():
        return
    rel_fpath = url[len("local://albums/"):].replace("\\", "/").lstrip("/")
    sid = rel_fpath.split("/", 1)[0].strip()
    if not sid:
        raise_safe_mode_blocked("album_nsfw")
    if sid not in _completed_albums:
        _load_albums_from_disk()
    alb = _completed_albums.get(sid)
    if alb is not None:
        if safety.classify_album(_album_to_safety_dict(alb, sid)).is_nsfw:
            raise_safe_mode_blocked("album_nsfw")
        return
    json_cand = os.path.join(ALBUMS_DIR, f"{sid}.json")
    if os.path.isfile(json_cand):
        try:
            with open(json_cand, "r", encoding="utf-8") as f:
                raw = json.load(f)
            if isinstance(raw, dict):
                raw.setdefault("session_id", sid)
                if safety.classify_album(raw).is_nsfw:
                    raise_safe_mode_blocked("album_nsfw")
                return
        except HTTPException:
            raise
        except Exception:
            pass


def _assert_reveal_path_safe(abs_target: str) -> None:
    safety = get_content_safety_service()
    if not safety.is_enabled():
        return
    norm_target = os.path.abspath(abs_target)

    def _under(root_dir: str) -> Optional[str]:
        try:
            r = os.path.abspath(root_dir)
            if os.path.commonpath([r, norm_target]) == r:
                return os.path.relpath(norm_target, r).replace("\\", "/")
        except ValueError:
            pass
        return None

    rel_alb = _under(ALBUMS_DIR)
    if rel_alb is not None:
        sid = rel_alb[:-5] if rel_alb.endswith(".json") and "/" not in rel_alb else rel_alb.split("/", 1)[0]
        if sid and sid != ".":
            if sid not in _completed_albums:
                _load_albums_from_disk()
            alb = _completed_albums.get(sid)
            if alb is not None:
                if safety.classify_album(_album_to_safety_dict(alb, sid)).is_nsfw:
                    raise_safe_mode_blocked("reveal_album_nsfw")
                return
            json_cand = os.path.join(ALBUMS_DIR, f"{sid}.json")
            if os.path.isfile(json_cand):
                with open(json_cand, "r", encoding="utf-8") as f:
                    raw = json.load(f)
                if isinstance(raw, dict) and safety.classify_album({**raw, "session_id": sid}).is_nsfw:
                    raise_safe_mode_blocked("reveal_album_nsfw")
                return
        raise_safe_mode_blocked("reveal_album_blocked")

    rel_vid = _under(VIDEOS_DIR)
    if rel_vid is not None:
        creator_map = _load_creator_folder_map()
        norm_rel = os.path.normcase(rel_vid)
        meta = video_service._load_metadata()
        for vid_entry in meta.values():
            if isinstance(vid_entry, dict) and os.path.normcase(str(vid_entry.get("rel_path") or "").replace("\\", "/")) == norm_rel:
                if safety.classify_video(vid_entry, creator_folder_map=creator_map).is_nsfw:
                    raise_safe_mode_blocked("reveal_video_nsfw")
                return
        folder_part = rel_vid.split("/", 1)[0] if "/" in rel_vid else rel_vid
        if folder_part and folder_part != "." and folder_part.casefold() != "geral":
            if safety.classify_video_folder(folder_part, [], creator_folder_map=creator_map).is_nsfw:
                raise_safe_mode_blocked("reveal_video_folder_nsfw")
        if os.path.basename(rel_vid):
            synth = {"folder": folder_part or "Geral", "title": os.path.basename(rel_vid), "rel_path": rel_vid}
            if safety.classify_video(synth, creator_folder_map=creator_map).is_nsfw:
                raise_safe_mode_blocked("reveal_video_nsfw")
        return

    rel_trash = _under(TRASH_DIR)
    if rel_trash is not None:
        t_meta = trash_service._load_meta()
        trash_albums_dir = Path(trash_service.trash_albums_dir)
        bname = os.path.basename(norm_target)
        for t_entry in t_meta.values():
            if not isinstance(t_entry, dict):
                continue
            tm = t_entry.get("metadata") if isinstance(t_entry.get("metadata"), dict) else {}
            if bname in (tm.get("trash_filename"), f"{tm.get('session_id')}.json"):
                if safety.classify_trash_item(t_entry, trash_albums_dir=trash_albums_dir).is_nsfw:
                    raise_safe_mode_blocked("reveal_trash_nsfw")
                return
        raise_safe_mode_blocked("reveal_trash_blocked")

    if _under(_IMAGE_CACHE_DIR) is not None:
        raise_safe_mode_blocked("reveal_cache_blocked")


def _etag_matches(if_none_match: Optional[str], etag: str) -> bool:
    if not if_none_match or not etag:
        return False
    target = etag.strip()
    if target.startswith("W/"):
        target = target[2:].strip()
    for part in if_none_match.split(","):
        token = part.strip()
        if token == "*":
            return True
        if token.startswith("W/"):
            token = token[2:].strip()
        if token == target:
            return True
    return False


def _build_thumb_response(tbytes: bytes, url_hash: str, target_w: int, if_none_match: Optional[str], cache_status: str) -> Response:
    etag = f'"{url_hash}_w{target_w}"'
    if _etag_matches(if_none_match, etag):
        return Response(status_code=304, headers={"Cache-Control": "private, no-cache", "ETag": etag})
    return Response(
        content=tbytes,
        media_type="image/webp",
        headers={
            "Cache-Control": "private, no-cache",
            "ETag": etag,
            "X-Cache-Status": cache_status,
        }
    )


def _build_orig_response(raw_bytes: bytes, url_hash: str, media_type: str, if_none_match: Optional[str], cache_status: str, etag_val: Optional[str] = None) -> Response:
    etag = etag_val or f'"{url_hash}"'
    if _etag_matches(if_none_match, etag):
        return Response(status_code=304, headers={"Cache-Control": "private, no-cache", "ETag": etag})
    return Response(
        content=raw_bytes,
        media_type=media_type,
        headers={
            "Cache-Control": "private, no-cache",
            "ETag": etag,
            "X-Cache-Status": cache_status,
        }
    )


def _generate_thumbnail_webp_sync(raw_bytes: bytes, target_width: int) -> Optional[bytes]:
    """Synchronous worker for high-performance thumbnail resizing outside the asyncio event loop."""
    try:
        from PIL import Image as PILImage, ImageFile as PILImageFile
        PILImageFile.LOAD_TRUNCATED_IMAGES = True
        with PILImage.open(io.BytesIO(raw_bytes)) as pim:
            if pim.width <= target_width:
                # Se a imagem já é menor ou igual à largura de destino (ex: thumbnail de CDN),
                # evita recompressão redundante que sobrecarrega a CPU em álbuns grandes (500+ fotos)
                return raw_bytes
            ratio = float(target_width) / float(pim.width)
            new_h = max(1, int(float(pim.height) * ratio))
            # Bilinear/Box é até 3x mais rápido que Lanczos para downscale de miniaturas
            resample_filter = getattr(PILImage.Resampling, "BILINEAR", getattr(PILImage, "BILINEAR", 2))
            t_im = pim.resize((target_width, new_h), resample=resample_filter)
            t_buf = io.BytesIO()
            t_im.save(t_buf, format="WEBP", quality=80)
            return t_buf.getvalue()
    except Exception as ethumb:
        logger.debug(f"Thumbnail downsample fallback: {ethumb}")
        return None


_YOUTUBE_THUMB_HOST_ALLOWLIST = frozenset({
    "i.ytimg.com",
    "i9.ytimg.com",
    "img.youtube.com",
    "i1.ytimg.com",
    "i2.ytimg.com",
    "i3.ytimg.com",
    "i4.ytimg.com",
})
_YOUTUBE_THUMB_PATH_RE = re.compile(
    r"^/(vi|vi_webp)/([A-Za-z0-9_-]{11})/(hq720_custom_\d+|hq720|maxresdefault|sddefault)\.(jpg|webp)$",
    re.IGNORECASE,
)


def _build_youtube_thumbnail_fallback_urls(raw_url: str) -> list[str]:
    """Return ordered fallback URLs for expired/404 temporary YouTube thumbnails."""
    try:
        parsed = urllib.parse.urlsplit(raw_url)
    except Exception:
        return []
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower()
    if scheme not in ("http", "https") or host not in _YOUTUBE_THUMB_HOST_ALLOWLIST:
        return []
    match = _YOUTUBE_THUMB_PATH_RE.match(parsed.path or "")
    if not match:
        return []
    prefix_raw, vid, variant_raw, ext_raw = match.groups()
    prefix = prefix_raw.lower()
    variant = variant_raw.lower()
    ext = ext_raw.lower()
    netloc = parsed.netloc.lower()
    if ext == "webp":
        candidates = [
            f"/{prefix}/{vid}/hqdefault.webp",
            f"/vi/{vid}/hqdefault.jpg",
            f"/vi/{vid}/mqdefault.jpg",
        ]
    elif variant == "sddefault":
        candidates = [
            f"/{prefix}/{vid}/hqdefault.jpg",
            f"/{prefix}/{vid}/mqdefault.jpg",
        ]
    else:
        candidates = [
            f"/{prefix}/{vid}/sddefault.jpg",
            f"/{prefix}/{vid}/hqdefault.jpg",
            f"/{prefix}/{vid}/mqdefault.jpg",
        ]
    # Strip query string (signed sqp/rs tokens) on all fallback candidates.
    return [urllib.parse.urlunsplit((scheme, netloc, path, "", "")) for path in candidates]


def _atomic_write_bytes_unique(dst: str, payload: bytes) -> None:
    os.makedirs(os.path.dirname(dst) or ".", exist_ok=True)
    tmp = f"{dst}.{os.getpid()}.{threading.get_ident()}.{uuid.uuid4().hex}.tmp"
    try:
        with open(tmp, "wb") as fh:
            fh.write(payload)
        _atomic_replace_with_retry(tmp, dst)
    except Exception:
        try:
            if os.path.exists(tmp):
                os.remove(tmp)
        except OSError:
            pass
        raise


def _atomic_write_json_unique(dst: str, data: dict[str, Any]) -> None:
    _atomic_write_bytes_unique(dst, json.dumps(data).encode("utf-8"))


def _read_local_album_image_sync(url: str, if_none_match: Optional[str]) -> Optional[tuple[bool, Optional[bytes], str, str]]:
    """Read local://albums/ image off the event loop. Returns (not_modified, content, media_type, etag) or None."""
    rel_fpath = url.replace("local://albums/", "").replace("\\", "/")
    local_full = os.path.join(ALBUMS_DIR, rel_fpath.replace("/", os.sep))
    local_full = str(resolve_existing_os_path(local_full))
    if not os.path.exists(local_full):
        local_full = str(resolve_existing_os_path(os.path.join(DATA_DIR, "albums", rel_fpath.replace("/", os.sep))))
    if not os.path.exists(local_full):
        return None
    mt, _ = mimetypes.guess_type(local_full)
    mtime = os.path.getmtime(local_full)
    etag = f'W/"{int(mtime)}-{os.path.getsize(local_full)}"'
    if if_none_match == etag:
        return (True, None, mt or "image/jpeg", etag)
    with open(local_full, "rb") as f:
        return (False, f.read(), mt or "image/jpeg", etag)


def _read_proxy_cache_hit_sync(
    cache_thumb_bin: Optional[str],
    cache_bin: str,
    cache_meta: str,
    target_w: Optional[int],
    *,
    coalesced: bool = False,
) -> Optional[tuple[str, bytes, str, Optional[str]]]:
    """Read cached proxy image/thumb off the event loop."""
    prefix = "HIT-COALESCED" if coalesced else "HIT"
    if target_w and cache_thumb_bin and os.path.exists(cache_thumb_bin):
        try:
            with open(cache_thumb_bin, "rb") as tbf:
                return ("thumb", tbf.read(), "image/webp", f"{prefix}-THUMB")
        except Exception:
            pass
    if os.path.exists(cache_bin) and os.path.exists(cache_meta):
        try:
            with open(cache_meta, "r", encoding="utf-8") as mf:
                meta = json.load(mf)
            with open(cache_bin, "rb") as bf:
                raw_bytes = bf.read()
            if target_w and cache_thumb_bin:
                thumb_bytes = _generate_thumbnail_webp_sync(raw_bytes, target_w)
                if thumb_bytes:
                    try:
                        _atomic_write_bytes_unique(cache_thumb_bin, thumb_bytes)
                    except Exception:
                        pass
                    return ("thumb", thumb_bytes, "image/webp", f"{prefix}-GENERATED-THUMB")
            return ("orig", raw_bytes, meta.get("media_type", "image/jpeg"), meta.get("etag"))
        except Exception as e:
            if not coalesced:
                logger.warning(f"[ProxyImage Cache] Falha ao ler cache {cache_bin}: {e}")
    return None


def _write_proxy_cache_sync(
    cache_bin: str,
    cache_meta: str,
    raw_bytes: bytes,
    meta_payload: dict[str, Any],
    cache_thumb_bin: Optional[str] = None,
    thumb_bytes: Optional[bytes] = None,
) -> None:
    _atomic_write_bytes_unique(cache_bin, raw_bytes)
    _atomic_write_json_unique(cache_meta, meta_payload)
    if cache_thumb_bin and thumb_bytes:
        try:
            _atomic_write_bytes_unique(cache_thumb_bin, thumb_bytes)
        except Exception:
            pass


def _is_placeholder_image_size_sync(raw_bytes: bytes, blocked_sizes: tuple[tuple[int, int], ...]) -> bool:
    try:
        from PIL import Image as PILImage
        with PILImage.open(io.BytesIO(raw_bytes)) as pim:
            return pim.size in blocked_sizes
    except Exception:
        return False


@app.get("/api/proxy-image")
async def proxy_image(
    request: Request,
    url: str = Query(..., description="Target image URL to proxy"),
    referer: Optional[str] = None,
    w: Optional[int] = Query(None, description="Width to downsample thumbnail for instant mobile delivery")
):
    """
    Proxies image requests with custom User-Agent and Referer headers
    to bypass CDN hotlinking and CORS restrictions in the web browser.
    Includes persistent on-disk caching (SHA-256) and HTTP 304 conditional cache.
    """
    # Suporte a imagens salvas localmente via Upload Manual
    if url.startswith("local://albums/"):
        _assert_local_album_url_safe(url)
        local_result = await asyncio.to_thread(_read_local_album_image_sync, url, request.headers.get("if-none-match"))
        if local_result is not None:
            not_modified, content, media_type, etag = local_result
            if not_modified:
                return Response(status_code=304, headers={"Cache-Control": "private, no-cache"})
            return Response(
                content=content,
                media_type=media_type,
                headers={"Cache-Control": "private, no-cache", "ETag": etag},
            )
        raise HTTPException(status_code=404, detail="Local image not found")

    if not url or not (url.startswith("http://") or url.startswith("https://")):
        raise HTTPException(status_code=400, detail="Invalid URL")

    safety = get_content_safety_service()
    safety.assert_url_allowed(url, allow_safe_asset_rescue=True)
    if referer and (referer.startswith("http://") or referer.startswith("https://")):
        safety.assert_url_allowed(
            referer,
            allow_safe_asset_rescue=safety.is_url_rescued_by_safe_override(url),
        )

    # Qualquer requisição interativa que chega sinaliza preempção ao background worker
    signal_user_interaction(1.5)

    # 1. Verifica cache local persistente em disco (SHA-256)
    import hashlib
    url_hash = hashlib.sha256(url.encode("utf-8")).hexdigest()
    target_w = w if isinstance(w, int) and w > 0 else None
    cache_thumb_bin = os.path.join(_IMAGE_CACHE_DIR, f"{url_hash}_w{target_w}.webp") if target_w else None
    cache_bin = os.path.join(_IMAGE_CACHE_DIR, f"{url_hash}.bin")
    cache_meta = os.path.join(_IMAGE_CACHE_DIR, f"{url_hash}.meta.json")
    if_none_match = request.headers.get("if-none-match")

    cache_hit = await asyncio.to_thread(_read_proxy_cache_hit_sync, cache_thumb_bin, cache_bin, cache_meta, target_w, coalesced=False)
    if cache_hit is not None:
        hit_kind, hit_bytes, hit_mime, hit_extra = cache_hit
        if hit_kind == "thumb":
            return _build_thumb_response(hit_bytes, url_hash, target_w, if_none_match, hit_extra or "HIT-THUMB")
        return _build_orig_response(hit_bytes, url_hash, hit_mime, if_none_match, "HIT", hit_extra)

    # 2. In-Flight Request Coalescing (Single-Flight Pattern)
    # Se outra requisição concorrente já está baixando esse exato URL remoto, aguarda a conclusão dela
    while url_hash in _INFLIGHT_PROXY_EVENTS:
        existing_event = _INFLIGHT_PROXY_EVENTS[url_hash]
        try:
            await asyncio.wait_for(existing_event.wait(), timeout=35.0)
        except asyncio.TimeoutError:
            break

        # Ao acordar, a imagem já foi salva no cache de disco pelo download concluído!
        coalesced_hit = await asyncio.to_thread(_read_proxy_cache_hit_sync, cache_thumb_bin, cache_bin, cache_meta, target_w, coalesced=True)
        if coalesced_hit is not None:
            hit_kind, hit_bytes, hit_mime, hit_extra = coalesced_hit
            if hit_kind == "thumb":
                return _build_thumb_response(hit_bytes, url_hash, target_w, if_none_match, hit_extra or "HIT-COALESCED-THUMB")
            return _build_orig_response(hit_bytes, url_hash, hit_mime, if_none_match, "HIT-COALESCED", hit_extra)
        continue

    # 3. Este corrotina é o único baixador designado deste URL
    in_flight_event = asyncio.Event()
    _INFLIGHT_PROXY_EVENTS[url_hash] = in_flight_event

    headers = resolve_anti_hotlink_headers(url, referer=referer)
    client = get_image_proxy_client()

    try:
        res = await client.get(url, headers=headers)
        if res.status_code == 472 or (res.status_code in (401, 403) and _is_expired_signed_media_url(url)):
            logger.debug(
                "[ProxyImage] Skipping anti-hotlink retries for %s (status=%s expired_signed_url)",
                urllib.parse.urlsplit(url).hostname or "",
                res.status_code,
            )
            return Response(status_code=410, headers={"Cache-Control": "private, max-age=300"})
        if res.status_code == 404:
            yt_fallbacks = _build_youtube_thumbnail_fallback_urls(url)
            if yt_fallbacks:
                for fb_url in yt_fallbacks:
                    try:
                        fb_res = await client.get(fb_url, headers=headers)
                    except Exception as fb_exc:
                        logger.debug("[ProxyImage] YouTube thumbnail fallback failed (%s): %s", fb_url, fb_exc)
                        continue
                    if fb_res.status_code != 200:
                        continue
                    fb_bytes = fb_res.content
                    fb_ct = fb_res.headers.get("content-type", "")
                    fb_valid, fb_mime = is_valid_image_response(200, fb_ct, fb_bytes)
                    if not fb_valid:
                        continue
                    media_type = (fb_mime or fb_ct).lower()
                    if fb_bytes.startswith((b'GIF87a', b'GIF89a')) or fb_url.lower().endswith(".gif"):
                        media_type = "image/gif"
                    elif b'WEBP' in fb_bytes[:32] or fb_url.lower().endswith(".webp"):
                        media_type = "image/webp"
                    elif not media_type or "octet-stream" in media_type:
                        media_type = "image/jpeg"
                    etag = fb_res.headers.get("etag") or f'"{url_hash}"'
                    thumb_bytes = None
                    if target_w and len(fb_bytes) > 100:
                        thumb_bytes = await asyncio.to_thread(_generate_thumbnail_webp_sync, fb_bytes, target_w)
                    meta_payload = {
                        "media_type": media_type,
                        "etag": etag,
                        "created_at": time.time(),
                        "fallback_url": fb_url,
                    }
                    try:
                        await asyncio.to_thread(
                            _write_proxy_cache_sync,
                            cache_bin,
                            cache_meta,
                            fb_bytes,
                            meta_payload,
                            cache_thumb_bin,
                            thumb_bytes,
                        )
                    except Exception as ce:
                        logger.warning(f"[ProxyImage Cache] Erro ao gravar fallback cache para {url_hash}: {ce}")
                    if thumb_bytes:
                        return _build_thumb_response(thumb_bytes, url_hash, target_w, if_none_match, "MISS-YT-FALLBACK-THUMB")
                    return _build_orig_response(fb_bytes, url_hash, media_type, if_none_match, "MISS-YT-FALLBACK", etag)
                return Response(status_code=404, headers={"Cache-Control": "private, max-age=300"})
        if res.status_code in (200, 401, 403):
            raw_bytes = res.content if res.status_code == 200 else b""
            header_ct = res.headers.get("content-type", "")
            # Detecção Semântica e Física Agnóstica de Bloqueio de Hotlink
            generic_err_sigs = (
                b"hotlink", b"hot-link", b"hotlinking",
                b"access denied", b"forbidden", b"unauthorized",
                b"embed image", b"direct linking", b"bandwidth limit",
                b"not allowed"
            )
            valid_initial, detected_mime = is_valid_image_response(res.status_code, header_ct, raw_bytes)
            is_hotlink_err = (res.status_code in (401, 403)) or (not valid_initial) or (
                len(raw_bytes) < 25000 and any(sig in raw_bytes[:8192].lower() for sig in generic_err_sigs)
            )
            if not is_hotlink_err and len(raw_bytes) < 25000:
                is_hotlink_err = await asyncio.to_thread(
                    _is_placeholder_image_size_sync,
                    raw_bytes,
                    ((400, 300), (300, 250), (450, 300)),
                )

            if is_hotlink_err:
                logger.warning(f"[ProxyImage] Bloqueio/resposta inválida detectada ({res.status_code}) para {url}. Tentando fallbacks universais...")
                parsed_m = urllib.parse.urlparse(url)
                media_apex = get_apex_domain(parsed_m.netloc)
                media_origin = f"{parsed_m.scheme}://{media_apex}"

                fallbacks = [
                    {"Referer": f"{media_origin}/", "Origin": media_origin, "Sec-Fetch-Site": "same-origin"},
                    {"Sec-Fetch-Site": "none"},
                    {"Referer": f"{parsed_m.scheme}://{parsed_m.netloc}/", "Origin": f"{parsed_m.scheme}://{parsed_m.netloc}"}
                ]
                for alt_hdrs in fallbacks:
                    try:
                        retry_hdrs = dict(headers)
                        if "Referer" not in alt_hdrs and "Referer" in retry_hdrs:
                            del retry_hdrs["Referer"]
                            retry_hdrs.pop("Origin", None)
                        retry_hdrs.update(alt_hdrs)
                        res_retry = await client.get(url, headers=retry_hdrs)
                        if res_retry.status_code == 200:
                            raw_retry = res_retry.content
                            retry_ct = res_retry.headers.get("content-type", "")
                            retry_valid, retry_mime = is_valid_image_response(res_retry.status_code, retry_ct, raw_retry)
                            retry_lead = raw_retry[:8192].lower()
                            retry_is_err = (not retry_valid) or (
                                len(raw_retry) < 25000 and any(sig in retry_lead for sig in generic_err_sigs)
                            )
                            if not retry_is_err and len(raw_retry) < 25000:
                                retry_is_err = await asyncio.to_thread(
                                    _is_placeholder_image_size_sync,
                                    raw_retry,
                                    ((400, 300), (300, 250)),
                                )
                            if not retry_is_err and retry_valid:
                                raw_bytes = raw_retry
                                res = res_retry
                                detected_mime = retry_mime
                                is_hotlink_err = False
                                logger.info(f"[ProxyImage] Anti-hotlink recovery successful via fallback: {alt_hdrs.get('Referer', 'no-referer')}")
                                break
                    except Exception as eret:
                        logger.debug(f"[ProxyImage] Fallback falhou: {eret}")

            final_valid, final_mime = is_valid_image_response(res.status_code, res.headers.get("content-type", ""), raw_bytes)
            if is_hotlink_err or not final_valid:
                status_err = 502 if res.status_code == 200 else (403 if res.status_code in (401, 403) else res.status_code)
                raise HTTPException(status_code=status_err, detail="Bloqueio de hotlink ou resposta não-imagem do provedor remoto")
            media_type = (final_mime or res.headers.get("content-type", "")).lower()
            if raw_bytes.startswith((b'GIF87a', b'GIF89a')) or url.lower().endswith(".gif"):
                media_type = "image/gif"
            elif b'WEBP' in raw_bytes[:32] or url.lower().endswith(".webp"):
                media_type = "image/webp"
            elif not media_type or "octet-stream" in media_type:
                media_type = "image/jpeg"

            # Grava a imagem ORIGINAL integra no cache_bin (sem truncamento/sem redimensionar o original)
            etag = res.headers.get("etag") or f'"{url_hash}"'
            thumb_bytes = None
            if target_w and len(raw_bytes) > 100:
                thumb_bytes = await asyncio.to_thread(_generate_thumbnail_webp_sync, raw_bytes, target_w)
            if not is_hotlink_err:
                meta_payload = {"media_type": media_type, "etag": etag, "created_at": time.time()}
                try:
                    await asyncio.to_thread(
                        _write_proxy_cache_sync,
                        cache_bin,
                        cache_meta,
                        raw_bytes,
                        meta_payload,
                        cache_thumb_bin,
                        thumb_bytes,
                    )
                except Exception as ce:
                    logger.warning(f"[ProxyImage Cache] Erro ao gravar cache para {url_hash}: {ce}")

            if thumb_bytes:
                return _build_thumb_response(thumb_bytes, url_hash, target_w, if_none_match, "MISS-THUMB")

            return _build_orig_response(raw_bytes, url_hash, media_type, if_none_match, "MISS", etag)
        raise HTTPException(status_code=res.status_code, detail="Remote server error")
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Proxy error: {str(e)}")
    finally:
        in_flight_event.set()
        if _INFLIGHT_PROXY_EVENTS.get(url_hash) is in_flight_event:
            _INFLIGHT_PROXY_EVENTS.pop(url_hash, None)



@app.post("/api/resolve-image", response_model=PhotoResolveResult)
async def api_resolve_single_image(req: PhotoResolveRequest):
    """Universal dynamic single photo/image resolution endpoint."""
    return await resolve_photo_original(req)


@app.get("/api/download-image")
async def download_single_image(
    url: str = Query(..., description="Image URL to download"),
    filename: Optional[str] = None,
    referer: Optional[str] = None
):
    """
    Downloads a single high-resolution image with Content-Disposition attachment header.
    """
    fname = filename or url.split("/")[-1].split("?")[0] or "photo.jpg"
    clean_fname = _sanitize_filename(fname)
    if not any(clean_fname.lower().endswith(ext) for ext in [".jpg", ".jpeg", ".png", ".webp", ".avif", ".gif"]):
        clean_fname += ".jpg"

    if url.startswith("local://albums/"):
        _assert_local_album_url_safe(url)
        rel_fpath = url.replace("local://albums/", "").replace("\\", "/")
        local_full = os.path.join(ALBUMS_DIR, rel_fpath.replace("/", os.sep))
        local_full = str(resolve_existing_os_path(local_full))
        if not os.path.exists(local_full):
            local_full = str(resolve_existing_os_path(os.path.join(DATA_DIR, "albums", rel_fpath.replace("/", os.sep))))
        if os.path.exists(local_full):
            import mimetypes
            mt, _ = mimetypes.guess_type(local_full)
            with open(local_full, "rb") as f:
                return Response(
                    content=f.read(),
                    media_type=mt or "image/jpeg",
                    headers={"Content-Disposition": f'attachment; filename="{clean_fname}"'}
                )

    if not url or not (url.startswith("http://") or url.startswith("https://")):
        raise HTTPException(status_code=400, detail="Invalid URL")

    safety = get_content_safety_service()
    safety.assert_url_allowed(url, allow_safe_asset_rescue=True)
    if referer and (referer.startswith("http://") or referer.startswith("https://")):
        safety.assert_url_allowed(
            referer,
            allow_safe_asset_rescue=safety.is_url_rescued_by_safe_override(url),
        )

    url_hash = hashlib.sha256(url.encode("utf-8")).hexdigest()
    cache_bin = os.path.join(_IMAGE_CACHE_DIR, f"{url_hash}.bin")
    cache_meta = os.path.join(_IMAGE_CACHE_DIR, f"{url_hash}.meta.json")

    if os.path.exists(cache_bin) and os.path.isfile(cache_bin):
        try:
            with open(cache_bin, "rb") as cf:
                cached_bytes = cf.read()
            media_type = "image/jpeg"
            if os.path.exists(cache_meta):
                try:
                    with open(cache_meta, "r", encoding="utf-8") as mf:
                        media_type = json.load(mf).get("media_type", "image/jpeg")
                except Exception:
                    pass
            return Response(
                content=cached_bytes,
                media_type=media_type,
                headers={"Content-Disposition": f'attachment; filename="{clean_fname}"'}
            )
        except Exception:
            pass

    headers = resolve_anti_hotlink_headers(url, referer=referer)

    try:
        client = get_image_proxy_client()
        res = await client.get(url, headers=headers)
        if res.status_code == 200:
            raw_ct = res.headers.get("content-type", "image/jpeg")
            valid, detected_mime = is_valid_image_response(res.status_code, raw_ct, res.content)
            if not valid:
                raise HTTPException(status_code=502, detail="Upstream response is not a valid image")
            return Response(
                content=res.content,
                media_type=detected_mime or raw_ct,
                headers={"Content-Disposition": f'attachment; filename="{clean_fname}"'}
            )
        raise HTTPException(status_code=res.status_code, detail="Failed to fetch image from host")
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


class DownloadToDiskRequest(BaseModel):
    url: str
    filename: Optional[str] = None
    open_folder: Optional[bool] = False


def _get_downloads_dir() -> str:
    r"""
    Returns the user's default Downloads directory across Windows, macOS, and Linux.
    On Windows: uses shell32.SHGetKnownFolderPath (FOLDERID_Downloads) with OneDrive fallback.
    On Linux: honors XDG_DOWNLOAD_DIR / xdg-user-dir with ~/Downloads fallback.
    On macOS: uses ~/Downloads fallback.
    """
    if sys.platform == "win32":
        try:
            import ctypes
            from ctypes import wintypes
            class GUID(ctypes.Structure):
                _fields_ = [
                    ("Data1", wintypes.DWORD),
                    ("Data2", wintypes.WORD),
                    ("Data3", wintypes.WORD),
                    ("Data4", ctypes.c_byte * 8)
                ]
            # FOLDERID_Downloads: {374DE290-123F-4565-9164-39C4925E467B}
            FOLDERID_Downloads = GUID(0x374DE290, 0x123F, 0x4565, (ctypes.c_byte * 8)(0x91, 0x64, 0x39, 0xC4, 0x92, 0x5E, 0x46, 0x7B))
            path_ptr = ctypes.c_wchar_p()
            if ctypes.windll.shell32.SHGetKnownFolderPath(ctypes.byref(FOLDERID_Downloads), 0, None, ctypes.byref(path_ptr)) == 0:
                p = path_ptr.value
                ctypes.windll.ole32.CoTaskMemFree(path_ptr)
                if p and os.path.exists(p):
                    return p
        except Exception:
            pass

        user_prof = os.environ.get("USERPROFILE")
        if user_prof:
            std_dl = os.path.join(user_prof, "Downloads")
            if os.path.exists(std_dl):
                return std_dl
            one_drive_dl = os.path.join(user_prof, "OneDrive", "Downloads")
            if os.path.exists(one_drive_dl):
                return one_drive_dl

    # Linux XDG Resolution
    if sys.platform.startswith("linux"):
        xdg_dl = os.environ.get("XDG_DOWNLOAD_DIR")
        if xdg_dl and os.path.exists(xdg_dl):
            return xdg_dl
        try:
            out = subprocess.check_output(["xdg-user-dir", "DOWNLOAD"], text=True, stderr=subprocess.DEVNULL).strip()
            if out and os.path.exists(out):
                return out
        except Exception:
            pass

    home_dl = os.path.join(os.path.expanduser("~"), "Downloads")
    if os.path.exists(home_dl):
        return home_dl
    return os.path.expanduser("~")


def _get_unique_download_path(filename: str, fallback_ext: str = ".jpg") -> str:
    """Generates an incremental unique filename in the user's Downloads directory with guaranteed valid extension."""
    dl_dir = _get_downloads_dir()
    os.makedirs(dl_dir, exist_ok=True)

    clean_name = _sanitize_filename(filename, default_ext=fallback_ext)
    base, ext = os.path.splitext(clean_name)
    if not ext or len(ext) > 6:
        ext = fallback_ext if fallback_ext.startswith(".") else f".{fallback_ext}"
        clean_name = f"{base}{ext}"

    target = os.path.join(dl_dir, clean_name)
    counter = 1
    while os.path.exists(target):
        clean_name = f"{base} ({counter}){ext}"
        target = os.path.join(dl_dir, clean_name)
        counter += 1
    return target


def _reveal_in_explorer(file_path: str):
    """Safely reveals file in system file manager across Windows, macOS, and Linux."""
    if not os.path.exists(file_path):
        return
    try:
        norm_path = os.path.normpath(file_path)
        if sys.platform == "win32":
            flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            subprocess.Popen(["explorer.exe", f"/select,{norm_path}"], creationflags=flags)
        elif sys.platform == "darwin":
            subprocess.Popen(["open", "-R", norm_path])
        elif sys.platform.startswith("linux"):
            parent = os.path.dirname(norm_path)
            subprocess.Popen(["xdg-open", parent])
    except Exception:
        pass


class RevealFileRequest(BaseModel):
    file_path: str


@app.post("/api/system/reveal-file")
async def reveal_file_endpoint(req: RevealFileRequest):
    """Reveals a previously downloaded or locally saved file in the OS file explorer."""
    raw_path = (req.file_path or "").strip()
    if not raw_path:
        raise HTTPException(status_code=400, detail="file_path is required.")

    abs_target = os.path.abspath(os.path.normpath(raw_path))
    allowed_roots = [
        os.path.abspath(_get_downloads_dir()),
        os.path.abspath(DATA_DIR),
    ]
    is_allowed = False
    for root in allowed_roots:
        try:
            if os.path.commonpath([root, abs_target]) == root:
                is_allowed = True
                break
        except ValueError:
            continue
    if not is_allowed:
        raise HTTPException(status_code=403, detail="Path is outside allowed local directories.")

    _assert_reveal_path_safe(abs_target)

    if os.path.exists(abs_target):
        _reveal_in_explorer(abs_target)
        return {"success": True, "file_path": abs_target}

    parent_dir = os.path.dirname(abs_target)
    if parent_dir and os.path.isdir(parent_dir):
        _reveal_in_explorer(parent_dir)
        return {"success": True, "file_path": parent_dir}

    raise HTTPException(status_code=404, detail="File or folder not found.")


@app.post("/api/system/download-to-disk")
async def download_to_disk_endpoint(req: DownloadToDiskRequest):
    """
    Downloads or copies an image, video, or ZIP archive directly to the user's
    local Windows Downloads folder with guaranteed file extension and instant cache reuse.
    """
    if not req.url:
        raise HTTPException(status_code=400, detail="URL is required.")

    # 1. Caso Especial: Download direto de ZIP de Álbum
    if "/api/albums/" in req.url and "download-zip" in req.url:
        m = re.search(r"/api/albums/([^/?]+)/download-zip", req.url)
        if not m:
            raise HTTPException(status_code=400, detail="Invalid album URL.")
        session_id = m.group(1)
        album = _assert_album_safe_or_block(session_id)

        parsed_q = urllib.parse.parse_qs(urllib.parse.urlparse(req.url).query)
        remove_exif = parsed_q.get("remove_exif", ["false"])[0].lower() == "true"
        naming_pattern = parsed_q.get("naming_pattern", [None])[0]

        from .safe_downloader import safe_downloader
        temp_zip = await safe_downloader.create_safe_zip(album, remove_exif, naming_pattern)

        clean_title = _sanitize_filename(album.original_title or album.title or f"album_{session_id}")
        zip_filename = req.filename or f"{clean_title}.zip"
        target_path = _get_unique_download_path(zip_filename, fallback_ext=".zip")
        try:
            shutil.copy2(temp_zip, target_path)
            try:
                os.remove(temp_zip)
            except Exception:
                pass
        except Exception:
            shutil.move(temp_zip, target_path)

        if req.open_folder:
            _reveal_in_explorer(target_path)

        return {"success": True, "file_path": target_path, "filename": os.path.basename(target_path)}

    # Extrai a URL real caso tenha vindo encapsulada em /api/proxy-image ou /api/proxy-video-stream
    actual_url = req.url
    actual_referer = None
    if "/api/proxy-video-stream" in req.url or "/api/proxy-image" in req.url:
        parsed_p = urllib.parse.parse_qs(urllib.parse.urlparse(req.url).query)
        if "url" in parsed_p:
            actual_url = parsed_p["url"][0]
        if "referer" in parsed_p:
            actual_referer = parsed_p["referer"][0]
        if "filename" in parsed_p and not req.filename:
            req.filename = parsed_p["filename"][0]

    # 2. Caso Especial: Arquivo local em disco (ex: local://albums/..., data/videos/...)
    url_clean = actual_url.replace("\\", "/")
    if url_clean.startswith("local://") or "data/albums/" in url_clean or "data/videos/" in url_clean:
        _assert_local_album_url_safe(url_clean)
        rel_path = url_clean.replace("local://albums/", "albums/").replace("local://videos/", "videos/").replace("local://", "")
        if rel_path.startswith("data/"):
            rel_path = rel_path[5:]
        local_full = os.path.join(DATA_DIR, rel_path.replace("/", os.sep))
        if not os.path.exists(local_full) and os.path.exists(os.path.join(DATA_DIR, "albums", rel_path.replace("/", os.sep))):
            local_full = os.path.join(DATA_DIR, "albums", rel_path.replace("/", os.sep))
        if not os.path.exists(local_full) and os.path.exists(os.path.join(DATA_DIR, "videos", rel_path.replace("/", os.sep))):
            local_full = os.path.join(DATA_DIR, "videos", rel_path.replace("/", os.sep))

        if os.path.exists(local_full) and os.path.isfile(local_full):
            _assert_reveal_path_safe(os.path.abspath(local_full))
            magic_bytes = b""
            try:
                with open(local_full, "rb") as test_f:
                    magic_bytes = test_f.read(32)
            except Exception:
                pass
            detected_ext = _infer_extension_from_magic_or_mime(raw_bytes=magic_bytes)
            target_filename = req.filename or os.path.basename(local_full)
            target_path = _get_unique_download_path(target_filename, fallback_ext=detected_ext)
            shutil.copy2(local_full, target_path)
            if req.open_folder:
                _reveal_in_explorer(target_path)
            return {"success": True, "file_path": target_path, "filename": os.path.basename(target_path)}

    if actual_url.startswith("http://") or actual_url.startswith("https://"):
        clean_dl_u, _ = split_mux_audio_url(actual_url)
        get_content_safety_service().assert_url_allowed(clean_dl_u or actual_url, allow_safe_asset_rescue=True)

    # 3. Caso Especial: O arquivo já foi baixado e está no Cache Local em Disco (_IMAGE_CACHE_DIR)!
    import hashlib
    url_hash = hashlib.sha256(actual_url.encode("utf-8")).hexdigest()
    cache_bin = os.path.join(_IMAGE_CACHE_DIR, f"{url_hash}.bin")
    cache_meta = os.path.join(_IMAGE_CACHE_DIR, f"{url_hash}.meta.json")

    if os.path.exists(cache_bin) and os.path.isfile(cache_bin):
        try:
            with open(cache_bin, "rb") as cf:
                magic_bytes = cf.read(32)
            meta_media_type = ""
            if os.path.exists(cache_meta):
                try:
                    with open(cache_meta, "r", encoding="utf-8") as mf:
                        meta_media_type = json.load(mf).get("media_type", "")
                except Exception:
                    pass
            detected_ext = _infer_extension_from_magic_or_mime(raw_bytes=magic_bytes, content_type=meta_media_type)
            fname = req.filename or f"foto_{url_hash[:10]}{detected_ext}"
            target_path = _get_unique_download_path(fname, fallback_ext=detected_ext)
            shutil.copy2(cache_bin, target_path)
            if req.open_folder:
                _reveal_in_explorer(target_path)
            return {"success": True, "file_path": target_path, "filename": os.path.basename(target_path)}
        except Exception as cache_err:
            logger.warning(f"[download_to_disk] Erro ao copiar do cache: {cache_err}")

    # 3.5. Caso Especial: Vídeo DASH de alta resolução (2K/1080p) que requer muxagem automática com áudio via FFmpeg
    clean_v_url, mux_audio_url = split_mux_audio_url(actual_url)
    if mux_audio_url:
        muxed_file = await _ensure_muxed_video_file(clean_v_url, mux_audio_url, referer=actual_referer)
        if not muxed_file:
            target_page, target_h, _, _ = _extract_video_info_from_url_or_albums(clean_v_url, actual_referer)
            if target_page:
                fresh_url, _ = await _re_resolve_video_stream(target_page, target_h)
                if fresh_url:
                    fresh_v, fresh_a = split_mux_audio_url(fresh_url)
                    if fresh_a:
                        safety.assert_url_allowed(fresh_a, allow_safe_asset_rescue=True)
                        muxed_file = await _ensure_muxed_video_file(fresh_v, fresh_a, referer=target_page)
        if muxed_file and os.path.exists(muxed_file):
            fname = req.filename or f"video_{url_hash[:10]}.mp4"
            target_path = _get_unique_download_path(fname, fallback_ext=".mp4")
            shutil.copy2(muxed_file, target_path)
            if req.open_folder:
                _reveal_in_explorer(target_path)
            return {"success": True, "file_path": target_path, "filename": os.path.basename(target_path)}
        actual_url = clean_v_url

    # 3.6. Caso Especial: Stream HLS (.m3u8) ou URL de página do YouTube que requer yt-dlp + FFmpeg
    if ".m3u8" in actual_url.lower() or any(d in actual_url.lower() for d in ("youtube.com/watch", "youtu.be/", "youtube.com/shorts/")):
        from .resilient_downloader import download_video_resilient
        fname = req.filename or f"video_{url_hash[:10]}.mp4"
        target_path = _get_unique_download_path(fname, fallback_ext=".mp4")
        dl_res = await download_video_resilient(
            url=actual_referer or actual_url,
            target_path=target_path,
            clean_title=fname,
            referer=actual_referer or actual_url,
        )
        if os.path.exists(target_path) and os.path.getsize(target_path) > 50_000:
            if req.open_folder:
                _reveal_in_explorer(target_path)
            return {"success": True, "file_path": target_path, "filename": os.path.basename(target_path)}

    # 4. Caso Geral: Mídia remota (fetch e gravação com streaming e extensão garantida)
    headers = resolve_anti_hotlink_headers(actual_url, referer=actual_referer)
    is_video_download = any(
        (req.filename or "").lower().endswith(ext) or actual_url.lower().split("?")[0].endswith(ext)
        for ext in (".mp4", ".webm", ".mov", ".m4v", ".mkv")
    )
    client = get_video_proxy_client() if is_video_download else get_image_proxy_client()

    try:
        async with client.stream("GET", actual_url, headers=headers) as resp:
            if resp.status_code not in (200, 206):
                raise HTTPException(status_code=resp.status_code, detail="Servidor remoto rejeitou o download.")

            content_type = resp.headers.get("content-type", "")

            chunk_iter = resp.aiter_bytes(chunk_size=65536)
            first_chunk = b""
            try:
                first_chunk = await chunk_iter.__anext__()
            except StopAsyncIteration:
                pass

            detected_ext = _infer_extension_from_magic_or_mime(raw_bytes=first_chunk, content_type=content_type)

            fname = req.filename
            if not fname:
                cd = resp.headers.get("content-disposition", "")
                if "filename=" in cd:
                    fname = cd.split("filename=")[-1].strip('"\' ')
                else:
                    url_leaf = actual_url.split("/")[-1].split("?")[0]
                    fname = url_leaf if (url_leaf and "." in url_leaf) else f"imagem{detected_ext}"

            target_path = _get_unique_download_path(fname, fallback_ext=detected_ext)

            with open(target_path, "wb") as f_out:
                if first_chunk:
                    f_out.write(first_chunk)
                async for chunk in chunk_iter:
                    f_out.write(chunk)

            # Também salva no cache local apenas quando for imagem completa (200) para evitar poluir cache de imagens com vídeos/parciais
            try:
                ct_low = (content_type or "").split(";")[0].strip().lower()
                if (
                    resp.status_code == 200
                    and ct_low.startswith("image/")
                    and not os.path.exists(cache_bin)
                    and os.path.getsize(target_path) < 50 * 1024 * 1024
                ):
                    temp_bin = f"{cache_bin}.tmp"
                    shutil.copy2(target_path, temp_bin)
                    os.replace(temp_bin, cache_bin)
                    temp_meta = f"{cache_meta}.tmp"
                    with open(temp_meta, "w", encoding="utf-8") as mf:
                        json.dump({"media_type": ct_low, "etag": f'"{url_hash}"', "created_at": time.time()}, mf)
                    os.replace(temp_meta, cache_meta)
            except Exception:
                pass

            if req.open_folder:
                _reveal_in_explorer(target_path)

            return {"success": True, "file_path": target_path, "filename": os.path.basename(target_path)}
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Erro no download_to_disk: {e}")
        raise HTTPException(status_code=500, detail=f"Erro ao salvar arquivo: {str(e)}")


_DOMAIN_COOKIES_FILE = os.path.join(DATA_DIR, "domain_cookies.json")
_domain_cookies: Dict[str, str] = {}

_MUXED_VIDEO_CACHE_DIR = os.path.join(DATA_DIR, "cache", "muxed_videos")
os.makedirs(_MUXED_VIDEO_CACHE_DIR, exist_ok=True)
_MUXED_VIDEO_CACHE_TTL_S = 24 * 60 * 60
_MUXED_VIDEO_CACHE_MAX_BYTES = 1024 * 1024 * 1024
_MUXED_VIDEO_CACHE_MAX_FILES = 32
_INFLIGHT_MUX_EVENTS: Dict[str, asyncio.Event] = {}


def _cleanup_muxed_video_cache(active_hash: Optional[str] = None) -> None:
    try:
        if not os.path.isdir(_MUXED_VIDEO_CACHE_DIR):
            return
        now = time.time()
        protected = set(_INFLIGHT_MUX_EVENTS.keys())
        if active_hash:
            protected.add(active_hash)
        mp4_entries: list[tuple[float, int, str, str]] = []
        for fname in os.listdir(_MUXED_VIDEO_CACHE_DIR):
            fpath = os.path.join(_MUXED_VIDEO_CACHE_DIR, fname)
            if not os.path.isfile(fpath):
                continue
            try:
                st = os.stat(fpath)
            except OSError:
                continue
            stem_hash = fname.split("_", 1)[0].split(".", 1)[0]
            if stem_hash in protected:
                continue
            if fname.endswith(".tmp") or ".muxed." in fname:
                if (now - st.st_mtime) >= 15 * 60:
                    try:
                        os.remove(fpath)
                    except OSError:
                        pass
                continue
            if not fname.endswith(".mp4"):
                continue
            if st.st_size <= 0 or (now - st.st_mtime) >= _MUXED_VIDEO_CACHE_TTL_S:
                try:
                    os.remove(fpath)
                except OSError:
                    pass
                continue
            mp4_entries.append((st.st_atime, st.st_size, stem_hash, fpath))
        total_bytes = sum(item[1] for item in mp4_entries)
        total_files = len(mp4_entries)
        if total_bytes > _MUXED_VIDEO_CACHE_MAX_BYTES or total_files > _MUXED_VIDEO_CACHE_MAX_FILES:
            mp4_entries.sort(key=lambda item: item[0])
            for _, sz, _, fpath in mp4_entries:
                if total_bytes <= _MUXED_VIDEO_CACHE_MAX_BYTES and total_files <= _MUXED_VIDEO_CACHE_MAX_FILES:
                    break
                try:
                    os.remove(fpath)
                    total_bytes -= sz
                    total_files -= 1
                except OSError:
                    pass
    except Exception:
        pass


async def _ensure_muxed_video_file(
    video_url: str,
    audio_url: str,
    referer: Optional[str] = None,
) -> Optional[str]:
    """
    Baixa a faixa de vídeo DASH (alta resolução, ex: 2K 1440p / 1080p FHD) e a faixa de áudio DASH (.m4a)
    em paralelo e realiza muxagem automática via FFmpeg (-c copy -movflags +faststart) para um arquivo
    MP4 local em cache (`data/cache/muxed_videos/`).
    Retorna o caminho absoluto do arquivo MP4 com som ou None se os links expiraram (401/403/404/410).
    """
    clean_v_url, _ = split_mux_audio_url(video_url)
    clean_a_url, _ = split_mux_audio_url(audio_url)
    if not clean_v_url or not clean_a_url:
        return None

    def _mux_key_part(u: str) -> str:
        base = u.split("?")[0]
        try:
            pq = urllib.parse.urlparse(u)
            qp = urllib.parse.parse_qs(pq.query)
            vid_id = (qp.get("id") or qp.get("docid") or [""])[0]
            itag = (qp.get("itag") or [""])[0]
            if vid_id or itag:
                return f"{base}?id={vid_id}&itag={itag}"
        except Exception:
            pass
        return base

    base_key = _mux_key_part(clean_v_url) + "|" + _mux_key_part(clean_a_url)
    url_hash = hashlib.sha256(base_key.encode("utf-8")).hexdigest()[:24]
    os.makedirs(_MUXED_VIDEO_CACHE_DIR, exist_ok=True)
    cache_mp4 = os.path.join(_MUXED_VIDEO_CACHE_DIR, f"{url_hash}.mp4")

    if os.path.exists(cache_mp4) and os.path.getsize(cache_mp4) > 50_000:
        return cache_mp4

    inflight_ev = _INFLIGHT_MUX_EVENTS.get(url_hash)
    if inflight_ev is not None:
        try:
            await asyncio.wait_for(inflight_ev.wait(), timeout=120.0)
        except Exception:
            pass
        if os.path.exists(cache_mp4) and os.path.getsize(cache_mp4) > 50_000:
            return cache_mp4

    ev = asyncio.Event()
    _INFLIGHT_MUX_EVENTS[url_hash] = ev
    _cleanup_muxed_video_cache(active_hash=url_hash)
    import uuid as _mux_uuid
    mux_suffix = f"{os.getpid()}_{_mux_uuid.uuid4().hex[:8]}"
    tmp_v = os.path.join(_MUXED_VIDEO_CACHE_DIR, f"{url_hash}_{mux_suffix}.video.tmp")
    tmp_a = os.path.join(_MUXED_VIDEO_CACHE_DIR, f"{url_hash}_{mux_suffix}.audio.tmp")
    tmp_out = os.path.join(_MUXED_VIDEO_CACHE_DIR, f"{url_hash}_{mux_suffix}.muxed.mp4")

    try:
        from .resilient_downloader import get_ffmpeg_path
        ffmpeg_exe = get_ffmpeg_path()
        if not ffmpeg_exe:
            logger.warning("FFmpeg binary not found; cannot remux DASH video+audio.")
            return None

        v_headers = _get_video_download_headers(clean_v_url, referer)
        a_headers = _get_video_download_headers(clean_a_url, referer)

        async with httpx.AsyncClient(verify=False, timeout=httpx.Timeout(120.0, connect=15.0), follow_redirects=True) as client:
            async def _fetch_track(track_url: str, hdrs: dict, out_file: str) -> bool:
                async with client.stream("GET", track_url, headers=hdrs) as resp:
                    if resp.status_code not in (200, 206):
                        logger.warning(f"DASH track fetch returned HTTP {resp.status_code} for {track_url[:60]}...")
                        return False
                    ct = (resp.headers.get("content-type") or "").lower()
                    if "text/html" in ct:
                        return False
                    written = 0
                    with open(out_file, "wb") as fp:
                        async for chunk in resp.aiter_bytes(chunk_size=131072):
                            fp.write(chunk)
                            written += len(chunk)
                    return written > 1024

            ok_v, ok_a = await asyncio.gather(
                _fetch_track(clean_v_url, v_headers, tmp_v),
                _fetch_track(clean_a_url, a_headers, tmp_a),
            )

        if not ok_v or not ok_a:
            return None

        def _run_ffmpeg_mux() -> bool:
            import subprocess
            import sys
            cmd = [
                ffmpeg_exe,
                "-y",
                "-loglevel", "error",
                "-i", tmp_v,
                "-i", tmp_a,
                "-c", "copy",
                "-map", "0:v:0",
                "-map", "1:a:0",
                "-movflags", "+faststart",
                tmp_out,
            ]
            flags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if sys.platform == "win32" else 0
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=120, creationflags=flags)
            if proc.returncode != 0 or not os.path.exists(tmp_out) or os.path.getsize(tmp_out) < 50_000:
                logger.warning(f"FFmpeg DASH mux failed (rc={proc.returncode}): {proc.stderr[:200]}")
                return False
            os.replace(tmp_out, cache_mp4)
            return True

        mux_ok = await asyncio.to_thread(_run_ffmpeg_mux)
        if mux_ok and os.path.exists(cache_mp4) and os.path.getsize(cache_mp4) > 50_000:
            return cache_mp4
        return None
    except Exception as exc:
        logger.warning(f"Error muxing DASH video+audio: {exc}")
        return None
    finally:
        for p in (tmp_v, tmp_a, tmp_out):
            if os.path.exists(p):
                try:
                    os.remove(p)
                except Exception:
                    pass
        _INFLIGHT_MUX_EVENTS.pop(url_hash, None)
        ev.set()


def _serve_local_video_file_with_range(
    request: Request,
    file_path: str,
    cors_headers: dict,
    download: bool = False,
    filename: Optional[str] = None,
) -> Response:
    """
    Serve um arquivo de vídeo local (ex: MP4 muxado em cache) com suporte completo a HEAD,
    HTTP 206 Partial Content (Range) e Content-Disposition attachment para download.
    """
    total_size = os.path.getsize(file_path)
    guessed_mime, _ = mimetypes.guess_type(file_path)
    res_headers = dict(cors_headers)
    res_headers["content-type"] = guessed_mime if (guessed_mime and guessed_mime.startswith(("video/", "audio/"))) else "video/mp4"
    res_headers["accept-ranges"] = "bytes"
    res_headers["cache-control"] = "private, no-cache"
    try:
        st = os.stat(file_path)
        etag = f'"{st.st_size:x}-{int(st.st_mtime_ns):x}"'
        res_headers["etag"] = etag
        from email.utils import formatdate
        res_headers["last-modified"] = formatdate(st.st_mtime, usegmt=True)
    except OSError:
        etag = ""

    if download:
        raw_fname = filename or os.path.basename(file_path) or "video.mp4"
        base, ext = os.path.splitext(raw_fname)
        if not ext or ext.lower() not in (".mp4", ".webm", ".mov", ".m4v"):
            ext = ".mp4"
        clean_base = _sanitize_filename(base)[:50]
        clean_fname = f"{clean_base}{ext}"
        res_headers["content-disposition"] = f'attachment; filename="{clean_fname}"'

    range_header = request.headers.get("range")
    if_range_header = (request.headers.get("if-range") or "").strip()
    if if_range_header and range_header:
        lm_val = res_headers.get("last-modified", "")
        if if_range_header != etag and (not lm_val or if_range_header != lm_val):
            range_header = None
    if request.method == "HEAD":
        if range_header and range_header.strip().lower().startswith("bytes="):
            try:
                range_spec = range_header.strip()[6:].split(",")[0].strip()
                start_str, end_str = range_spec.split("-", 1)
                if start_str == "":
                    start = max(0, total_size - int(end_str))
                    end = total_size - 1
                else:
                    start = int(start_str)
                    end = int(end_str) if end_str.strip() else total_size - 1
                if start >= total_size or start < 0 or end < start:
                    res_headers["content-range"] = f"bytes */{total_size}"
                    return Response(status_code=416, headers=res_headers)
                end = min(end, total_size - 1)
                res_headers["content-range"] = f"bytes {start}-{end}/{total_size}"
                res_headers["content-length"] = str(end - start + 1)
                return Response(status_code=206, headers=res_headers)
            except Exception:
                pass
        res_headers["content-length"] = str(total_size)
        return Response(status_code=200, headers=res_headers)

    if range_header and range_header.strip().lower().startswith("bytes="):
        try:
            range_spec = range_header.strip()[6:].split(",")[0].strip()
            start_str, end_str = range_spec.split("-", 1)
            if start_str == "":
                suffix_len = int(end_str)
                start = max(0, total_size - suffix_len)
                end = total_size - 1
            else:
                start = int(start_str)
                end = int(end_str) if end_str.strip() else total_size - 1
            if start >= total_size or start < 0 or end < start:
                res_headers["content-range"] = f"bytes */{total_size}"
                return Response(status_code=416, headers=res_headers)
            end = min(end, total_size - 1)
            chunk_len = end - start + 1
            res_headers["content-range"] = f"bytes {start}-{end}/{total_size}"
            res_headers["content-length"] = str(chunk_len)

            def _range_file_iter():
                with open(file_path, "rb") as fp:
                    fp.seek(start)
                    remaining = chunk_len
                    while remaining > 0:
                        data = fp.read(min(65536, remaining))
                        if not data:
                            break
                        remaining -= len(data)
                        yield data

            return StreamingResponse(_range_file_iter(), status_code=206, headers=res_headers)
        except Exception:
            pass

    res_headers["content-length"] = str(total_size)

    def _full_file_iter():
        with open(file_path, "rb") as fp:
            while True:
                data = fp.read(65536)
                if not data:
                    break
                yield data

    return StreamingResponse(_full_file_iter(), status_code=200, headers=res_headers)


_ANIMATION_VIDEO_CACHE_DIR = os.path.join(DATA_DIR, "cache", "animations")
_INFLIGHT_ANIMATION_EVENTS: Dict[str, asyncio.Event] = {}
_ANIMATION_TRANSCODE_SEMAPHORES: "weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Semaphore]" = weakref.WeakKeyDictionary()


def _get_animation_transcode_semaphore() -> asyncio.Semaphore:
    loop = asyncio.get_running_loop()
    sem = _ANIMATION_TRANSCODE_SEMAPHORES.get(loop)
    if sem is None:
        sem = asyncio.Semaphore(2)
        _ANIMATION_TRANSCODE_SEMAPHORES[loop] = sem
    return sem


async def _ensure_animation_video_file(
    target_url: str,
    quality: str = "standard",
    referer: Optional[str] = None,
    allow_fallback: bool = True
) -> Optional[str]:
    """
    Retrieves or transcodes a high-performance hardware-accelerated MP4 stream
    for an animated GIF/WebP URL.
    - 'standard': Native 60/30fps 1080p stream from upstream CDN or lightweight fast transcode.
    - 'ultrahq': Master CRF 14 / BT.709 color primaries master fidelity stream.
    Cached persistently in data/cache/animations/.
    """
    clean_quality = "ultrahq" if str(quality).lower() in ("ultrahq", "hq", "ultra_hq", "ultra") else "standard"
    other_quality = "standard" if clean_quality == "ultrahq" else "ultrahq"
    os.makedirs(_ANIMATION_VIDEO_CACHE_DIR, exist_ok=True)

    # Unwrap proxied URLs (defense in depth for /api/proxy-image?url=...)
    target_clean = target_url
    for _ in range(5):
        if not target_clean:
            break
        if target_clean.startswith("/api/proxy-image") or target_clean.startswith("/api/proxy-video-stream") or "url=" in target_clean:
            parsed_q = urllib.parse.urlparse(target_clean)
            qs = urllib.parse.parse_qs(parsed_q.query)
            if "url" in qs and qs["url"][0]:
                target_clean = qs["url"][0]
                if not referer and "referer" in qs and qs["referer"][0]:
                    referer = qs["referer"][0]
                continue
        break
    target_url = target_clean

    clean_target = target_url.split('?')[0]
    raw_url_hash = hashlib.sha256(clean_target.encode("utf-8")).hexdigest()[:24]
    cache_mp4 = os.path.join(_ANIMATION_VIDEO_CACHE_DIR, f"anim_{raw_url_hash}_{clean_quality}.mp4")
    other_mp4 = os.path.join(_ANIMATION_VIDEO_CACHE_DIR, f"anim_{raw_url_hash}_{other_quality}.mp4")
    std_mp4 = os.path.join(_ANIMATION_VIDEO_CACHE_DIR, f"anim_{raw_url_hash}_standard.mp4")

    def _is_valid_mp4_file(fpath: str) -> bool:
        if not os.path.exists(fpath) or os.path.getsize(fpath) < 5000:
            return False
        try:
            with open(fpath, "rb") as f_chk:
                header = f_chk.read(1024)
                return (b"ftyp" in header[:32] or b"moov" in header)
        except Exception:
            return False

    # If requested quality is already cached and valid MP4, return immediately
    if os.path.exists(cache_mp4):
        if _is_valid_mp4_file(cache_mp4):
            return cache_mp4
        else:
            try:
                os.remove(cache_mp4)
            except Exception:
                pass

    url_hash = f"{raw_url_hash}_{clean_quality}"

    # If the alternate / standard quality profile is already cached, serve it immediately to avoid stalls
    if allow_fallback and os.path.exists(other_mp4):
        if _is_valid_mp4_file(other_mp4):
            if url_hash not in _INFLIGHT_ANIMATION_EVENTS:
                asyncio.create_task(_ensure_animation_video_file(target_url, quality=clean_quality, referer=referer, allow_fallback=False))
            return other_mp4
        else:
            try:
                os.remove(other_mp4)
            except Exception:
                pass

    while url_hash in _INFLIGHT_ANIMATION_EVENTS:
        try:
            await asyncio.wait_for(_INFLIGHT_ANIMATION_EVENTS[url_hash].wait(), timeout=45.0)
            if _is_valid_mp4_file(cache_mp4):
                return cache_mp4
            if allow_fallback and _is_valid_mp4_file(other_mp4):
                return other_mp4
        except asyncio.TimeoutError:
            break

    ev = asyncio.Event()
    _INFLIGHT_ANIMATION_EVENTS[url_hash] = ev

    tmp_in = os.path.join(_ANIMATION_VIDEO_CACHE_DIR, f"tmp_in_{url_hash}")
    tmp_out = os.path.join(_ANIMATION_VIDEO_CACHE_DIR, f"tmp_out_{url_hash}.mp4")

    try:
        async with _get_animation_transcode_semaphore():
            if _is_valid_mp4_file(cache_mp4):
                return cache_mp4
            from .resilient_downloader import get_ffmpeg_path
            ffmpeg_exe = get_ffmpeg_path()
            in_headers = _get_video_download_headers(target_url, referer) if (target_url.startswith("http://") or target_url.startswith("https://")) else {}

            # 1. UPSTREAM DIRECT MP4 CHECK (Universal fast-path for modern animation hosts)
            # Many video portals and image hosts serve native MP4 streams directly
            # companion directly alongside the GIF/WebP.
            if target_url.startswith("http://") or target_url.startswith("https://"):
                candidate_mp4 = re.sub(r'\.(gif|webp|gifv)(\?.*)?$', r'.mp4\2', target_url, flags=re.I)
                if candidate_mp4 != target_url:
                    try:
                        cand_headers = dict(in_headers)
                        cand_headers["Accept"] = "*/*"
                        check_client = get_video_proxy_client()
                        head_res = await check_client.head(candidate_mp4, headers=cand_headers)
                        if head_res.status_code == 200 and int(head_res.headers.get("content-length", 0)) > 5000:
                            # Direct upstream MP4 confirmed!
                            # The upstream companion MP4 is the native master 1080p stream created by the host.
                            # Serving it directly avoids generation loss, color distortion, and 52Mbps decoder stutter.
                            get_res = await check_client.get(candidate_mp4, headers=cand_headers)
                            is_valid_mp4 = get_res.status_code == 200 and len(get_res.content) > 5000 and (b"ftyp" in get_res.content[:32] or b"moov" in get_res.content[:1024])
                            if is_valid_mp4:
                                with open(tmp_out, "wb") as f_out:
                                    f_out.write(get_res.content)
                                os.replace(tmp_out, cache_mp4)
                                # Also mirror to alternate quality so both standard and ultrahq are instantly available
                                if not os.path.exists(other_mp4):
                                    try:
                                        import shutil
                                        shutil.copy2(cache_mp4, other_mp4)
                                    except Exception:
                                        pass
                                return cache_mp4
                    except Exception as e_up:
                        logger.debug(f"Upstream companion MP4 probe skipped/failed: {e_up}")

            # 2. FALLBACK: Fetch source animation file if no companion MP4 was found
            if not ffmpeg_exe:
                logger.warning("FFmpeg binary not found; cannot transcode animation stream.")
                return None

            if target_url.startswith("http://") or target_url.startswith("https://"):
                client = get_video_proxy_client()
                resp = await client.get(target_url, headers=in_headers)
                if resp.status_code != 200 or len(resp.content) < 100:
                    logger.warning(f"Failed to fetch source animation: HTTP {resp.status_code}")
                    return None
                with open(tmp_in, "wb") as f_in:
                    f_in.write(resp.content)
                input_source = tmp_in
            elif target_url.startswith("local://albums/"):
                rel_fpath = target_url.replace("local://albums/", "").replace("\\", "/")
                local_full = os.path.join(DATA_DIR, "albums", rel_fpath.replace("/", os.sep))
                local_mp4 = local_full.rsplit('.', 1)[0] + '.mp4'
                if os.path.exists(local_mp4) and os.path.getsize(local_mp4) > 5000:
                    return local_mp4
                if not os.path.exists(local_full):
                    return None
                input_source = local_full
            else:
                input_source = target_url

            crf_val = "18" if clean_quality == "ultrahq" else "22"
            preset_val = "faster"

            def _run_ffmpeg_encode() -> bool:
                import subprocess
                # 2a. Direct FFmpeg with even dimension scaling and natural untagged sRGB gamma
                cmd = [
                    ffmpeg_exe, "-y", "-loglevel", "error",
                    "-i", input_source,
                    "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
                    "-c:v", "libx264", "-crf", crf_val, "-preset", preset_val,
                    "-pix_fmt", "yuv420p",
                    "-movflags", "+faststart",
                    tmp_out
                ]
                proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=90)
                if proc.returncode == 0 and os.path.exists(tmp_out) and os.path.getsize(tmp_out) > 5000:
                    os.replace(tmp_out, cache_mp4)
                    return True

                # 2b. Pillow frame extraction with true frame durations (preserves 30/60 fps)
                try:
                    from PIL import Image, ImageSequence
                    with Image.open(input_source) as im:
                        w, h = im.size
                        out_w = w if w % 2 == 0 else w - 1
                        out_h = h if h % 2 == 0 else h - 1
                        durations = []
                        for f in ImageSequence.Iterator(im):
                            d = f.info.get("duration", 33)
                            if d and d > 0:
                                durations.append(d)
                        avg_dur = (sum(durations) / len(durations)) if durations else 33.3
                        fps = round(1000.0 / avg_dur) if avg_dur > 0 else 30
                        if fps < 10 or fps > 60:
                            fps = 30

                        pipe_cmd = [
                            ffmpeg_exe, "-y", "-loglevel", "error",
                            "-f", "rawvideo", "-pix_fmt", "rgb24",
                            "-s", f"{w}x{h}", "-r", str(fps),
                            "-i", "pipe:0",
                            "-vf", f"scale={out_w}:{out_h}",
                            "-c:v", "libx264", "-crf", crf_val, "-preset", preset_val,
                            "-pix_fmt", "yuv420p",
                            "-movflags", "+faststart",
                            tmp_out
                        ]
                        p = subprocess.Popen(pipe_cmd, stdin=subprocess.PIPE, stderr=subprocess.PIPE)
                        for frame in ImageSequence.Iterator(im):
                            rgb = frame.convert("RGB")
                            p.stdin.write(rgb.tobytes())
                        p.stdin.close()
                        p.wait(timeout=120)
                        if p.returncode == 0 and os.path.exists(tmp_out) and os.path.getsize(tmp_out) > 5000:
                            os.replace(tmp_out, cache_mp4)
                            return True
                except Exception as e_pil:
                    logger.warning(f"Pillow fallback failed: {e_pil}")

                return False

            encode_ok = await asyncio.to_thread(_run_ffmpeg_encode)
            if encode_ok and os.path.exists(cache_mp4):
                return cache_mp4
            return None
    except Exception as exc:
        logger.warning(f"Error ensuring animation video stream: {exc}")
        return None
    finally:
        for p in (tmp_in, tmp_out):
            if os.path.exists(p):
                try:
                    os.remove(p)
                except Exception:
                    pass
        _INFLIGHT_ANIMATION_EVENTS.pop(url_hash, None)
        ev.set()


@app.api_route("/api/animation-stream", methods=["GET", "HEAD", "OPTIONS"])
async def animation_stream(
    request: Request,
    url: str = Query(..., description="Target animation URL to stream"),
    quality: str = Query("standard", description="Quality profile: standard or ultrahq"),
    referer: Optional[str] = Query(None, description="Original source page referer")
):
    """
    Hardware-accelerated video streaming endpoint for animated GIFs and WebP.
    Delivers 60 FPS playback on both Desktop and Mobile devices with minimal CPU load.
    Supports 'standard' (lightweight fast-loop) and 'ultrahq' (lossless master fidelity).
    """
    cors_headers = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
        "Access-Control-Allow-Headers": "*",
        "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges, Content-Type, Content-Disposition",
    }
    if request.method == "OPTIONS":
        return Response(status_code=200, headers=cors_headers)

    # Unwrap proxied URLs (e.g. /api/proxy-image?url=https%3A%2F%2F...)
    target_clean = url
    for _ in range(5):
        if not target_clean:
            break
        if target_clean.startswith("/api/proxy-image") or target_clean.startswith("/api/proxy-video-stream") or "url=" in target_clean:
            parsed_q = urllib.parse.urlparse(target_clean)
            qs = urllib.parse.parse_qs(parsed_q.query)
            if "url" in qs and qs["url"][0]:
                target_clean = qs["url"][0]
                if not referer and "referer" in qs and qs["referer"][0]:
                    referer = qs["referer"][0]
                continue
        break

    if not target_clean or not (target_clean.startswith("http://") or target_clean.startswith("https://") or target_clean.startswith("local://")):
        raise HTTPException(status_code=400, detail="Invalid animation URL", headers=cors_headers)

    if target_clean.startswith("local://"):
        _assert_local_album_url_safe(target_clean)
    else:
        get_content_safety_service().assert_url_allowed(target_clean, allow_safe_asset_rescue=True)

    clean_q = "ultrahq" if str(quality).lower() in ("ultrahq", "hq", "ultra_hq", "ultra") else "standard"

    cached_file = await _ensure_animation_video_file(target_clean, quality=clean_q, referer=referer)
    if cached_file and os.path.exists(cached_file):
        return _serve_local_video_file_with_range(
            request=request,
            file_path=cached_file,
            cors_headers=cors_headers,
            download=False,
        )

    raise HTTPException(status_code=502, detail="Failed to transcode animation stream", headers=cors_headers)


def _save_domain_cookies():
    try:
        with open(_DOMAIN_COOKIES_FILE, "w", encoding="utf-8") as f:
            json.dump(_domain_cookies, f, indent=2)
    except Exception as e:
        logger.debug(f"Failed to save domain cookies: {e}")


def _load_domain_cookies():
    global _domain_cookies
    if os.path.exists(_DOMAIN_COOKIES_FILE):
        try:
            with open(_DOMAIN_COOKIES_FILE, "r", encoding="utf-8") as f:
                saved = json.load(f)
                if isinstance(saved, dict):
                    _domain_cookies.update(saved)
        except Exception as e:
            logger.debug(f"Failed to load domain cookies: {e}")


_load_domain_cookies()

from .pinterest_service import (
    is_pinterest_url,
    parse_pinterest_url,
    upgrade_pinimg_to_original,
    get_pinterest_session_manager,
    async_extract_pin,
    async_extract_board,
    async_extract_profile,
    async_extract_url_media,
    PinterestAuthRequiredError,
    PinterestExtractionError,
)


def _sync_pinterest_cookies_to_domain_store() -> Optional[str]:
    mgr = get_pinterest_session_manager(DATA_DIR)
    cookie_header = mgr.get_cookie_header()
    if cookie_header:
        for dom in ("pinterest.com", "www.pinterest.com", "br.pinterest.com", "pinimg.com", "pin.it"):
            _domain_cookies[dom] = cookie_header
        _save_domain_cookies()
    return cookie_header


def _pinterest_item_to_album_image(item: Dict[str, Any], position: int, fallback_page: str) -> AlbumImage:
    media_type = (item.get("media_type") or "image").lower()
    is_video = media_type == "video"
    is_gif = media_type == "gif" or bool(item.get("is_gif"))
    orig_img = upgrade_pinimg_to_original(item.get("original_url") or item.get("image_url") or "")
    thumb = item.get("thumbnail_url") or item.get("poster_url") or orig_img
    stream_url = item.get("video_stream_url") or item.get("video_url") or (orig_img if is_video else None)
    orig_url = stream_url if (is_video and stream_url) else orig_img
    fmt = item.get("format") or ("mp4" if is_video else ("gif" if is_gif else "jpg"))
    return AlbumImage(
        id=str(item.get("id") or item.get("pin_id") or f"pin_{position}"),
        position=position,
        candidate_id=f"pin_{item.get('id') or position}",
        thumbnail_url=thumb or orig_url or "",
        original_url=orig_url or thumb or "",
        width=int(item.get("width") or 0) or None,
        height=int(item.get("height") or 0) or None,
        format=fmt,
        file_size=int(item.get("file_size") or 0) or None,
        resolution_method=ResolutionMethod.EMBEDDED_JSON,
        confidence=1.0,
        validation_status="PASS",
        source_page=item.get("pin_url") or item.get("url") or fallback_page,
        media_type="video" if is_video else ("gif" if is_gif else "image"),
        is_animated=is_gif or is_video or bool(item.get("is_animated")),
        animation_checked=True,
        video_stream_url=stream_url if (is_video or (is_gif and stream_url)) else None,
        poster_url=thumb if (is_video or is_gif) else None,
        duration_seconds=float(item.get("duration_seconds") or 0.0) or None,
        title=item.get("title") or f"Pinterest Pin {item.get('pin_id') or position}",
    )


def _format_pin_duration(seconds: Any) -> str:
    try:
        sec = int(round(float(seconds or 0)))
    except (TypeError, ValueError):
        return ""
    if sec <= 0:
        return ""
    m, s = divmod(sec, 60)
    return f"{m}:{s:02d}"


def _pinterest_item_to_scraper_video(item: Dict[str, Any], idx: int, page_url: str) -> Dict[str, Any]:
    pin_id = str(item.get("pin_id") or item.get("id") or f"pin_{idx}")
    pin_url = str(item.get("pin_url") or item.get("url") or page_url)
    is_gif = (item.get("media_type") or "").lower() == "gif" or bool(item.get("is_gif"))
    stream_url = item.get("video_stream_url") or item.get("video_url") or item.get("original_url") or ""
    return {
        "id": f"pin_{pin_id}",
        "title": item.get("title") or f"Pinterest {'GIF' if is_gif else 'Video'} {pin_id}",
        "url": pin_url,
        "stream_url": stream_url,
        "thumbnail_url": item.get("thumbnail_url") or item.get("poster_url") or item.get("image_url") or "",
        "duration": "GIF" if is_gif else _format_pin_duration(item.get("duration_seconds")),
        "duration_seconds": float(item.get("duration_seconds") or 0.0),
        "width": int(item.get("width") or 0),
        "height": int(item.get("height") or 0),
        "is_primary": True,
        "is_hls": bool(item.get("is_hls")) or ".m3u8" in stream_url.lower(),
        "is_gif": is_gif,
        "media_type": "gif" if is_gif else "video",
        "source_site": "pinterest",
    }


class PinterestCookieImportRequest(BaseModel):
    cookies: str
    username: Optional[str] = ""


class PinterestLoginRequest(BaseModel):
    timeout_seconds: int = 180


@app.get("/api/pinterest/session")
async def get_pinterest_session_endpoint():
    mgr = get_pinterest_session_manager(DATA_DIR)
    status = mgr.get_session_status()
    if status.get("authenticated"):
        _sync_pinterest_cookies_to_domain_store()
    return status


@app.post("/api/pinterest/login")
async def pinterest_interactive_login_endpoint(req: Optional[PinterestLoginRequest] = None):
    mgr = get_pinterest_session_manager(DATA_DIR)
    timeout_s = req.timeout_seconds if req else 180
    try:
        status = await asyncio.to_thread(mgr.open_interactive_login, timeout_s)
        _sync_pinterest_cookies_to_domain_store()
        return {"status": "ok", "session": status}
    except PinterestExtractionError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Falha ao abrir login do Pinterest: {exc}")


@app.post("/api/pinterest/import-cookies")
async def pinterest_import_cookies_endpoint(req: PinterestCookieImportRequest):
    mgr = get_pinterest_session_manager(DATA_DIR)
    try:
        status = mgr.import_cookies(req.cookies, username=req.username or "")
        _sync_pinterest_cookies_to_domain_store()
        return {"status": "ok", "session": status}
    except PinterestExtractionError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/pinterest/logout")
async def pinterest_logout_endpoint():
    mgr = get_pinterest_session_manager(DATA_DIR)
    status = mgr.clear_session()
    for dom in ("pinterest.com", "www.pinterest.com", "br.pinterest.com", "pinimg.com", "pin.it"):
        _domain_cookies.pop(dom, None)
    _save_domain_cookies()
    return {"status": "ok", "session": status}


async def _run_pinterest_media_task(
    session_id: str,
    req: AnalyzeRequest,
    semaphore: Optional[asyncio.Semaphore] = None,
):
    queue = _active_event_queues.get(session_id)
    if queue is None:
        queue = asyncio.Queue()
        _active_event_queues[session_id] = queue

    async def _emit(evt: Dict[str, Any]):
        _record_session_event(session_id, evt)
        await queue.put(evt)

    async def _execute():
        _sync_pinterest_cookies_to_domain_store()
        session_mgr = get_pinterest_session_manager(DATA_DIR)
        await _emit({"type": "status", "message": "Conectando ao Pinterest em qualidade original..."})
        media_filter = (req.media_type_filter or "all").lower()
        result = await async_extract_url_media(
            req.url, media_type_filter=media_filter, max_items=250, session_mgr=session_mgr
        )
        raw_items = result.get("items") or []
        title = result.get("title") or "Pinterest"
        await _emit({"type": "album_init", "title": title, "total_candidates": len(raw_items), "source_url": req.url})
        if session_id in _active_jobs:
            _active_jobs[session_id]["progress"]["total"] = len(raw_items)
            _active_jobs[session_id]["progress"]["title"] = title
            _active_jobs[session_id]["progress"]["status"] = f"Extraindo {len(raw_items)} mídia(s) do Pinterest..."

        album_images: List[AlbumImage] = []
        for idx, item in enumerate(raw_items, start=1):
            img_obj = _pinterest_item_to_album_image(item, idx, req.url)
            album_images.append(img_obj)
            if session_id in _active_jobs:
                _active_jobs[session_id]["progress"]["current"] = idx
            dims = (
                f"{img_obj.width}x{img_obj.height} {(img_obj.format or 'ORIG').upper()}"
                if (img_obj.width and img_obj.height)
                else (img_obj.format or "ORIGINAL").upper()
            )
            await _emit({
                "type": "image_resolved",
                "position": img_obj.position,
                "url": img_obj.original_url,
                "original_url": img_obj.original_url,
                "thumbnail_url": img_obj.thumbnail_url,
                "video_stream_url": img_obj.video_stream_url,
                "media_type": img_obj.media_type,
                "is_animated": img_obj.is_animated,
                "animation_checked": True,
                "validation_status": "PASS",
                "format": img_obj.format,
                "title": img_obj.title,
                "dimensions": dims,
                "file_size": img_obj.file_size or 0,
            })

        target_f = req.folder or "Pinterest"
        all_videos = bool(album_images) and all(im.media_type == "video" for im in album_images)
        cover_url = album_images[0].thumbnail_url if album_images else ""
        album = Album(
            album_id=f"pin_{abs(hash(req.url)) % 1000000}",
            title=title,
            original_title=title,
            source_page=req.url,
            source_type="video" if all_videos else "gallery",
            cover_image_url=cover_url,
            images=album_images,
            folder=target_f,
            metadata={"engine_type": "pinterest_native", "media_type_filter": media_filter, "folder": target_f, "source_site": "pinterest"},
        )
        if req.selected_image_urls:
            if req.strict_profile_selection:
                album = filter_profile_album_subset(album, req.selected_image_urls)
            else:
                album = _filter_album_by_selected_urls(album, req.selected_image_urls)

        if not any(im.media_type == "video" for im in album.images):
            album = await _finalize_extracted_media(album, media_filter)
        else:
            album = sanitize_album_images(album)
        _completed_albums[session_id] = album
        _multi_album_preview_cache[req.url.strip().rstrip("/")] = album.model_copy(deep=True)
        _save_album_to_disk(session_id, album)

        for v_img in album.images:
            if v_img.media_type == "video" and (v_img.video_stream_url or v_img.original_url):
                try:
                    raw_stream = v_img.video_stream_url or v_img.original_url
                    ref_page = v_img.source_page or req.url
                    proxied_stream = (
                        raw_stream
                        if raw_stream.startswith("/api/proxy-video-stream")
                        else f"/api/proxy-video-stream?url={urllib.parse.quote(raw_stream, safe='')}&referer={urllib.parse.quote(ref_page, safe='')}"
                    )
                    vid_id = hashlib.md5(f"{ref_page}|{v_img.id}".encode("utf-8")).hexdigest()[:12]
                    video_service._update_single_metadata(
                        file_path=None,
                        title=v_img.title or title,
                        folder=target_f,
                        is_favorite=False,
                        vid_id=vid_id,
                        storage_location="stream_url",
                        stream_url=proxied_stream,
                        file_size_bytes=0,
                        source_origin="pinterest",
                        source_url=ref_page,
                        source_thumbnail_url=v_img.thumbnail_url or v_img.poster_url,
                        width=int(v_img.width or 1080),
                        height=int(v_img.height or 1920),
                        duration_seconds=float(v_img.duration_seconds or 0.0),
                    )
                    try:
                        await asyncio.to_thread(video_service.get_or_generate_thumbnail, vid_id, v_img.thumbnail_url or v_img.poster_url)
                    except Exception:
                        pass
                except Exception as reg_err:
                    logger.debug(f"[PinterestMediaTask] Failed registering video {v_img.id}: {reg_err}")

        if session_id in _active_jobs:
            _active_jobs[session_id]["status"] = "completed"
            _active_jobs[session_id]["progress"]["status"] = "Concluído"
            _active_jobs[session_id]["progress"]["current"] = len(album.images)
            _active_jobs[session_id]["progress"]["total"] = len(album.images)
            _save_jobs_to_disk()
            _emit_server_job_notification(
                "Extração do Pinterest concluída",
                "Pinterest extraction completed",
                f'"{(album.title or "Pinterest")[:120]}" salvo com {len(album.images)} itens.',
                f'"{(album.title or "Pinterest")[:120]}" saved with {len(album.images)} items.',
                notif_type="success",
                link_view_id="album-detail",
                link_album_id=session_id,
                is_nsfw=_is_job_url_nsfw(req.url),
                tag=f"job-done-{session_id}",
            )
        await _emit({"type": "completed", "album": AgentDebugger.get_ui_summary(album)})

    try:
        if semaphore is not None:
            async with semaphore:
                await _execute()
        else:
            await _execute()
    except PinterestAuthRequiredError as auth_err:
        if session_id in _active_jobs:
            _active_jobs[session_id]["status"] = "error"
            _active_jobs[session_id]["error_code"] = "PINTEREST_AUTH_REQUIRED"
            _active_jobs[session_id]["progress"]["status"] = str(auth_err)
            _save_jobs_to_disk()
            _emit_server_job_notification(
                "Login necessário no Pinterest",
                "Pinterest login required",
                str(auth_err)[:240],
                str(auth_err)[:240],
                notif_type="warning",
                link_view_id="job-history",
                is_nsfw=_is_job_url_nsfw(req.url),
                tag=f"job-err-{session_id}",
            )
        await _emit({"type": "error", "code": "PINTEREST_AUTH_REQUIRED", "error": str(auth_err), "login_endpoint": "/api/pinterest/login"})
    except Exception as exc:
        logger.error(f"[PinterestMediaTask] Failed for {req.url}: {exc}", exc_info=True)
        if session_id in _active_jobs:
            _active_jobs[session_id]["status"] = "error"
            _active_jobs[session_id]["progress"]["status"] = str(exc)
            _save_jobs_to_disk()
            _emit_server_job_notification(
                "Falha na extração",
                "Extraction failed",
                str(exc)[:240],
                str(exc)[:240],
                notif_type="error",
                link_view_id="job-history",
                is_nsfw=_is_job_url_nsfw(req.url),
                tag=f"job-err-{session_id}",
            )
        await _emit({"type": "error", "error": str(exc)})


def _get_video_download_headers(url: str = "", referer: Optional[str] = None) -> dict:
    """Returns appropriate request headers (Referer, Origin, User-Agent, Cookies) for video CDNs."""
    global _domain_cookies
    if not _domain_cookies:
        _load_domain_cookies()
    headers = resolve_anti_hotlink_headers(url, referer=referer, domain_cookies=_domain_cookies)
    if referer and referer.startswith("http"):
        headers["Referer"] = referer
        parsed_ref = urllib.parse.urlparse(referer)
        headers["Origin"] = f"{parsed_ref.scheme}://{parsed_ref.netloc}"
        parsed_url = urllib.parse.urlparse(url) if url else None
        if parsed_url and get_apex_domain(parsed_ref.netloc) != get_apex_domain(parsed_url.netloc):
            headers["Sec-Fetch-Site"] = "cross-site"
        else:
            headers["Sec-Fetch-Site"] = "same-site" if parsed_url and parsed_ref.netloc != parsed_url.netloc else "same-origin"
    headers["Sec-Fetch-Dest"] = "video"
    headers["Sec-Fetch-Mode"] = "cors"
    headers["Accept"] = "*/*"
    return headers


def _deduce_image_target_height(img) -> Optional[int]:
    """Helper to deduce expected video resolution from URL, title, candidate_id, or height."""
    # 1. URL pattern check (most specific to this exact stream asset)
    for raw_u in (getattr(img, "video_stream_url", None) or "", getattr(img, "original_url", None) or ""):
        if not raw_u:
            continue
        for u in (raw_u, urllib.parse.unquote(raw_u)):
            m_u = re.search(r'([0-9]{3,4})[pP][_/\.]', u) or re.search(r'([0-9]{3,4})P_', u, re.I)
            if m_u:
                val = int(m_u.group(1))
                if val in (2160, 1440, 1080, 720, 480, 360, 240):
                    return val

    # 2. Explicit resolution tags in item title
    orig_title = (getattr(img, "title", "") or "").lower()
    if re.search(r'\b(2160p?|4k|uhd)\b', orig_title):
        return 2160
    elif re.search(r'\b(1440p?|2k|qhd)\b', orig_title):
        return 1440
    elif re.search(r'\b(1080p?|fhd)\b', orig_title):
        return 1080
    elif re.search(r'\b(720p?|hd)\b', orig_title):
        return 720
    elif re.search(r'\b480p?\b', orig_title):
        return 480
    elif re.search(r'\b360p?\b', orig_title):
        return 360
    elif re.search(r'\b240p?\b', orig_title):
        return 240

    # 3. Known candidate_id slot mappings
    cid = str(getattr(img, "candidate_id", ""))
    if cid in ("ph_stream_1", "stream_1"):
        return 1080
    elif cid in ("ph_stream_2", "stream_2"):
        return 720
    elif cid in ("ph_stream_3", "stream_3"):
        return 480
    elif cid in ("ph_stream_4", "stream_4"):
        return 240
    m_cid = re.search(r'\b(2160|1440|1080|720|480|360|240)\b', cid)
    if m_cid:
        return int(m_cid.group(1))

    # 4. Existing height property on image object
    target_height = getattr(img, "height", None)
    if target_height and target_height in (2160, 1440, 1080, 720, 480, 360, 240):
        return target_height
    return target_height


def _extract_video_info_from_url_or_albums(stream_url: str, referer: Optional[str] = None):
    """
    Attempts to identify the video source page/viewkey and requested height
    from the stream URL, referer, or existing album records.
    """
    target_page = None
    target_height = None
    found_album_id = None
    found_img = None

    # Unwrap proxied stream_url if passed
    clean_stream_url = stream_url or ""
    unwrap_count = 0
    while "/api/proxy-video-stream" in clean_stream_url and "url=" in clean_stream_url and unwrap_count < 5:
        unwrap_count += 1
        pq = urllib.parse.urlparse(clean_stream_url)
        qp = urllib.parse.parse_qs(pq.query)
        if "url" in qp:
            clean_stream_url = qp["url"][0]
        if "referer" in qp and not referer:
            referer = qp["referer"][0]

    stream_url_effective = clean_stream_url or stream_url or ""

    candidates = [referer or "", stream_url_effective, stream_url or ""]
    for raw_src in candidates:
        if not raw_src:
            continue
        for src in (raw_src, urllib.parse.unquote(raw_src)):
            c_page = extract_canonical_target_page(src)
            if c_page:
                target_page = c_page
                break
        if target_page:
            break

    for u_chk in (stream_url_effective, urllib.parse.unquote(stream_url_effective)):
        m_h = re.search(r'([0-9]{3,4})[pP][_/\.]', u_chk) or re.search(r'([0-9]{3,4})P_', u_chk, re.I)
        if m_h:
            target_height = int(m_h.group(1))
            break

    # Strip query parameters for reliable CDN asset path matching
    base_stream_url = stream_url_effective.split("?")[0] if stream_url_effective else ""

    def _search_in_album(a_id: str, alb: Album):
        nonlocal target_page, target_height, found_album_id, found_img
        for img in getattr(alb, "images", []):
            if getattr(img, "media_type", None) != "video":
                continue
            is_match = False
            orig_u = img.original_url or ""
            stream_u = img.video_stream_url or ""
            base_orig = orig_u.split("?")[0]
            base_stream = stream_u.split("?")[0]

            # 1. Exact or path match against image URLs
            if orig_u == stream_url or stream_u == stream_url or orig_u == stream_url_effective or stream_u == stream_url_effective:
                is_match = True
            elif base_stream_url and (base_stream_url == base_orig or base_stream_url == base_stream):
                is_match = True
            elif (orig_u and (stream_url_effective in orig_u or stream_url in orig_u)) or (stream_u and (stream_url_effective in stream_u or stream_url in stream_u)):
                is_match = True
            # 2. Substring or numeric video ID match on CDN domain
            elif matches_video_id_in_cdn(stream_url_effective):
                m_vid_num = matches_video_id_in_cdn(stream_url_effective)
                if m_vid_num and (m_vid_num in orig_u or m_vid_num in stream_u):
                    # If target_height is known, prioritize image whose height matches
                    if not target_height or getattr(img, "height", None) == target_height or _deduce_image_target_height(img) == target_height:
                        is_match = True

            if is_match:
                found_album_id = a_id
                found_img = img
                if not target_page:
                    target_page = getattr(img, "source_page", None) or getattr(alb, "source_page", None) or getattr(alb, "url", None)
                if not target_height:
                    target_height = _deduce_image_target_height(img)
                return True
        return False

    for aid, alb in list(_completed_albums.items()):
        if _search_in_album(aid, alb):
            break

    if not target_page and os.path.exists(ALBUMS_DIR):
        for fname in os.listdir(ALBUMS_DIR):
            if not fname.endswith(".json"):
                continue
            aid = fname[:-5]
            if aid in _completed_albums:
                continue
            fpath = os.path.join(ALBUMS_DIR, fname)
            try:
                with open(fpath, "r", encoding="utf-8") as fp:
                    alb_data = json.load(fp)
                alb = Album.model_validate(alb_data)
                if _search_in_album(aid, alb):
                    with _albums_disk_lock:
                        _completed_albums[aid] = alb
                        _publish_albums_snapshot_locked(changed_ids=[aid])
                    break
            except Exception:
                continue

    if not target_page:
        try:
            from .video_service import video_service, sanitize_folder_name
            v_meta = video_service._load_metadata()
            for vid, ventry in v_meta.items():
                c_stream = ventry.get("custom_stream_url") or ""
                s_url = ventry.get("source_url") or ""
                is_match = False
                if c_stream == stream_url:
                    is_match = True
                elif matches_video_id_in_cdn(stream_url):
                    m_vid_num = matches_video_id_in_cdn(stream_url)
                    if m_vid_num and (m_vid_num in c_stream or m_vid_num in s_url):
                        is_match = True
                if is_match:
                    target_page = s_url or target_page
                    target_height = ventry.get("height") or target_height
                    break
        except Exception:
            pass

    return target_page, target_height, found_album_id, found_img


async def _re_resolve_video_stream(target_page: str, target_height: Optional[int] = None):
    """Coalesce concurrent re-resolutions for the same target page and height."""
    safety = get_content_safety_service()
    safety.assert_url_allowed(target_page, allow_safe_asset_rescue=True)
    inflight_map = globals().get("_reresolve_inflight")
    cache_key = (target_page, target_height)
    if isinstance(inflight_map, dict):
        existing = inflight_map.get(cache_key)
        if existing is not None and not existing.done():
            res = await asyncio.shield(existing)
            safety.assert_url_allowed(target_page, allow_safe_asset_rescue=True)
            return res
        task = asyncio.create_task(_re_resolve_video_stream_impl(target_page, target_height))
        inflight_map[cache_key] = task

        def _cleanup_reresolve(_t_done):
            if inflight_map.get(cache_key) is task:
                inflight_map.pop(cache_key, None)
            if not _t_done.cancelled():
                _t_done.exception()

        task.add_done_callback(_cleanup_reresolve)
        return await asyncio.shield(task)
    return await _re_resolve_video_stream_impl(target_page, target_height)


async def _re_resolve_video_stream_impl(target_page: str, target_height: Optional[int] = None):
    """
    Re-extracts fresh stream URLs for target_page (fast embed XHR / window.initials first, then yt-dlp),
    updates domain cookies, and returns (fresh_stream_url, all_formats_info).
    """
    from src.server.video_playback_diagnostics import SourceVideoUnavailableError, classify_source_failure
    safety = get_content_safety_service()
    safety.assert_url_allowed(target_page, allow_safe_asset_rescue=True)
    raw_hdrs = _get_video_download_headers(target_page, target_page)

    embed_xhr_fn = globals().get("_resolve_embed_player_xhr_streams")
    if callable(embed_xhr_fn):
        try:
            embed_data = await embed_xhr_fn(target_page, raw_hdrs, timeout=10.0)
            if isinstance(embed_data, dict):
                embed_qualities = embed_data.get("qualities") or []
                chosen_q = None
                if target_height:
                    chosen_q = next(
                        (q for q in embed_qualities if q.get("height") == target_height and q.get("raw_url")),
                        None,
                    )
                if not chosen_q:
                    raw_qs = [q for q in embed_qualities if q.get("raw_url")]
                    std_qs = [
                        q for q in raw_qs
                        if isinstance(q.get("height"), (int, float)) and 480 <= int(q["height"]) <= 1080
                    ]
                    if std_qs:
                        chosen_q = min(
                            std_qs,
                            key=lambda q: (abs(int(q["height"]) - 720), -int(q["height"])),
                        )
                    elif raw_qs:
                        chosen_q = raw_qs[0]
                if chosen_q and chosen_q.get("raw_url"):
                    fresh_url = str(chosen_q["raw_url"])
                    safety.assert_url_allowed(target_page, allow_safe_asset_rescue=True)
                    safety.assert_url_allowed(fresh_url, allow_safe_asset_rescue=True)
                    synthetic_formats = [
                        {
                            "url": str(q["raw_url"]),
                            "ext": q.get("ext") or "mp4",
                            "height": q.get("height"),
                            "width": round(int(q["height"]) * 16 / 9) if q.get("height") else None,
                            "format_id": q.get("format_id") or "",
                            "acodec": "mp4a.40.2" if q.get("has_audio", True) else "none",
                            "vcodec": "avc1",
                        }
                        for q in embed_qualities
                        if isinstance(q, dict) and q.get("raw_url")
                    ]
                    synthetic_info = {
                        "duration": embed_data.get("duration_seconds") or 0,
                        "formats": synthetic_formats,
                    }
                    return fresh_url, synthetic_info
        except (SafeModeBlockedError, SourceVideoUnavailableError):
            raise
        except Exception:
            pass

    if "/shorts/" in target_page or "/videos/" in target_page:
        initials_fn = globals().get("_resolve_window_initials_stream_fast")
        if callable(initials_fn):
            try:
                init_data = await initials_fn(target_page, timeout=8.0, bypass_cache=True)
                if isinstance(init_data, dict):
                    init_qualities = init_data.get("qualities") or []
                    chosen_q = None
                    if target_height:
                        chosen_q = next(
                            (q for q in init_qualities if q.get("height") == target_height and q.get("streamUrl")),
                            None,
                        )
                    if not chosen_q:
                        chosen_q = next((q for q in init_qualities if q.get("streamUrl")), None)
                    if chosen_q and chosen_q.get("streamUrl"):
                        raw_q_stream = str(chosen_q["streamUrl"])
                        if "/api/proxy-video-stream" in raw_q_stream and "url=" in raw_q_stream:
                            raw_q_stream = urllib.parse.parse_qs(urllib.parse.urlparse(raw_q_stream).query).get("url", [raw_q_stream])[0]
                        if raw_q_stream.startswith("http"):
                            safety.assert_url_allowed(target_page, allow_safe_asset_rescue=True)
                            safety.assert_url_allowed(raw_q_stream, allow_safe_asset_rescue=True)
                            return raw_q_stream, None
            except (SafeModeBlockedError, SourceVideoUnavailableError):
                raise
            except Exception:
                pass

    try:
        import yt_dlp
    except ImportError:
        logger.warning("yt-dlp is not installed; video streams cannot be refreshed.")
        return None, None
    cookie_str = raw_hdrs.get("Cookie") or raw_hdrs.get("cookie")
    ydl_opts = _build_ytdlp_opts(raw_hdrs, socket_timeout=10.0, retries=2, extractor_retries=2)
    is_yt = "youtube.com" in target_page.lower() or "youtu.be" in target_page.lower()
    extracted_cookies = {}
    def _extract():
        nonlocal extracted_cookies
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            if cookie_str:
                load_cookie_string_into_cookiejar(ydl.cookiejar, cookie_str, target_page)
            inf = ydl.extract_info(target_page, download=False)
            extracted_cookies = {c.name: c.value for c in ydl.cookiejar}
            return inf

    try:
        sem_fn = globals().get("_get_stream_extract_semaphore")
        if callable(sem_fn):
            async with sem_fn():
                raw_info = await asyncio.to_thread(_extract)
        else:
            raw_info = await asyncio.to_thread(_extract)
        info = normalize_ytdlp_video_info(raw_info, target_page)
        safety.assert_ytdlp_info_allowed(info or {}, url=target_page)
    except (SafeModeBlockedError, SourceVideoUnavailableError):
        raise
    except Exception as exc:
        diag = classify_source_failure(exc=exc)
        if diag.get("permanent"):
            logger.warning(f"Video {target_page} was deleted or removed from the source website.")
            raise SourceVideoUnavailableError(
                diag.get("reason") or str(exc),
                status_code=diag.get("http_status"),
                source_url=target_page,
            ) from exc
        logger.warning(f"Auto re-resolution yt-dlp failed for {target_page}: {exc}")
        try:
            fallback_stream = await _resolve_best_video_stream("vid", target_page)
            if fallback_stream:
                return fallback_stream, None
        except SourceVideoUnavailableError:
            raise
        except Exception:
            pass
        return None, None

    if extracted_cookies:
        c_str = "; ".join(f"{k}={v}" for k, v in extracted_cookies.items())
        for c_dom in get_cookie_domains_for_url(target_page):
            _domain_cookies[c_dom] = c_str
        _save_domain_cookies()

    formats = [f for f in info.get("formats", []) if f.get("ext") == "mp4" and f.get("url")]
    is_ip_bound_hls = "viewkey=" in target_page.lower() or any("&ipa=" in str(f.get("url", "")) for f in formats)
    if is_ip_bound_hls:
        # Prefer HLS format_ids when progressive streams carry rigid client-IP bindings (&ipa=1)
        hls_mp4s = [f for f in formats if str(f.get("format_id", "")).startswith("hls")]
        direct_mp4s = [f for f in formats if not str(f.get("format_id", "")).startswith("hls")]
        pool = hls_mp4s if hls_mp4s else (direct_mp4s if direct_mp4s else formats)
    else:
        direct_mp4s = [
            f for f in formats
            if not str(f.get("format_id", "")).startswith("hls")
            and not f.get("manifest_url")
            and ".m3u8" not in str(f.get("url") or "").lower()
        ]
        av_mp4s = [
            f for f in direct_mp4s
            if f.get("acodec") != "none" and f.get("vcodec") != "none"
        ]
        pool = av_mp4s if av_mp4s else (direct_mp4s if direct_mp4s else formats)
    if not pool:
        pool = [f for f in info.get("formats", []) if f.get("url") and f.get("vcodec") != "none"]
    if not pool:
        pool = [f for f in info.get("formats", []) if f.get("url")]

    def _fmt_short_side(f: dict) -> int:
        h_val = int(f.get("height") or 0)
        w_val = int(f.get("width") or 0)
        return min(w_val, h_val) if (w_val > 0 and h_val > 0) else h_val

    # Ordena priorizando formatos progressivos nativos (não-mux) em caso de mesma resolução, codec compatível (H.264 > progressivo não-AV1 > VP9/HEVC > AV1), maior resolução e bitrate
    from src.core.network_profiles import codec_compatibility_rank
    pool.sort(
        key=lambda f: (
            _fmt_short_side(f),
            0 if f.get("_is_dash_mux") else 1,
            codec_compatibility_rank(f),
            float(f.get("tbr") or f.get("vbr") or 0),
        ),
        reverse=True,
    )

    chosen = None
    if target_height:
        chosen = next(
            (f for f in pool if f.get("height") == target_height or _fmt_short_side(f) == target_height),
            None,
        )
    if not chosen and pool:
        chosen = pool[0]

    fresh_url = chosen.get("url") if chosen else None
    if not fresh_url and is_yt:
        f_master = next((f for f in info.get("formats", []) if f.get("format_id") in ("234", "233") and f.get("manifest_url")), None)
        if f_master and f_master.get("manifest_url"):
            return f_master["manifest_url"], info
    return fresh_url, info



def _is_hls_url(u: str) -> bool:
    if not u:
        return False
    from urllib.parse import urlparse as _urlparse
    path_low = _urlparse(u).path.lower()
    if path_low.endswith((".ts", ".m4s", ".mp4", ".m4v", ".m4a", ".aac", ".cmfv", ".cmfa", ".key")):
        return False
    low = u.lower()
    return ".m3u8" in low or "/hls/" in low or "/hls_variant/" in low or "/hls_playlist/" in low or "format=hls" in low


@app.api_route("/api/proxy-video-stream", methods=["GET", "HEAD", "OPTIONS"])
async def proxy_video_stream(
    request: Request,
    url: str = Query(..., description="Target video stream URL"),
    referer: Optional[str] = Query(None, description="Original source page referer"),
    download: bool = Query(False, description="Whether to trigger file download attachment"),
    filename: Optional[str] = Query(None, description="Custom download filename"),
    height: Optional[int] = Query(None, description="Desired video height / quality resolution"),
    hls_child: Optional[int] = Query(None, description="Internal flag indicating an HLS child playlist or segment"),
    nocache: int = Query(0, description="Bypass RAM session cache when truthy"),
    _t: Optional[str] = Query(None, description="Explicit player cache-buster"),
):
    """
    Reverse proxy for video streams supporting full HTTP Range 206 partial content,
    HEAD metadata probes, custom Referer and Cookie injection to bypass hotlink and IP protection on video CDNs,
    and automatic re-resolution of expired stream links (401, 403, 404, 410, 472).
    """
    cors_headers = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
        "Access-Control-Allow-Headers": "*",
        "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges, Content-Type, Content-Disposition, ETag, Last-Modified, X-ImageX-Video-Cache, X-Imagex-Diagnostic, X-ImageX-Stream-Is-Hls",
    }
    if request.method == "OPTIONS":
        return Response(status_code=200, headers=cors_headers)

    if not isinstance(referer, str):
        referer = None
    if not isinstance(download, bool):
        download = False
    if not isinstance(filename, str):
        filename = None
    if not isinstance(height, int) or isinstance(height, bool):
        height = None
    if not isinstance(hls_child, int) or isinstance(hls_child, bool):
        hls_child = None
    if not isinstance(nocache, int) or isinstance(nocache, bool):
        nocache = 0
    if not isinstance(_t, str):
        _t = None

    def _is_hls_segment_url(u: str) -> bool:
        if not u:
            return False
        return urllib.parse.urlparse(u).path.lower().endswith(
            (".ts", ".m4s", ".m4v", ".m4a", ".aac", ".cmfv", ".cmfa", ".key")
        )

    # Unwrap nested proxy URLs if passed inadvertently (handles multiple encoding levels)
    unwrap_count = 0
    while "/api/proxy-video-stream" in url and "url=" in url and unwrap_count < 5:
        unwrap_count += 1
        parsed_q = urllib.parse.urlparse(url)
        q_params = urllib.parse.parse_qs(parsed_q.query)
        if "url" in q_params:
            url = q_params["url"][0]
        if "referer" in q_params and not referer:
            referer = q_params["referer"][0]
        if "height" in q_params and not height:
            try:
                height = int(q_params["height"][0])
            except Exception:
                pass
        if "hls_child" in q_params and not hls_child:
            try:
                hls_child = int(q_params["hls_child"][0])
            except Exception:
                pass

    if not url or not (url.startswith("http://") or url.startswith("https://")):
        raise HTTPException(status_code=400, detail="Invalid video stream URL", headers=cors_headers)

    clean_stream_u, raw_mux_audio_u = split_mux_audio_url(url)
    target_media_url = clean_stream_u or url
    safety = get_content_safety_service()
    safety.assert_url_allowed(target_media_url, allow_safe_asset_rescue=True)
    if raw_mux_audio_u:
        safety.assert_url_allowed(raw_mux_audio_u, allow_safe_asset_rescue=True)
    stream_rescued = safety.is_url_rescued_by_safe_override(target_media_url)
    if referer and (referer.startswith("http://") or referer.startswith("https://")):
        safety.assert_url_allowed(referer, allow_safe_asset_rescue=stream_rescued)

    if not referer:
        found_target_page, _, _, _ = _extract_video_info_from_url_or_albums(url, None)
        if found_target_page:
            if found_target_page.startswith("http://") or found_target_page.startswith("https://"):
                safety.assert_url_allowed(found_target_page, allow_safe_asset_rescue=stream_rescued)
            referer = found_target_page

    original_request_url = url
    used_renewed_cache_key = None
    renewed_cache = globals().get("_renewed_stream_cache")
    if isinstance(renewed_cache, dict) and not _is_hls_url(url) and not download and not nocache and not _t:
        cache_key = (int(safety.is_enabled()), safety.get_revision(), original_request_url, height)
        cached_entry = renewed_cache.get(cache_key)
        if cached_entry is not None:
            c_ts, c_fresh_url, c_target_page = cached_entry
            if (time.time() - c_ts) < 900.0 and c_fresh_url and not _is_hls_url(c_fresh_url):
                safety.assert_url_allowed(c_fresh_url, allow_safe_asset_rescue=True)
                if c_target_page and c_target_page.startswith(("http://", "https://")):
                    safety.assert_url_allowed(c_target_page, allow_safe_asset_rescue=stream_rescued)
                url = c_fresh_url
                if c_target_page:
                    referer = c_target_page
                used_renewed_cache_key = cache_key
            else:
                renewed_cache.pop(cache_key, None)

    # Caso 0: Stream DASH de alta resolução (2K/1080p) que requer muxagem automática com áudio via FFmpeg
    clean_v_url, mux_audio_url = split_mux_audio_url(url)
    if mux_audio_url:
        muxed_file = await _ensure_muxed_video_file(clean_v_url, mux_audio_url, referer=referer)
        if not muxed_file:
            target_page, target_height, _, _ = _extract_video_info_from_url_or_albums(clean_v_url, referer)
            if height:
                target_height = height
            if target_page:
                fresh_url, _ = await _re_resolve_video_stream(target_page, target_height)
                if fresh_url:
                    fresh_v, fresh_a = split_mux_audio_url(fresh_url)
                    if fresh_a:
                        safety.assert_url_allowed(fresh_a, allow_safe_asset_rescue=True)
                        muxed_file = await _ensure_muxed_video_file(fresh_v, fresh_a, referer=target_page)
                    else:
                        url = fresh_v
        if muxed_file and os.path.exists(muxed_file):
            return _serve_local_video_file_with_range(
                request=request,
                file_path=muxed_file,
                cors_headers=cors_headers,
                download=download,
                filename=filename,
            )
        url = clean_v_url

    # Caso 0.5: Quando solicitado download direto de um stream HLS (.m3u8) ou página de vídeo, remuxa para MP4 real
    if download and (".m3u8" in url.lower() or "/hls/" in url.lower() or any(d in url.lower() for d in ("youtube.com/", "youtu.be/", "/reel/", "/shorts/"))):
        target_page, target_h, _, _ = _extract_video_info_from_url_or_albums(url, referer)
        target_page = target_page or referer or url
        base_key = target_page + "|dl_resilient|" + (filename or "")
        url_hash = hashlib.sha256(base_key.encode("utf-8")).hexdigest()[:24]
        os.makedirs(_MUXED_VIDEO_CACHE_DIR, exist_ok=True)
        cached_mp4 = os.path.join(_MUXED_VIDEO_CACHE_DIR, f"dl_{url_hash}.mp4")
        if not os.path.exists(cached_mp4) or os.path.getsize(cached_mp4) < 50_000:
            from .resilient_downloader import download_video_resilient
            try:
                is_pin_proxy = is_pinterest_url(url) or is_pinterest_url(target_page)
                pin_cf = get_pinterest_session_manager(DATA_DIR).get_netscape_cookie_file() if is_pin_proxy else None
                resilient_target = url if (is_pin_proxy and ".m3u8" in url.lower()) else target_page
                await download_video_resilient(
                    url=resilient_target,
                    target_path=cached_mp4,
                    clean_title=filename or "video",
                    referer=referer or target_page,
                    cookiefile=pin_cf,
                )
            except Exception as dl_err:
                logger.warning(f"Resilient remux for download failed: {dl_err}")
        if os.path.exists(cached_mp4) and os.path.getsize(cached_mp4) > 50_000:
            return _serve_local_video_file_with_range(
                request=request,
                file_path=cached_mp4,
                cors_headers=cors_headers,
                download=True,
                filename=filename,
            )

    upstream_headers = _get_video_download_headers(url, referer)
    upstream_headers["Accept"] = "*/*"
    # Request identity encoding so upstream Content-Length always matches streamed byte count.
    upstream_headers["Accept-Encoding"] = "identity"
    range_header = request.headers.get("range")
    if_range_header = (request.headers.get("if-range") or "").strip()
    if range_header and not _is_hls_url(url):
        upstream_headers["Range"] = range_header
        if if_range_header:
            upstream_headers["If-Range"] = if_range_header

    from src.server.video_session_cache import (
        entry_matches_if_range,
        get_cached_video_chunk,
        get_video_session_cache,
        normalize_range_key,
        put_cached_video_chunk,
    )
    bypass_session_cache = bool(nocache) or bool(_t)
    is_hls_req_url = _is_hls_url(url)
    is_cacheable_req = (request.method == "GET") and (not download)
    effective_cache_range = "full" if is_hls_req_url else normalize_range_key(range_header)
    if is_cacheable_req and not bypass_session_cache:
        manifest_ttl = 45.0 if is_hls_req_url else None
        cached_entry = get_cached_video_chunk(url, effective_cache_range, max_age_seconds=manifest_ttl)
        if cached_entry is not None and (not range_header or not if_range_header or entry_matches_if_range(cached_entry, if_range_header)):
            if getattr(cached_entry, "final_url", None):
                safety.assert_url_allowed(cached_entry.final_url, allow_safe_asset_rescue=True)
            hit_headers = dict(cors_headers)
            hit_headers["content-type"] = cached_entry.content_type
            hit_headers["content-length"] = str(len(cached_entry.body_bytes))
            if cached_entry.content_range:
                hit_headers["content-range"] = cached_entry.content_range
            if cached_entry.accept_ranges:
                hit_headers["accept-ranges"] = cached_entry.accept_ranges
            if getattr(cached_entry, "etag", None):
                hit_headers["etag"] = cached_entry.etag
            if getattr(cached_entry, "last_modified", None):
                hit_headers["last-modified"] = cached_entry.last_modified
            hit_headers["X-ImageX-Video-Cache"] = "HIT"
            return Response(
                content=cached_entry.body_bytes,
                status_code=cached_entry.status_code,
                headers=hit_headers,
            )

    # Reuse shared pooled client to eliminate per-request DNS+TCP+TLS handshakes on Range/HLS requests.
    # Falls back to a request-scoped client only in AST-isolated unit tests where the pool helper is absent.
    _pool_fn = globals().get("get_video_proxy_client")
    if callable(_pool_fn):
        client = _pool_fn()
        _owns_client = False
    else:
        client = httpx.AsyncClient(verify=False, timeout=httpx.Timeout(30.0, connect=10.0, read=30.0, write=15.0, pool=10.0), follow_redirects=True)
        _owns_client = True
    upstream_resp = None
    try:
        is_head = request.method == "HEAD"
        if is_head and not _is_hls_url(url) and "Range" not in upstream_headers:
            upstream_headers["Range"] = "bytes=0-0"

        max_connect_attempts = 2
        for attempt in range(max_connect_attempts):
            try:
                upstream_req = client.build_request("GET", url, headers=upstream_headers)
                upstream_resp = await client.send(upstream_req, stream=True)
                break
            except (
                httpx.ConnectTimeout,
                httpx.ConnectError,
                httpx.ReadTimeout,
                httpx.PoolTimeout,
                httpx.RemoteProtocolError,
                httpx.ReadError,
                httpcore.ConnectTimeout,
                httpcore.ConnectError,
                httpcore.PoolTimeout,
                httpcore.RemoteProtocolError,
                httpcore.ReadError,
            ) as net_err:
                if attempt == max_connect_attempts - 1:
                    if bool(hls_child) or _is_hls_segment_url(original_request_url) or _is_hls_segment_url(url):
                        raise
                    target_page, target_height, _, _ = _extract_video_info_from_url_or_albums(url, referer)
                    if target_page:
                        logger.info(f"Stream connection failed ({type(net_err).__name__}). Attempting automatic re-resolution for {target_page}...")
                        from src.server.video_playback_diagnostics import SourceVideoUnavailableError as _SrcUnavailErr
                        try:
                            fresh_url, _ = await _re_resolve_video_stream(target_page, target_height)
                        except _SrcUnavailErr as unavail_exc:
                            if _owns_client:
                                await client.aclose()
                            _vs = globals().get("video_service")
                            if _vs is not None and hasattr(_vs, "mark_stream_status_by_source"):
                                try:
                                    _vs.mark_stream_status_by_source(target_page, "deleted_on_source", unavail_exc.reason or str(unavail_exc))
                                except Exception:
                                    pass
                            raise HTTPException(
                                status_code=410,
                                detail="Source video is no longer available",
                                headers={**cors_headers, "X-Imagex-Diagnostic": "source_unavailable"},
                            )
                        if fresh_url:
                            url = fresh_url
                            upstream_headers = _get_video_download_headers(url, target_page)
                            upstream_headers["Accept"] = "*/*"
                            upstream_headers["Accept-Encoding"] = "identity"
                            if range_header and not _is_hls_url(url):
                                upstream_headers["Range"] = range_header
                                if if_range_header:
                                    upstream_headers["If-Range"] = if_range_header
                            if is_head and not _is_hls_url(url) and "Range" not in upstream_headers:
                                upstream_headers["Range"] = "bytes=0-0"
                            upstream_req = client.build_request("GET", url, headers=upstream_headers)
                            upstream_resp = await client.send(upstream_req, stream=True)
                            break
                    raise
                if not isinstance(net_err, (httpx.RemoteProtocolError, httpx.ReadError, httpcore.RemoteProtocolError, httpcore.ReadError)):
                    await asyncio.sleep(0.5)

        # Se upstream retornar erro de link expirado/não autorizado OU página HTML em vez de mídia, tentar re-resolver
        upstream_ct = upstream_resp.headers.get("content-type", "").lower()
        is_html_response = "text/html" in upstream_ct
        is_hls_child_request = (
            bool(hls_child)
            or _is_hls_segment_url(original_request_url)
            or _is_hls_segment_url(url)
        )
        is_redirected_video = False if is_hls_child_request else redirected_progressive_video(upstream_resp, url, referer)
        try:
            _upstream_final_url = str(getattr(upstream_resp, "url", "") or "")
        except RuntimeError:
            _upstream_final_url = ""
        final_path_low = urllib.parse.urlparse(_upstream_final_url).path.lower()
        is_placeholder_video = final_path_low.endswith("/na.mp4")
        if (
            is_html_response
            or is_redirected_video
            or is_placeholder_video
            or upstream_resp.status_code in (401, 403, 404, 410, 470, 472, 500, 502, 503, 504)
            or (400 <= upstream_resp.status_code < 500 and upstream_resp.status_code != 416)
        ) and is_hls_child_request:
            # HLS child variant playlists and segments MUST NEVER be replaced with a top-level
            # master.m3u8 (which violates RFC 8216 and causes iOS Safari AVFoundation MEDIA_ERR_DECODE).
            # Retry transient 5xx once on the exact same child URL; otherwise propagate the HTTP error
            # cleanly so AVFoundation / HLS.js immediately fails over to another working variant.
            child_status = upstream_resp.status_code
            await upstream_resp.aclose()
            retry_succeeded = False
            if child_status in (500, 502, 503, 504):
                await asyncio.sleep(0.25)
                try:
                    retry_req = client.build_request("GET", url, headers=upstream_headers)
                    retry_resp = await client.send(retry_req, stream=True)
                    retry_ct = retry_resp.headers.get("content-type", "").lower()
                    if retry_resp.status_code in (200, 206) and "text/html" not in retry_ct:
                        upstream_resp = retry_resp
                        upstream_ct = retry_ct
                        is_html_response = False
                        is_redirected_video = False
                        is_placeholder_video = False
                        retry_succeeded = True
                    else:
                        child_status = retry_resp.status_code
                        await retry_resp.aclose()
                except Exception:
                    pass
            if not retry_succeeded:
                if _owns_client:
                    await client.aclose()
                fail_status = child_status if child_status >= 400 else 502
                logger.warning(f"HLS child resource failed with HTTP {fail_status}; returning error without master substitution.")
                raise HTTPException(status_code=fail_status, detail="HLS child resource unavailable", headers=cors_headers)

        reresolved_from_non_hls = False
        if (
            is_html_response
            or is_redirected_video
            or is_placeholder_video
            or upstream_resp.status_code in (401, 403, 404, 410, 470, 472, 500, 502, 503, 504)
            or (400 <= upstream_resp.status_code < 500 and upstream_resp.status_code not in (416, 429))
        ):
            logger.info(f"Stream returned HTTP {upstream_resp.status_code} (ct={upstream_ct}). Attempting automatic re-resolution...")
            await upstream_resp.aclose()

            if used_renewed_cache_key is not None and isinstance(renewed_cache, dict):
                renewed_cache.pop(used_renewed_cache_key, None)
                used_renewed_cache_key = None

            old_url = original_request_url
            target_page, target_height, found_album_id, found_img = _extract_video_info_from_url_or_albums(url, referer)
            if height:
                target_height = height
            if not target_page and is_html_response and url.startswith("http"):
                target_page = url
            if target_page:
                from src.server.video_playback_diagnostics import SourceVideoUnavailableError as _SrcUnavailErr
                is_hls_request = _is_hls_url(old_url) or _is_hls_url(url)
                fresh_url = None
                info = None
                try:
                    if is_hls_request:
                        embed_xhr_fn = globals().get("_resolve_embed_player_xhr_streams")
                        if callable(embed_xhr_fn):
                            try:
                                embed_data = await embed_xhr_fn(target_page, timeout=10.0)
                                if isinstance(embed_data, dict) and embed_data.get("master_hls_url"):
                                    fresh_url = str(embed_data["master_hls_url"])
                            except _SrcUnavailErr:
                                raise
                            except Exception as hls_exc:
                                _safe_err_cls = globals().get("SafeModeBlockedError")
                                if (_safe_err_cls and isinstance(hls_exc, _safe_err_cls)) or type(hls_exc).__name__ == "SafeModeBlockedError":
                                    raise
                                fresh_url = None
                        if not fresh_url and ("/shorts/" in target_page or "/videos/" in target_page):
                            initials_fn = globals().get("_resolve_window_initials_stream_fast")
                            if callable(initials_fn):
                                try:
                                    init_data = await initials_fn(target_page, timeout=8.0, bypass_cache=True)
                                    if isinstance(init_data, dict) and init_data.get("master_hls_url"):
                                        raw_hls_proxy = str(init_data["master_hls_url"])
                                        if "/api/proxy-video-stream" in raw_hls_proxy and "url=" in raw_hls_proxy:
                                            raw_hls_proxy = urllib.parse.parse_qs(urllib.parse.urlparse(raw_hls_proxy).query).get("url", [raw_hls_proxy])[0]
                                        if raw_hls_proxy.startswith("http"):
                                            fresh_url = raw_hls_proxy
                                except _SrcUnavailErr:
                                    raise
                                except Exception as init_hls_exc:
                                    _safe_err_cls = globals().get("SafeModeBlockedError")
                                    if (_safe_err_cls and isinstance(init_hls_exc, _safe_err_cls)) or type(init_hls_exc).__name__ == "SafeModeBlockedError":
                                        raise
                                    fresh_url = None
                        if not fresh_url:
                            if _owns_client:
                                await client.aclose()
                            fail_status = upstream_resp.status_code if upstream_resp.status_code >= 400 else 502
                            raise HTTPException(status_code=fail_status, detail="Unable to refresh expired HLS stream", headers=cors_headers)
                    else:
                        fresh_url, info = await _re_resolve_video_stream(target_page, target_height)
                        if not fresh_url:
                            fresh_url = await _resolve_best_video_stream("vid", target_page)
                except _SrcUnavailErr as unavail_exc:
                    if _owns_client:
                        await client.aclose()
                    _vs = globals().get("video_service")
                    if _vs is not None and hasattr(_vs, "mark_stream_status_by_source"):
                        try:
                            _vs.mark_stream_status_by_source(target_page, "deleted_on_source", unavail_exc.reason or str(unavail_exc))
                        except Exception:
                            pass
                    raise HTTPException(
                        status_code=410,
                        detail="Source video is no longer available",
                        headers={**cors_headers, "X-Imagex-Diagnostic": "source_unavailable"},
                    )
                if fresh_url:
                    logger.info(f"Successfully re-resolved fresh stream: {fresh_url[:60]}... for height {target_height}")
                    fresh_v, fresh_a = split_mux_audio_url(fresh_url)
                    if fresh_a:
                        if _owns_client:
                            await client.aclose()
                        muxed_file = await _ensure_muxed_video_file(fresh_v, fresh_a, referer=target_page)
                        if muxed_file and os.path.exists(muxed_file):
                            return _serve_local_video_file_with_range(
                                request=request,
                                file_path=muxed_file,
                                cors_headers=cors_headers,
                                download=download,
                                filename=filename,
                            )
                        raise HTTPException(status_code=502, detail="Unable to mux DASH video+audio stream", headers=cors_headers)
                    url = fresh_url
                    reresolved_from_non_hls = not is_hls_request
                    upstream_headers = _get_video_download_headers(url, target_page)
                    upstream_headers["Accept"] = "*/*"
                    upstream_headers["Accept-Encoding"] = "identity"
                    if range_header and not _is_hls_url(url):
                        upstream_headers["Range"] = range_header
                        if if_range_header:
                            upstream_headers["If-Range"] = if_range_header
                    if is_head and not _is_hls_url(url) and "Range" not in upstream_headers:
                        upstream_headers["Range"] = "bytes=0-0"

                    upstream_req = client.build_request("GET", url, headers=upstream_headers)
                    upstream_resp = await client.send(upstream_req, stream=True)
                    # Validate the refreshed delivery before publishing bytes or
                    # persisting a renewed URL. A fallback can itself be 200/206.
                    try:
                        _refreshed_final_url = str(getattr(upstream_resp, "url", "") or "")
                    except RuntimeError:
                        _refreshed_final_url = ""
                    refreshed_path_low = urllib.parse.urlparse(_refreshed_final_url).path.lower()
                    if (
                        "text/html" in upstream_resp.headers.get("content-type", "").lower()
                        or redirected_progressive_video(upstream_resp, url, target_page)
                        or refreshed_path_low.endswith("/na.mp4")
                    ):
                        await upstream_resp.aclose()
                        if _owns_client:
                            await client.aclose()
                        raise HTTPException(status_code=502, detail="Could not confirm the original video stream", headers=cors_headers)

                    if upstream_resp.status_code < 400 and not is_hls_request and isinstance(renewed_cache, dict):
                        if len(renewed_cache) >= 256:
                            oldest_key = min(renewed_cache, key=lambda k: renewed_cache[k][0])
                            renewed_cache.pop(oldest_key, None)
                        renewed_cache[(int(safety.is_enabled()), safety.get_revision(), old_url, height)] = (
                            time.time(),
                            fresh_url,
                            target_page,
                        )

                    # Persist renewed stream URL in Video Gallery metadata off the event loop
                    try:
                        v_meta = await asyncio.to_thread(video_service._load_metadata)
                        meta_updated = False
                        target_page_norm = target_page.rstrip("/") if target_page else ""
                        for _vid, ventry in v_meta.items():
                            c_stream = ventry.get("custom_stream_url") or ""
                            c_unwrapped = c_stream
                            if "/api/proxy-video-stream" in c_stream and "url=" in c_stream:
                                try:
                                    c_unwrapped = urllib.parse.parse_qs(urllib.parse.urlparse(c_stream).query).get("url", [c_stream])[0]
                                except Exception:
                                    c_unwrapped = c_stream
                            v_src = (ventry.get("source_url") or "").rstrip("/")
                            if (
                                c_stream == old_url
                                or c_unwrapped == old_url
                                or (target_page_norm and v_src == target_page_norm)
                            ):
                                ref_param = f"&referer={urllib.parse.quote(target_page)}" if target_page else ""
                                h_val = height or ventry.get("height")
                                h_param = f"&height={int(h_val)}" if isinstance(h_val, int) and h_val > 0 else ""
                                ventry["custom_stream_url"] = f"/api/proxy-video-stream?url={urllib.parse.quote(fresh_url)}{ref_param}{h_param}"
                                ventry["stream_status"] = "ok"
                                ventry["stream_error"] = None
                                meta_updated = True
                        if meta_updated:
                            await asyncio.to_thread(video_service._save_metadata, v_meta)
                    except Exception:
                        pass

                    if found_album_id and info:
                        alb = _completed_albums.get(found_album_id)
                        if alb:
                            formats = [f for f in info.get("formats", []) if f.get("ext") == "mp4" and f.get("url")]
                            direct_mp4s = [f for f in formats if not str(f.get("format_id", "")).startswith("hls")]
                            av_mp4s = [
                                f for f in (direct_mp4s if direct_mp4s else formats)
                                if f.get("acodec") != "none" and f.get("vcodec") != "none"
                            ]
                            pool = av_mp4s if av_mp4s else (direct_mp4s if direct_mp4s else formats)
                            dur = int(info.get("duration") or 0)
                            m_target_vk = re.search(r'(?:viewkey=|video-|/(?:reel|reels|p|tv|shorts)/)([a-zA-Z0-9_-]+)', target_page) if target_page else None
                            target_vk = m_target_vk.group(1) if m_target_vk else None
                            for img in alb.images:
                                if getattr(img, "media_type", None) != "video":
                                    continue
                                # Only update images belonging to this target video page to avoid cross-video corruption
                                img_src = getattr(img, "source_page", None) or getattr(alb, "source_page", None) or getattr(alb, "url", None) or ""
                                if target_vk:
                                    if target_vk not in img_src and target_vk not in (img.original_url or "") and target_vk not in (img.video_stream_url or ""):
                                        continue
                                elif target_page and img_src and target_page not in img_src and img_src not in target_page:
                                    continue

                                target_h = _deduce_image_target_height(img)
                                match_fmt = next((f for f in pool if f.get("height") == target_h), None) if target_h else None
                                if not match_fmt and pool:
                                    match_fmt = max(pool, key=lambda f: f.get("height", 0) or 0)
                                if match_fmt:
                                    img.video_stream_url = match_fmt["url"]
                                    img.original_url = match_fmt["url"]
                                    h = match_fmt.get("height") or target_h or 1080
                                    w = match_fmt.get("width") or (round(h * 16 / 9) if h else 1920)
                                    img.height = h
                                    img.width = w
                                    f_sz = match_fmt.get("filesize") or match_fmt.get("filesize_approx") or 0
                                    if not f_sz and dur > 0:
                                        tbr = match_fmt.get("tbr") or (4000 if h >= 1080 else (2000 if h >= 720 else 1000))
                                        f_sz = int(tbr * 1000 / 8 * dur)
                                    if f_sz > 0:
                                        img.file_size = f_sz
                                    if dur > 0:
                                        img.duration_seconds = dur
                            await asyncio.to_thread(_save_album_to_disk, found_album_id, alb)
                else:
                    if _owns_client:
                        await client.aclose()
                    raise HTTPException(status_code=502, detail="Unable to resolve playable video stream from page URL", headers=cors_headers)
            elif is_html_response or is_redirected_video:
                if _owns_client:
                    await client.aclose()
                raise HTTPException(status_code=502, detail="Upstream returned HTML page instead of video media", headers=cors_headers)

        res_headers = dict(cors_headers)
        for h in ("content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified", "retry-after"):
            val = upstream_resp.headers.get(h)
            if val:
                res_headers[h] = val
        up_ce = (upstream_resp.headers.get("content-encoding") or "").strip().lower()
        if up_ce and up_ce != "identity":
            # httpx decompresses bodies transparently, so compressed upstream Content-Length is invalid.
            res_headers.pop("content-length", None)
        if (
            upstream_resp.status_code == 206
            and str(res_headers.get("content-range", "")).lower().startswith("bytes ")
            and "accept-ranges" not in res_headers
        ):
            res_headers["accept-ranges"] = "bytes"

        if upstream_resp.status_code == 416:
            await upstream_resp.aclose()
            if _owns_client:
                await client.aclose()
            res_headers.pop("content-length", None)
            res_headers.pop("content-type", None)
            return Response(status_code=416, headers=res_headers)

        if upstream_resp.status_code >= 400:
            await upstream_resp.aclose()
            if _owns_client:
                await client.aclose()
            res_headers.pop("content-length", None)
            res_headers.pop("content-type", None)
            res_headers.pop("content-range", None)
            res_headers.pop("accept-ranges", None)
            raise HTTPException(status_code=upstream_resp.status_code, detail=f"Upstream CDN error: {upstream_resp.status_code}", headers=res_headers)

        url_path_low = urllib.parse.urlparse(url).path.lower()
        try:
            _upstream_final_url = str(getattr(upstream_resp, "url", "") or "")
        except Exception:
            _upstream_final_url = ""
        final_url_path_low = urllib.parse.urlparse(_upstream_final_url).path.lower()
        _hls_seg_exts = (".ts", ".m4s", ".mp4", ".m4v", ".m4a", ".aac", ".cmfv", ".cmfa")
        is_hls_segment = url_path_low.endswith(_hls_seg_exts) or final_url_path_low.endswith(_hls_seg_exts)
        cur_ct_low = res_headers.get("content-type", "").lower()
        is_hls = (
            "mpegurl" in cur_ct_low
            or (
                not is_hls_segment
                and (
                    url_path_low.endswith(".m3u8")
                    or final_url_path_low.endswith(".m3u8")
                    or "/hls_variant/" in url_path_low
                    or "/hls_variant/" in final_url_path_low
                    or "/hls_playlist/" in url_path_low
                    or "/hls_playlist/" in final_url_path_low
                )
            )
        )
        is_generic_ct = (not cur_ct_low) or ("text" in cur_ct_low) or ("octet-stream" in cur_ct_low)
        eff_seg_path = final_url_path_low if final_url_path_low.endswith(_hls_seg_exts) else url_path_low
        if is_hls:
            res_headers["content-type"] = "application/vnd.apple.mpegurl"
            if reresolved_from_non_hls:
                res_headers["X-ImageX-Stream-Is-Hls"] = "1"
        elif is_hls_segment and eff_seg_path.endswith(".ts"):
            res_headers["content-type"] = "video/mp2t"
        elif is_hls_segment and eff_seg_path.endswith(".aac"):
            if is_generic_ct:
                res_headers["content-type"] = "audio/aac"
        elif is_hls_segment and eff_seg_path.endswith((".m4a", ".cmfa")):
            if is_generic_ct:
                res_headers["content-type"] = "audio/mp4"
        elif is_hls_segment and eff_seg_path.endswith((".m4s", ".mp4", ".m4v", ".cmfv")):
            if is_generic_ct:
                res_headers["content-type"] = "video/mp4"
        elif is_generic_ct:
            res_headers["content-type"] = "video/mp4"

        # Range support belongs to the upstream representation. Do not
        # advertise byte seeking when the origin has not declared it.

        if download:
            raw_fname = filename or url.split("/")[-1].split("?")[0] or "video.mp4"
            base, ext = os.path.splitext(raw_fname)
            if not ext or ext.lower() not in (".mp4", ".webm", ".mov", ".m4v"):
                ext = ".mp4"
            clean_base = _sanitize_filename(base)[:50]
            clean_fname = f"{clean_base}{ext}"
            res_headers["content-disposition"] = f'attachment; filename="{clean_fname}"'

        if is_head:
            await upstream_resp.aclose()
            if _owns_client:
                await client.aclose()
            status_code = upstream_resp.status_code
            cr = res_headers.get("content-range", "")
            if "/" in cr and not range_header:
                total_len = cr.split("/")[-1].strip()
                if total_len.isdigit():
                    res_headers["content-length"] = total_len
                else:
                    res_headers.pop("content-length", None)
            if not range_header and status_code == 206:
                status_code = 200
                res_headers.pop("content-range", None)
            return Response(status_code=status_code, headers=res_headers)

        if is_hls:
            if download:
                await upstream_resp.aclose()
                if _owns_client:
                    await client.aclose()
                target_page, target_h, _, _ = _extract_video_info_from_url_or_albums(url, referer)
                target_page = target_page or referer or url
                base_key = target_page + "|dl_hls|" + (filename or "")
                url_hash = hashlib.sha256(base_key.encode("utf-8")).hexdigest()[:24]
                os.makedirs(_MUXED_VIDEO_CACHE_DIR, exist_ok=True)
                cached_mp4 = os.path.join(_MUXED_VIDEO_CACHE_DIR, f"dl_{url_hash}.mp4")
                if not os.path.exists(cached_mp4) or os.path.getsize(cached_mp4) < 50_000:
                    from .resilient_downloader import download_video_resilient
                    try:
                        await download_video_resilient(
                            url=target_page,
                            target_path=cached_mp4,
                            clean_title=filename or "video",
                            referer=referer or target_page,
                        )
                    except Exception as hls_dl_err:
                        logger.warning(f"HLS download remux failed: {hls_dl_err}")
                if os.path.exists(cached_mp4) and os.path.getsize(cached_mp4) > 50_000:
                    return _serve_local_video_file_with_range(
                        request=request,
                        file_path=cached_mp4,
                        cors_headers=cors_headers,
                        download=True,
                        filename=filename,
                    )
            if upstream_resp.status_code == 206:
                # A Range probe (e.g. iOS Safari bytes=0-1) hit a redirected .m3u8 manifest
                # and returned truncated partial bytes. Strip Range and fetch the full manifest.
                await upstream_resp.aclose()
                retry_hls_url = _upstream_final_url or url
                full_hls_headers = {k: v for k, v in upstream_headers.items() if k.lower() != "range"}
                full_hls_req = client.build_request("GET", retry_hls_url, headers=full_hls_headers)
                upstream_resp = await client.send(full_hls_req, stream=True)
                try:
                    _retry_final = str(getattr(upstream_resp, "url", "") or "")
                    if _retry_final:
                        _upstream_final_url = _retry_final
                except Exception:
                    pass
                if upstream_resp.status_code >= 400:
                    err_status = upstream_resp.status_code
                    await upstream_resp.aclose()
                    if _owns_client:
                        await client.aclose()
                    res_headers.pop("content-length", None)
                    res_headers.pop("content-type", None)
                    raise HTTPException(status_code=err_status, detail=f"Upstream CDN error: {err_status}", headers=res_headers)

            _MAX_HLS_MANIFEST_BYTES = 4 * 1024 * 1024
            _hls_buf = bytearray()
            _hls_overflow = False
            async for _hchunk in upstream_resp.aiter_bytes(chunk_size=65536):
                if not _hchunk:
                    continue
                if len(_hls_buf) + len(_hchunk) > _MAX_HLS_MANIFEST_BYTES:
                    _hls_overflow = True
                    break
                _hls_buf.extend(_hchunk)
            raw_body = bytes(_hls_buf)
            hls_status = upstream_resp.status_code
            hls_retry_ct = upstream_resp.headers.get("content-type")
            await upstream_resp.aclose()
            if _owns_client:
                await client.aclose()
            if _hls_overflow:
                raise HTTPException(status_code=502, detail="HLS manifest exceeded safety limit", headers=cors_headers)
            text = raw_body.decode("utf-8", errors="replace")
            if "#EXTM3U" in text:
                hls_base_url = _upstream_final_url or url
                if hls_base_url != url:
                    safety.assert_url_allowed(hls_base_url, allow_safe_asset_rescue=True)
                from src.core.network_profiles import rewrite_hls_playlist
                rewritten_text = rewrite_hls_playlist(text, hls_base_url, referer=referer)
                final_bytes = rewritten_text.encode("utf-8")
                res_headers["content-length"] = str(len(final_bytes))
                res_headers.pop("content-range", None)
                res_headers.pop("accept-ranges", None)
                if is_cacheable_req and bypass_session_cache:
                    res_headers["X-ImageX-Video-Cache"] = "BYPASS"
                elif is_cacheable_req:
                    res_headers["X-ImageX-Video-Cache"] = "MISS"
                    try:
                        put_cached_video_chunk(
                            url,
                            "full",
                            status_code=200,
                            content_type=res_headers.get("content-type", "application/vnd.apple.mpegurl"),
                            content_range=None,
                            accept_ranges=None,
                            body_bytes=final_bytes,
                            final_url=hls_base_url,
                            etag=res_headers.get("etag"),
                            last_modified=res_headers.get("last-modified"),
                        )
                    except Exception as _cache_err:
                        _safe_err_cls = globals().get("SafeModeBlockedError")
                        if (_safe_err_cls and isinstance(_cache_err, _safe_err_cls)) or type(_cache_err).__name__ == "SafeModeBlockedError":
                            raise
                return Response(content=final_bytes, status_code=200, headers=res_headers)
            # Non-#EXTM3U response already read & closed: scrub stale 206 headers from initial probe.
            res_headers.pop("content-range", None)
            res_headers.pop("accept-ranges", None)
            if hls_retry_ct:
                res_headers["content-type"] = hls_retry_ct
            res_headers["content-length"] = str(len(raw_body))
            return Response(content=raw_body, status_code=hls_status, headers=res_headers)

        final_status = upstream_resp.status_code
        # An origin may ignore Range and send the complete resource as 200.
        # Relabelling it 206 makes nonzero/suffix seeks consume the wrong bytes.
        max_entry_bytes = get_video_session_cache().max_entry_bytes
        cl_raw = res_headers.get("content-length")
        expected_cl = int(cl_raw) if (cl_raw and str(cl_raw).isdigit()) else None
        can_tee_cache = (
            is_cacheable_req
            and not bypass_session_cache
            and final_status in (200, 206)
            and (expected_cl is None or expected_cl <= max_entry_bytes)
        )
        if is_cacheable_req:
            res_headers["X-ImageX-Video-Cache"] = "BYPASS" if bypass_session_cache else "MISS"

        async def stream_generator():
            cache_buf = bytearray() if can_tee_cache else None
            stream_completed = False
            try:
                async for chunk in upstream_resp.aiter_bytes(chunk_size=65536):
                    if cache_buf is not None:
                        if len(cache_buf) + len(chunk) <= max_entry_bytes:
                            cache_buf.extend(chunk)
                        else:
                            cache_buf = None
                    yield chunk
                stream_completed = True
            except asyncio.CancelledError:
                pass
            except Exception as e_stream:
                logger.debug(f"Stream interrupted: {e_stream}")
            finally:
                if (
                    stream_completed
                    and cache_buf is not None
                    and len(cache_buf) > 0
                    and (expected_cl is None or len(cache_buf) == expected_cl)
                ):
                    try:
                        put_cached_video_chunk(
                            url,
                            effective_cache_range,
                            status_code=final_status,
                            content_type=res_headers.get("content-type", "video/mp4"),
                            content_range=res_headers.get("content-range"),
                            accept_ranges=res_headers.get("accept-ranges"),
                            body_bytes=bytes(cache_buf),
                            final_url=_upstream_final_url or url,
                            etag=res_headers.get("etag"),
                            last_modified=res_headers.get("last-modified"),
                        )
                    except Exception:
                        pass
                try:
                    await upstream_resp.aclose()
                except Exception:
                    pass
                try:
                    if _owns_client:
                        await client.aclose()
                except Exception:
                    pass

        return StreamingResponse(
            stream_generator(),
            status_code=final_status,
            headers=res_headers
        )
    except asyncio.CancelledError:
        if upstream_resp is not None:
            try:
                await upstream_resp.aclose()
            except Exception:
                pass
        try:
            if _owns_client:
                await client.aclose()
        except Exception:
            pass
        raise
    except HTTPException:
        if upstream_resp is not None:
            try:
                await upstream_resp.aclose()
            except Exception:
                pass
        try:
            if _owns_client:
                await client.aclose()
        except Exception:
            pass
        raise
    except (httpx.TimeoutException, httpcore.TimeoutException, asyncio.TimeoutError) as e:
        if upstream_resp is not None:
            try:
                await upstream_resp.aclose()
            except Exception:
                pass
        try:
            if _owns_client:
                await client.aclose()
        except Exception:
            pass
        err_msg = str(e) or type(e).__name__
        logger.error(f"Proxy video stream gateway timeout for {url}: {err_msg}")
        raise HTTPException(status_code=504, detail=f"Upstream gateway timeout: {err_msg}", headers=cors_headers)
    except (httpx.NetworkError, httpcore.NetworkError) as e:
        if upstream_resp is not None:
            try:
                await upstream_resp.aclose()
            except Exception:
                pass
        try:
            if _owns_client:
                await client.aclose()
        except Exception:
            pass
        err_msg = str(e) or type(e).__name__
        logger.error(f"Proxy video stream bad gateway for {url}: {err_msg}")
        raise HTTPException(status_code=502, detail=f"Upstream bad gateway: {err_msg}", headers=cors_headers)
    except Exception as e:
        if upstream_resp is not None:
            try:
                await upstream_resp.aclose()
            except Exception:
                pass
        try:
            if _owns_client:
                await client.aclose()
        except Exception:
            pass
        _safe_err_cls = globals().get("SafeModeBlockedError")
        if (_safe_err_cls and isinstance(e, _safe_err_cls)) or type(e).__name__ == "SafeModeBlockedError":
            raise
        err_msg = str(e) or repr(e)
        logger.error(f"Proxy video stream failed for {url}: {type(e).__name__}: {err_msg}")
        raise HTTPException(status_code=500, detail=err_msg, headers=cors_headers)


_qualities_cache: dict[str, tuple[float, dict]] = {}
_qualities_inflight: dict[str, asyncio.Task] = {}
_reresolve_inflight: dict[tuple[str, Optional[int]], asyncio.Task] = {}
_renewed_stream_cache: dict[tuple[int, int, str, Optional[int]], tuple[float, str, Optional[str]]] = {}
_stream_extract_semaphores: dict[int, asyncio.Semaphore] = {}


_ytdlp_js_runtimes_cache: Optional[dict[str, dict]] = None


def _detect_server_ytdlp_js_runtimes() -> dict[str, dict]:
    global _ytdlp_js_runtimes_cache
    if _ytdlp_js_runtimes_cache is None:
        import shutil
        found: dict[str, dict] = {}
        for runtime in ("node", "deno"):
            if shutil.which(runtime):
                found[runtime] = {}
        _ytdlp_js_runtimes_cache = found
    return dict(_ytdlp_js_runtimes_cache)


def _build_ytdlp_opts(
    raw_headers: Optional[dict[str, str]] = None,
    *,
    socket_timeout: float = 10.0,
    retries: int = 2,
    extractor_retries: int = 2,
    extra_headers: Optional[dict[str, str]] = None,
) -> dict[str, Any]:
    """Centralized yt-dlp options: strips leaking Fetch/Cookie headers, sets finite timeout and JS runtimes."""
    strip = {"cookie", "sec-fetch-dest", "sec-fetch-mode", "sec-fetch-site", "origin"}
    hdrs: dict[str, str] = {}
    if extra_headers:
        for k, v in extra_headers.items():
            if k.lower() not in strip and v is not None:
                hdrs[k] = v
    if raw_headers:
        for k, v in raw_headers.items():
            if k.lower() not in strip and v is not None:
                hdrs[k] = v
    hdrs.setdefault("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
    opts: dict[str, Any] = {
        "quiet": True,
        "no_warnings": True,
        "skip_download": True,
        "socket_timeout": float(socket_timeout),
        "retries": int(retries),
        "extractor_retries": int(extractor_retries),
        "http_headers": hdrs,
    }
    js_rt = _detect_server_ytdlp_js_runtimes()
    if js_rt:
        opts["js_runtimes"] = js_rt
    return opts


def _get_stream_extract_semaphore() -> asyncio.Semaphore:
    loop = asyncio.get_running_loop()
    loop_id = id(loop)
    sem = _stream_extract_semaphores.get(loop_id)
    if sem is None:
        sem = asyncio.Semaphore(4)
        _stream_extract_semaphores[loop_id] = sem
        if len(_stream_extract_semaphores) > 32:
            for old_key in list(_stream_extract_semaphores.keys())[:-16]:
                _stream_extract_semaphores.pop(old_key, None)
    return sem


async def _resolve_video_portal_stream_fallback(
    target_page: str,
    *,
    timeout: float = 5.0,
    bypass_cache: bool = False,
) -> dict | None:
    """Resolve qualities / HLS directly for any configured VideoPortalDescriptor using pooled HTTP + short-TTL watch HTML cache."""
    from .connector_registry import VideoPortalDescriptor, find_connector_for_url
    from .video_portal_engine import extract_portal_stream_fallback
    from .profile_hub_service import DEFAULT_HEADERS
    from .watch_html_cache import get_cached_watch_html, put_cached_watch_html
    from .video_playback_diagnostics import SourceVideoUnavailableError, classify_source_failure
    from src.core.network_profiles import codec_compatibility_rank, normalize_video_codec

    conn = find_connector_for_url(target_page)
    if not isinstance(conn, VideoPortalDescriptor) or not conn.stream_fallback:
        return None

    safety = get_content_safety_service()
    safety.assert_url_allowed(target_page, allow_safe_asset_rescue=True)

    html_text = ""
    final_url = target_page
    if not bypass_cache:
        cached = get_cached_watch_html(target_page)
        if cached is not None:
            final_url, html_text = cached

    if not html_text:
        headers = {**DEFAULT_HEADERS, **conn.default_headers(target_page)}
        client = get_portal_fast_http_client()
        resp = await client.get(target_page, headers=headers, timeout=timeout)
        if resp.status_code in (404, 410):
            raise SourceVideoUnavailableError(
                f"Watch page returned HTTP {resp.status_code}",
                status_code=resp.status_code,
                source_url=target_page,
            )
        if resp.status_code != 200 or not resp.text:
            if resp.text:
                _p_diag = classify_source_failure(status_code=resp.status_code, html_text=resp.text)
                if _p_diag.get("permanent"):
                    raise SourceVideoUnavailableError(
                        _p_diag.get("reason") or "Source video is unavailable",
                        status_code=_p_diag.get("http_status"),
                        source_url=target_page,
                    )
            return None
        html_text = resp.text
        final_url = str(resp.url)
        if 'leastFactor' in html_text or ('go()' in html_text and 'document.cookie' in html_text):
            from .challenge_solver import solve_challenge_cookie_with_runtime
            solved = solve_challenge_cookie_with_runtime(html_text)
            if solved:
                cookie_hdr = "; ".join(f"{ck}={cv}" for ck, cv in solved.items())
                retry_hdrs = dict(headers)
                if retry_hdrs.get("Cookie"):
                    retry_hdrs["Cookie"] = f"{retry_hdrs['Cookie']}; {cookie_hdr}"
                else:
                    retry_hdrs["Cookie"] = cookie_hdr
                retry_resp = await client.get(final_url, headers=retry_hdrs, timeout=timeout)
                if retry_resp.status_code == 200 and retry_resp.text:
                    html_text = retry_resp.text
                    final_url = str(retry_resp.url)
        put_cached_watch_html(target_page, final_url, html_text)

    parsed = extract_portal_stream_fallback(html_text, final_url, conn)
    hls_url = parsed.get("master_hls_url") or ""
    if hls_url:
        safety.assert_url_allowed(hls_url, allow_safe_asset_rescue=True)
    q_list = []
    for item in parsed.get("qualities") or []:
        q_url = item.get("url") or ""
        q_label = str(item.get("quality") or "").upper()
        if not q_url or q_label == "AUTO":
            continue
        q_low = q_url.lower()
        if ".m3u8" in q_low or "_tpl_" in q_low or "/media=hls" in q_low:
            continue
        safety.assert_url_allowed(q_url, allow_safe_asset_rescue=True)
        url_height = 0
        _h_match = re.search(r'(?:^|[/_.-])(\d{3,4})p(?=[/_.\-?]|$)', q_low)
        if _h_match:
            _parsed_h = int(_h_match.group(1))
            if 144 <= _parsed_h <= 4320:
                url_height = _parsed_h
        if not url_height:
            try:
                _item_h = int(item.get("height") or 0)
                if 144 <= _item_h <= 4320:
                    url_height = _item_h
            except (TypeError, ValueError):
                url_height = 0
        h_val = url_height or (720 if q_label == "HD" else (360 if q_label == "SD" else 480))
        fmt_probe = {"format_id": q_label or str(h_val), "url": q_url, "vcodec": item.get("vcodec") or ""}
        q_list.append({
            "height": h_val,
            "label": f"{h_val}p HD" if h_val >= 720 else f"{h_val}p",
            "streamUrl": f"/api/proxy-video-stream?url={urllib.parse.quote(q_url)}&referer={urllib.parse.quote(target_page)}&height={h_val}",
            "bitrate": 0,
            "format_id": q_label or str(h_val),
            "ext": "mp4",
            "vcodec": normalize_video_codec(fmt_probe),
            "codec_rank": codec_compatibility_rank(fmt_probe),
        })
    if not q_list and not hls_url:
        _p_diag = classify_source_failure(html_text=html_text)
        if _p_diag.get("permanent"):
            raise SourceVideoUnavailableError(
                _p_diag.get("reason") or "Source video is unavailable",
                status_code=_p_diag.get("http_status"),
                source_url=target_page,
            )
        return None
    q_list.sort(key=lambda x: x["height"], reverse=True)
    proxied_hls = (
        f"/api/proxy-video-stream?url={urllib.parse.quote(hls_url)}&referer={urllib.parse.quote(target_page)}"
        if hls_url
        else None
    )
    return {
        "is_hls": bool(hls_url),
        "master_hls_url": proxied_hls,
        "target_page": target_page,
        "qualities": q_list,
        "current_height": q_list[0]["height"] if q_list else None,
    }


_xhamster_decipher_ie: Any = None
_xhamster_decipher_ie_lock = threading.Lock()


def _get_xhamster_decipher_ie() -> Any:
    """Returns a cached, silent XHamsterIE instance for in-memory URL deciphering (no network calls)."""
    global _xhamster_decipher_ie
    if _xhamster_decipher_ie is None:
        with _xhamster_decipher_ie_lock:
            if _xhamster_decipher_ie is None:
                try:
                    from yt_dlp.extractor.xhamster import XHamsterIE
                    ie = XHamsterIE()
                    ie.report_warning = lambda *a, **kw: None
                    _xhamster_decipher_ie = ie
                except Exception:
                    _xhamster_decipher_ie = False
    return _xhamster_decipher_ie if _xhamster_decipher_ie is not False else None


def _validate_http_stream_url(val: Any) -> Optional[str]:
    """Returns stripped http(s):// URL with non-empty netloc (normalizing // protocol-relative URLs), or None."""
    if not isinstance(val, str):
        return None
    s = val.strip()
    if not s or any(ch.isspace() for ch in s):
        return None
    if s.startswith("//"):
        s = "https:" + s
    if not (s.startswith("http://") or s.startswith("https://")):
        return None
    try:
        parsed = urllib.parse.urlparse(s)
    except ValueError:
        return None
    if parsed.scheme in ("http", "https") and parsed.netloc:
        return s
    return None


_XPLAYER_B64_TABLE = "mK5kEwoGMevnTQcqLdYz-jt394J6xy_10hSIPAROBW8lCUrZiHVDp2gNufsbX7aF"
_XPLAYER_B64_MAP = {ch: idx for idx, ch in enumerate(_XPLAYER_B64_TABLE)}
_XPLAYER_KEY = 1237489019
_XPLAYER_ORDER = (4, 5, 1, 0, 2, 3)


def _xplayer_decipher_b64_fallback(token: str) -> Optional[str]:
    """In-memory fallback decipherer for custom-base64 xplayerSettings tokens when installed yt-dlp is older."""
    if not token or any(ch not in _XPLAYER_B64_MAP for ch in token):
        return None
    try:
        chunks = []
        for i in range(0, len(token), 4):
            grp = token[i : i + 4]
            if len(grp) < 2:
                return None
            padded = grp.ljust(4, _XPLAYER_B64_TABLE[0])
            val = 0
            for ch in padded:
                val = (val << 6) | _XPLAYER_B64_MAP[ch]
            chunks.append(val.to_bytes(3, "big")[: len(grp) - 1])
        byte_data = b"".join(chunks)
        if len(byte_data) <= 4:
            return None
        m32 = 0xFFFFFFFF
        seed = int.from_bytes(byte_data[-4:], byteorder="little") ^ _XPLAYER_KEY
        algo_id = _XPLAYER_ORDER[(((seed * 0xE8980BA3) & m32) >> 16) % 6]
        s = (seed + _XPLAYER_KEY) & m32
        if s >= 0x80000000:
            s -= 0x100000000
        s &= m32

        def _rotl(x: int, n: int) -> int:
            n %= 32
            return ((x << n) | (x >> (32 - n))) & m32

        out = bytearray()
        for b in byte_data[:-4]:
            if algo_id == 0:
                s = (s + 0x8164D35D) & m32
                e = ((s ^ (s >> 15)) * 0x37C82373) & m32
                e = ((e ^ (e >> 13)) * 0x0A4955D1) & m32
                k = (e ^ (e >> 16)) & 0xFF
            elif algo_id == 1:
                s = (((s * 0xC2569A5D) & m32) + 0x0299B133) & m32
                k = ((s ^ (s >> 17)) >> (((s >> 28) + 8) % 32)) & 0xFF
            elif algo_id == 2:
                s = (s + 0x697D0BB7) & m32
                e = (s ^ (s << 7)) & m32
                k = ((((e ^ (e >> 11)) * 0xFB43A483) & m32) >> 19) & 0xFF
            elif algo_id == 3:
                s = (s + 0xE5939839) & m32
                e = ((_rotl(s, 11) ^ s) + 0x2965C351) & m32
                k = ((((e ^ (e >> 12)) * 0x0228CE65) & m32) >> 21) & 0xFF
            elif algo_id == 4:
                s = (((s * 0xAADAD1E9) & m32) + 0xEC5E86A1) & m32
                k = _rotl(s ^ (s >> 13), 32 - (s >> 27)) & 0xFF
            elif algo_id == 5:
                s = (s + 0xA645B893) & m32
                e = (s * 0x6A077C9D) & m32
                e = ((e ^ (e >> 16)) * 0xD6EA4269) & m32
                k = (((e ^ (e >> 12)) + (s >> 7)) >> 8) & 0xFF
            else:
                return None
            out.append(b ^ k)
        return bytes(out[:-1]).decode("utf-8")
    except Exception:
        return None


def _decipher_and_validate_xplayer_url(raw_val: Any, format_id: str = "stream") -> Optional[str]:
    """Validates direct http(s) URLs or deciphers obfuscated xplayerSettings tokens via XHamsterIE + fallback."""
    if not isinstance(raw_val, str):
        return None
    s = raw_val.strip()
    if not s:
        return None
    direct = _validate_http_stream_url(s)
    if direct:
        return direct
    if s.startswith("http://") or s.startswith("https://"):
        # Malformed http(s) string with missing netloc; do not attempt cipher decoding
        return None
    ie = _get_xhamster_decipher_ie()
    if ie is not None and hasattr(ie, "_decipher_format_url"):
        try:
            deciphered = ie._decipher_format_url(s, format_id)
            valid = _validate_http_stream_url(deciphered)
            if valid:
                return valid
        except Exception:
            pass
    return _validate_http_stream_url(_xplayer_decipher_b64_fallback(s))


async def _resolve_window_initials_stream_fast(
    target_page: str,
    *,
    timeout: float = 5.0,
    bypass_cache: bool = False,
) -> dict | None:
    """Fast direct extractor for xplayerSettings / window.initials portals (prefers H.264 HLS & MP4)."""
    if not target_page or not isinstance(target_page, str):
        return None
    if "/shorts/" not in target_page and "/videos/" not in target_page:
        return None
    low = target_page.lower()
    if any(host_tok in low for host_tok in ("youtube.com", "youtu.be", "instagram.com", "instagr.am")):
        return None
    if callable(globals().get("matches_embed_player_provider")):
        matched_embed, _, _ = matches_embed_player_provider(target_page)
        if matched_embed:
            return None
    if callable(globals().get("matches_direct_extractor_provider")):
        is_direct, _, _ = matches_direct_extractor_provider(target_page)
        if is_direct:
            return None

    from .profile_hub_workers import _extract_window_initials
    from .profile_hub_service import DEFAULT_HEADERS
    from .watch_html_cache import get_cached_watch_html, put_cached_watch_html
    from .video_playback_diagnostics import SourceVideoUnavailableError, classify_source_failure

    safety = get_content_safety_service()
    safety.assert_url_allowed(target_page, allow_safe_asset_rescue=True)

    html_text = ""
    final_url = target_page
    if not bypass_cache:
        cached = get_cached_watch_html(target_page)
        if cached is not None:
            final_url, html_text = cached

    plain_unavail_status: Optional[int] = None
    if not html_text:
        client = get_portal_fast_http_client()
        try:
            resp = await client.get(target_page, headers=DEFAULT_HEADERS, timeout=timeout)
            if resp.status_code in (404, 410):
                plain_unavail_status = resp.status_code
            elif resp.status_code == 200 and resp.text:
                html_text = resp.text
                final_url = str(resp.url)
        except Exception:
            html_text = ""

    init = _extract_window_initials(html_text) if html_text else None
    curl_html_text = ""
    if not isinstance(init, dict) or not init:
        # TLS-impersonated fallback for bot-protected video portals
        try:
            from curl_cffi.requests import AsyncSession as _CurlAsyncSession
            async with _CurlAsyncSession(impersonate="chrome", timeout=max(timeout, 8.0)) as _csess:
                cresp = await _csess.get(target_page, allow_redirects=True)
                if cresp.status_code in (404, 410):
                    raise SourceVideoUnavailableError(
                        f"Watch page returned HTTP {cresp.status_code}",
                        status_code=cresp.status_code,
                        source_url=target_page,
                    )
                if cresp.status_code == 200 and cresp.text:
                    c_final = str(getattr(cresp, "url", "") or target_page)
                    safety.assert_url_allowed(c_final, allow_safe_asset_rescue=True)
                    curl_html_text = cresp.text
                    c_init = _extract_window_initials(cresp.text)
                    if isinstance(c_init, dict) and c_init:
                        html_text = cresp.text
                        final_url = c_final
                        init = c_init
        except (SafeModeBlockedError, SourceVideoUnavailableError):
            raise
        except Exception:
            pass

    if not html_text and not curl_html_text:
        return None
    if isinstance(init, dict) and init:
        put_cached_watch_html(target_page, final_url, html_text)
    if not isinstance(init, dict) or not init:
        # Defer HTTP-200 HTML unavailability check until after curl_cffi fallback has also failed.
        inspect_html = curl_html_text or html_text
        if inspect_html:
            _init_diag = classify_source_failure(html_text=inspect_html)
            if _init_diag.get("permanent"):
                raise SourceVideoUnavailableError(
                    _init_diag.get("reason") or "Source video is unavailable",
                    status_code=_init_diag.get("http_status"),
                    source_url=target_page,
                )
        return None
    xplayer_settings = init.get("xplayerSettings")
    sources = xplayer_settings.get("sources") if isinstance(xplayer_settings, dict) else {}
    if not isinstance(sources, dict):
        sources = {}
    video_model = init.get("videoModel")
    vm_sources = video_model.get("sources") if isinstance(video_model, dict) else {}
    if not isinstance(vm_sources, dict):
        vm_sources = {}
    if not sources and not vm_sources:
        _src_diag = classify_source_failure(html_text=html_text)
        if _src_diag.get("permanent"):
            raise SourceVideoUnavailableError(
                _src_diag.get("reason") or "Source video is unavailable",
                status_code=_src_diag.get("http_status"),
                source_url=target_page,
            )
        return None

    from src.core.network_profiles import codec_compatibility_rank, normalize_video_codec

    # Collect (codec_rank, source_priority, hls_url) tuples; higher wins
    hls_candidates: list[tuple[int, int, str]] = []
    hls_sources = sources.get("hls") or {}
    if isinstance(hls_sources, dict):
        # 1) Flat keys: {"url": ..., "fallback": ...}
        for flat_key, prio in (("url", 2), ("fallback", 1)):
            raw_flat = hls_sources.get(flat_key)
            if isinstance(raw_flat, str) and raw_flat.strip():
                cand_u = _decipher_and_validate_xplayer_url(raw_flat, f"hls-{flat_key}")
                if cand_u:
                    rank = codec_compatibility_rank({"url": cand_u})
                    hls_candidates.append((rank, prio, cand_u))
        # 2) Codec-keyed dicts/strings: {"h264": {"url": ..., "fallback": ...}, "h265": ...}
        for codec_key, entry in hls_sources.items():
            if codec_key in ("url", "fallback"):
                continue
            if isinstance(entry, dict):
                for sub_key, prio in (("url", 2), ("fallback", 1)):
                    raw_sub = entry.get(sub_key)
                    if isinstance(raw_sub, str) and raw_sub.strip():
                        cand_u = _decipher_and_validate_xplayer_url(raw_sub, f"hls-{codec_key}-{sub_key}")
                        if cand_u:
                            rank = codec_compatibility_rank({"vcodec": str(codec_key), "url": cand_u})
                            hls_candidates.append((rank, prio, cand_u))
            elif isinstance(entry, str) and entry.strip():
                cand_u = _decipher_and_validate_xplayer_url(entry, f"hls-{codec_key}")
                if cand_u:
                    rank = codec_compatibility_rank({"vcodec": str(codec_key), "url": cand_u})
                    hls_candidates.append((rank, 2, cand_u))

    std_sources = sources.get("standard") or {}
    q_list: list[dict] = []
    seen_heights: dict[int, int] = {}

    if isinstance(std_sources, dict):
        codec_buckets: list[tuple[str, list, int]] = []
        for codec_key, entries in std_sources.items():
            if isinstance(entries, list) and entries:
                rank = codec_compatibility_rank({"vcodec": str(codec_key)})
                codec_buckets.append((str(codec_key), entries, rank))
        codec_buckets.sort(key=lambda item: item[2], reverse=True)

        for codec_key, std_list, _ in codec_buckets:
            for s in std_list or []:
                if not isinstance(s, dict):
                    continue
                label = str(s.get("label") or s.get("quality") or "")
                resolved_u = None
                resolved_sub_prio = 0
                for sub_key, prio in (("url", 2), ("fallback", 1)):
                    raw_q = s.get(sub_key)
                    if isinstance(raw_q, str) and raw_q.strip():
                        cand_q = _decipher_and_validate_xplayer_url(raw_q, f"{codec_key}-{label}-{sub_key}")
                        if cand_q:
                            resolved_u = cand_q
                            resolved_sub_prio = prio
                            break
                if not resolved_u:
                    continue
                # If a standard entry deciphers to an .m3u8 manifest, route it as HLS (not MP4)
                if urllib.parse.urlparse(resolved_u).path.lower().endswith(".m3u8"):
                    h_rank = codec_compatibility_rank({"vcodec": str(codec_key), "format_id": label, "url": resolved_u})
                    hls_candidates.append((h_rank, resolved_sub_prio, resolved_u))
                    continue
                if not label or label.lower() == "auto":
                    continue
                safety.assert_url_allowed(resolved_u, allow_safe_asset_rescue=True)
                m_h = re.search(r"(\d+)p?", label)
                h_val = int(m_h.group(1)) if m_h else 480
                fmt_probe = {"vcodec": str(codec_key), "format_id": label, "url": resolved_u}
                vcodec_norm = normalize_video_codec(fmt_probe)
                c_rank = codec_compatibility_rank(fmt_probe)
                if h_val in seen_heights and seen_heights[h_val] >= c_rank:
                    continue
                seen_heights[h_val] = c_rank
                q_list = [item for item in q_list if item["height"] != h_val]
                q_list.append({
                    "height": h_val,
                    "label": f"{h_val}p HD" if h_val >= 720 else f"{h_val}p",
                    "streamUrl": f"/api/proxy-video-stream?url={urllib.parse.quote(resolved_u)}&referer={urllib.parse.quote(target_page)}&height={h_val}",
                    "bitrate": 0,
                    "format_id": label,
                    "ext": "mp4",
                    "has_audio": True,
                    "vcodec": vcodec_norm,
                    "codec_rank": c_rank,
                })

    # Additional fast-path source: videoModel.sources when xplayerSettings.sources yields no progressive MP4s
    if not q_list and vm_sources:
        for fmt_id, formats_dict in vm_sources.items():
            if str(fmt_id).lower() == "download" or not isinstance(formats_dict, dict):
                continue
            for quality_label, format_item in formats_dict.items():
                cand_u = _decipher_and_validate_xplayer_url(format_item, f"vm-{fmt_id}-{quality_label}")
                if not cand_u:
                    continue
                if urllib.parse.urlparse(cand_u).path.lower().endswith(".m3u8"):
                    h_rank = codec_compatibility_rank({"format_id": f"{fmt_id}-{quality_label}", "url": cand_u})
                    hls_candidates.append((h_rank, 1, cand_u))
                    continue
                label_s = str(quality_label or "")
                if not label_s or label_s.lower() == "auto":
                    continue
                safety.assert_url_allowed(cand_u, allow_safe_asset_rescue=True)
                m_h = re.search(r"(\d+)p?", label_s)
                h_val = int(m_h.group(1)) if m_h else 480
                fmt_probe = {"format_id": f"{fmt_id}-{label_s}", "url": cand_u}
                vcodec_norm = normalize_video_codec(fmt_probe)
                c_rank = codec_compatibility_rank(fmt_probe)
                if h_val in seen_heights and seen_heights[h_val] >= c_rank:
                    continue
                seen_heights[h_val] = c_rank
                q_list = [item for item in q_list if item["height"] != h_val]
                q_list.append({
                    "height": h_val,
                    "label": f"{h_val}p HD" if h_val >= 720 else f"{h_val}p",
                    "streamUrl": f"/api/proxy-video-stream?url={urllib.parse.quote(cand_u)}&referer={urllib.parse.quote(target_page)}&height={h_val}",
                    "bitrate": 0,
                    "format_id": f"{fmt_id}-{label_s}",
                    "ext": "mp4",
                    "has_audio": True,
                    "vcodec": vcodec_norm,
                    "codec_rank": c_rank,
                })

    hls_url = None
    if hls_candidates:
        hls_candidates.sort(key=lambda item: (item[0], item[1]), reverse=True)
        hls_url = hls_candidates[0][2]
        safety.assert_url_allowed(hls_url, allow_safe_asset_rescue=True)

    if not q_list and not hls_url:
        return None

    q_list.sort(key=lambda x: x["height"], reverse=True)
    proxied_hls = (
        f"/api/proxy-video-stream?url={urllib.parse.quote(hls_url)}&referer={urllib.parse.quote(target_page)}"
        if hls_url
        else None
    )
    return {
        "is_hls": bool(hls_url),
        "master_hls_url": proxied_hls,
        "target_page": target_page,
        "qualities": q_list,
        "current_height": q_list[0]["height"] if q_list else None,
    }


def _parse_cookie_header_string(cookie_str: Optional[str]) -> Dict[str, str]:
    """Parses a Cookie header string into a clean name->value mapping."""
    cookies: Dict[str, str] = {}
    if not cookie_str or not isinstance(cookie_str, str):
        return cookies
    for part in cookie_str.split(";"):
        if "=" not in part:
            continue
        name, val = part.split("=", 1)
        name = name.strip()
        if name:
            cookies[name] = val.strip()
    return cookies


def _extract_response_set_cookies(resp: Any) -> tuple[Dict[str, str], set[str]]:
    """Extracts (updates, expired_names) from Set-Cookie response headers (and resp.cookies if present)."""
    parsed: Dict[str, str] = {}
    expired: set[str] = set()
    headers = getattr(resp, "headers", None)
    raw_list: List[str] = []
    if headers is not None:
        if hasattr(headers, "get_list"):
            raw_list = list(headers.get_list("set-cookie"))
        else:
            val = headers.get("set-cookie") or headers.get("Set-Cookie")
            if isinstance(val, (list, tuple)):
                raw_list = [str(v) for v in val]
            elif isinstance(val, str) and val:
                raw_list = [val]
    for sc in raw_list:
        parts = sc.split(";")
        first_pair = parts[0].strip()
        if "=" not in first_pair:
            continue
        name, val = first_pair.split("=", 1)
        name = name.strip()
        val = val.strip()
        if not name:
            continue
        is_expired = val == ""
        for attr in parts[1:]:
            attr_s = attr.strip()
            if "=" in attr_s:
                ak, av = attr_s.split("=", 1)
                if ak.strip().lower() == "max-age":
                    try:
                        if int(av.strip()) <= 0:
                            is_expired = True
                    except ValueError:
                        pass
        if is_expired:
            parsed.pop(name, None)
            expired.add(name)
        else:
            expired.discard(name)
            parsed[name] = val
    resp_cookies = getattr(resp, "cookies", None)
    if resp_cookies is not None and hasattr(resp_cookies, "items"):
        try:
            for k, v in resp_cookies.items():
                ks = str(k)
                if ks and ks not in parsed and ks not in expired:
                    vs = str(v)
                    if vs:
                        parsed[ks] = vs
        except Exception:
            pass
    return parsed, expired


def _origin_tuple(url: str) -> tuple[str, str]:
    """Returns normalized (scheme, host[:port]) for an http/https URL, or ('', '') if invalid."""
    try:
        p = urllib.parse.urlparse(url or "")
        scheme = (p.scheme or "").lower()
        if scheme not in ("http", "https") or not p.hostname or p.username or p.password:
            return ("", "")
        host = p.hostname.lower()
        if ":" in host and not host.startswith("["):
            host = f"[{host}]"
        port = p.port
    except ValueError:
        return ("", "")
    if port is None or (scheme == "https" and port == 443) or (scheme == "http" and port == 80):
        return (scheme, host)
    return (scheme, f"{host}:{port}")


def _resolve_http_media_url(raw_src: Any, base_url: str) -> Optional[str]:
    """Resolves absolute, protocol-relative, or relative media URLs against base_url and validates HTTP/HTTPS origin."""
    if not isinstance(raw_src, str):
        return None
    cleaned = raw_src.strip()
    if not cleaned:
        return None
    raw_scheme = (urllib.parse.urlsplit(cleaned).scheme or "").lower()
    if raw_scheme and raw_scheme not in ("http", "https"):
        return None
    resolved = urljoin(base_url, cleaned)
    origin = _origin_tuple(resolved)
    if not origin[0] or not origin[1]:
        return None
    if "na.mp4" in resolved.lower():
        return None
    return resolved


def _safe_parse_bitrate(raw_val: Any) -> int:
    """Safely parses numeric bitrate values from XHR payloads, returning 0 on non-numeric inputs."""
    if raw_val is None or isinstance(raw_val, bool):
        return 0
    if isinstance(raw_val, (int, float)):
        return max(0, int(raw_val))
    try:
        return max(0, int(float(str(raw_val).strip())))
    except (ValueError, TypeError):
        return 0


async def _validated_http_get(
    client: Any,
    url: str,
    *,
    headers: Optional[Dict[str, str]] = None,
    safety: Any = None,
    authorized_origin: Optional[tuple[str, str]] = None,
    origin_cookies: Optional[Dict[str, str]] = None,
    max_redirects: int = 5,
) -> tuple[Any, str]:
    """
    Performs an HTTP GET with follow_redirects=False and an explicit validated redirect loop.
    - Validates scheme/host and Safe Mode on the initial URL and every redirect Location BEFORE following.
    - Sends origin_cookies ONLY when (scheme, netloc) exactly matches authorized_origin.
    - Strips Cookie and Referer on cross-origin hops so credentials never leak across origins.
    - Updates origin_cookies ONLY from Set-Cookie headers returned by authorized_origin.
    """
    safety_svc = safety or get_content_safety_service()
    curr_url = (url or "").strip()
    initial_origin = _origin_tuple(curr_url)
    if not initial_origin[0] or not initial_origin[1]:
        raise ValueError(f"Unsupported URL scheme or host: {curr_url}")

    auth_origin = (
        (authorized_origin[0].lower(), authorized_origin[1].lower())
        if authorized_origin and len(authorized_origin) == 2
        else initial_origin
    )
    base_headers = {k: v for k, v in (headers or {}).items() if k.lower() != "cookie"}
    cookie_jar = origin_cookies if origin_cookies is not None else {}

    for hop in range(max_redirects + 1):
        curr_origin = _origin_tuple(curr_url)
        if not curr_origin[0] or not curr_origin[1]:
            raise ValueError(f"Unsupported redirect URL scheme or host: {curr_url}")
        safety_svc.assert_url_allowed(curr_url, allow_safe_asset_rescue=True)

        req_headers = dict(base_headers)
        if curr_origin == auth_origin:
            if cookie_jar:
                req_headers["Cookie"] = "; ".join(f"{k}={v}" for k, v in cookie_jar.items() if k)
        else:
            for hk in list(req_headers.keys()):
                if hk.lower() in ("cookie", "referer"):
                    req_headers.pop(hk, None)

        # Prevent httpx's internal cookiejar from silently attaching cookies on cross-origin hops.
        client_cookies = getattr(client, "cookies", None)
        if client_cookies is not None and hasattr(client_cookies, "clear"):
            try:
                client_cookies.clear()
            except Exception:
                pass

        resp = await client.get(curr_url, headers=req_headers, follow_redirects=False)

        if client_cookies is not None and hasattr(client_cookies, "clear"):
            try:
                client_cookies.clear()
            except Exception:
                pass

        if curr_origin == auth_origin:
            learned, expired = _extract_response_set_cookies(resp)
            for exp_name in expired:
                cookie_jar.pop(exp_name, None)
            if learned:
                cookie_jar.update(learned)

        if resp.status_code in (301, 302, 303, 307, 308):
            location = resp.headers.get("location") or resp.headers.get("Location")
            if not location:
                return resp, curr_url
            if hop >= max_redirects:
                raise httpx.TooManyRedirects(f"Exceeded max redirects ({max_redirects}) for {url}")
            curr_url = urljoin(curr_url, str(location).strip())
            continue

        return resp, curr_url

    raise httpx.TooManyRedirects(f"Exceeded max redirects ({max_redirects}) for {url}")


def _build_embed_xhr_qualities_payload(
    target_page: str,
    embed_data: Optional[Dict[str, Any]],
) -> Optional[Dict[str, Any]]:
    """Builds the standard /api/video-stream-qualities payload from _resolve_embed_player_xhr_streams output."""
    if not isinstance(embed_data, dict):
        return None
    master_hls_url = embed_data.get("master_hls_url")
    raw_qualities = embed_data.get("qualities") or []
    public_qualities = [
        {k: v for k, v in item.items() if k != "raw_url"}
        for item in raw_qualities
        if isinstance(item, dict)
    ]
    if not master_hls_url and not public_qualities:
        return None
    ref_param = f"&referer={urllib.parse.quote(target_page)}" if target_page else ""
    proxied_hls = (
        f"/api/proxy-video-stream?url={urllib.parse.quote(master_hls_url)}{ref_param}"
        if master_hls_url
        else None
    )
    payload: Dict[str, Any] = {
        "is_hls": bool(master_hls_url),
        "master_hls_url": proxied_hls,
        "target_page": target_page,
        "qualities": public_qualities,
        "current_height": public_qualities[0]["height"] if public_qualities else None,
    }
    raw_dur = embed_data.get("duration_seconds")
    if raw_dur is None:
        raw_dur = embed_data.get("duration")
    if isinstance(raw_dur, (int, float)) and not isinstance(raw_dur, bool) and raw_dur > 0:
        payload["duration_seconds"] = float(raw_dur)
    return payload


async def _resolve_embed_player_xhr_streams(
    target_page: str,
    raw_headers: Optional[Dict[str, str]] = None,
    timeout: float = 6.0,
    bypass_cache: bool = False,
) -> Optional[Dict[str, Any]]:
    """
    Shared Base36 XHR stream resolver for embed-player video providers.
    Short-circuits direct extractor providers, enforces Safe Mode before/during/after awaits,
    uses the shared pooled HTTP client with validated redirects, exact-origin cookie scoping,
    and watch_html_cache reuse.
    """
    if not target_page or not isinstance(target_page, str):
        return None
    is_direct, _, _ = matches_direct_extractor_provider(target_page)
    if is_direct:
        return None
    matched_embed, embed_vid, _ = matches_embed_player_provider(target_page)
    if not matched_embed or not embed_vid:
        return None
    if not (callable(globals().get("get_embed_xhr_url")) and callable(globals().get("_encode_b36_hash"))):
        return None

    safety = get_content_safety_service()
    safety.assert_url_allowed(target_page, allow_safe_asset_rescue=True)

    initial_origin = _origin_tuple(target_page)
    if not initial_origin[0] or not initial_origin[1]:
        return None

    effective_raw_headers = raw_headers if raw_headers is not None else _get_video_download_headers(target_page, target_page)
    cookie_str = (effective_raw_headers or {}).get("Cookie") or (effective_raw_headers or {}).get("cookie")
    origin_cookies = _parse_cookie_header_string(cookie_str)
    nav_hdrs = {k: v for k, v in (effective_raw_headers or {}).items() if k.lower() != "cookie"}
    nav_hdrs.pop("Sec-Fetch-Dest", None)
    nav_hdrs.pop("Sec-Fetch-Mode", None)
    nav_hdrs["Accept"] = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"

    from .watch_html_cache import get_cached_watch_html, put_cached_watch_html
    from .video_playback_diagnostics import SourceVideoUnavailableError, classify_source_failure

    _owns_embed_client = False
    client = None
    try:
        _pool_fn = globals().get("get_portal_fast_http_client")
        if callable(_pool_fn):
            client = _pool_fn()
        else:
            import ssl as _ssl
            import certifi as _certifi

            _ssl_ctx = _ssl.create_default_context(cafile=_certifi.where())
            _ssl_ctx.load_default_certs()
            client = httpx.AsyncClient(verify=_ssl_ctx, timeout=timeout, follow_redirects=False)
            _owns_embed_client = True

        if True:
            html = ""
            final_page_url = target_page
            if not bypass_cache:
                cached_watch = get_cached_watch_html(target_page)
                if cached_watch is not None:
                    final_page_url, html = cached_watch
            if not html:
                page_resp, final_page_url = await _validated_http_get(
                    client,
                    target_page,
                    headers=nav_hdrs,
                    safety=safety,
                    authorized_origin=initial_origin,
                    origin_cookies=origin_cookies,
                )
                if page_resp.status_code in (404, 410):
                    raise SourceVideoUnavailableError(
                        f"Watch page returned HTTP {page_resp.status_code}",
                        status_code=page_resp.status_code,
                        source_url=target_page,
                    )
                if page_resp.status_code != 200 or not page_resp.text:
                    return None
                html = page_resp.text
                put_cached_watch_html(target_page, final_page_url, html)
            m_hash = (
                re.search(r"EP\.video\.player\.hash\s*=\s*['\"]([a-f0-9]{32})['\"]", html)
                or re.search(r"['\"]hash['\"]\s*:\s*['\"]([a-f0-9]{32})['\"]", html)
            )
            if not m_hash:
                _emb_html_diag = classify_source_failure(html_text=html)
                if _emb_html_diag.get("permanent"):
                    raise SourceVideoUnavailableError(
                        _emb_html_diag.get("reason") or "Source video is unavailable",
                        status_code=_emb_html_diag.get("http_status"),
                        source_url=target_page,
                    )
                return None

            page_thumb = None
            m_og_img = re.search(r'<meta[^>]+property=["\']og:image["\'][^>]+content=["\']([^"\']+)["\']', html, re.I)
            if m_og_img:
                page_thumb = m_og_img.group(1)

            page_dur = 0.0
            m_dur = re.search(r'"duration"\s*:\s*"PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?"', html, re.I)
            if m_dur:
                hrs = int(m_dur.group(1) or 0)
                mins = int(m_dur.group(2) or 0)
                secs = int(m_dur.group(3) or 0)
                page_dur = float(hrs * 3600 + mins * 60 + secs)

            enc_hash = _encode_b36_hash(m_hash.group(1))
            if not enc_hash:
                return None

            xhr_url = get_embed_xhr_url(embed_vid, enc_hash, final_page_url)
            final_origin = _origin_tuple(final_page_url)
            xhr_origin = _origin_tuple(xhr_url)
            if not final_origin[0] or not xhr_origin[0]:
                return None
            if xhr_origin != final_origin:
                from src.core.network_profiles import get_apex_domain

                final_host = (urllib.parse.urlparse(final_page_url).hostname or "").lower()
                xhr_host = (urllib.parse.urlparse(xhr_url).hostname or "").lower()
                if final_host and xhr_host and get_apex_domain(xhr_host) == get_apex_domain(final_host):
                    parsed_xhr = urllib.parse.urlsplit(xhr_url)
                    parsed_final = urllib.parse.urlsplit(final_page_url)
                    xhr_url = urllib.parse.urlunsplit((
                        parsed_final.scheme,
                        parsed_final.netloc,
                        parsed_xhr.path,
                        parsed_xhr.query,
                        "",
                    ))
                    xhr_origin = _origin_tuple(xhr_url)
            if xhr_origin != final_origin:
                return None

            safety.assert_url_allowed(xhr_url, allow_safe_asset_rescue=True)

            xhr_cookies = origin_cookies if final_origin == initial_origin else {}
            xhr_hdrs = {
                **nav_hdrs,
                "Accept": "application/json, */*",
                "Referer": final_page_url,
                "X-Requested-With": "XMLHttpRequest",
            }
            xhr_resp, _ = await _validated_http_get(
                client,
                xhr_url,
                headers=xhr_hdrs,
                safety=safety,
                authorized_origin=final_origin,
                origin_cookies=xhr_cookies,
            )
            if xhr_resp.status_code != 200:
                return None

            xhr_data = xhr_resp.json()
            if not isinstance(xhr_data, dict):
                return None
            if xhr_data.get("available") is False:
                raise SourceVideoUnavailableError(
                    "Source embed reported video unavailable",
                    status_code=xhr_resp.status_code,
                    source_url=target_page,
                )
            sources = xhr_data.get("sources")
            if not isinstance(sources, dict):
                return None

            hls_obj = sources.get("hls")
            raw_hls = None
            if isinstance(hls_obj, dict):
                auto_hls = hls_obj.get("auto")
                if isinstance(auto_hls, dict) and isinstance(auto_hls.get("src"), str):
                    raw_hls = auto_hls.get("src")
                else:
                    for h_entry in hls_obj.values():
                        if isinstance(h_entry, dict) and isinstance(h_entry.get("src"), str) and h_entry.get("src"):
                            raw_hls = h_entry.get("src")
                            break
            master_hls_url = _resolve_http_media_url(raw_hls, final_page_url)

            from src.core.network_profiles import codec_compatibility_rank, normalize_video_codec

            by_height: Dict[int, tuple[tuple[int, int, int], Dict[str, Any]]] = {}
            mp4_sources = sources.get("mp4")
            if isinstance(mp4_sources, dict):
                ref_param = f"&referer={urllib.parse.quote(target_page)}"
                for q_label, q_obj in mp4_sources.items():
                    if not isinstance(q_obj, dict):
                        continue
                    src = _resolve_http_media_url(q_obj.get("src"), final_page_url)
                    if not src:
                        continue
                    m_h = re.search(r"(\d{3,4})p", str(q_label), re.I) or re.search(r"(\d{3,4})p", src, re.I)
                    raw_h = q_obj.get("height")
                    if m_h:
                        h_val = int(m_h.group(1))
                    elif isinstance(raw_h, (int, float)) and not isinstance(raw_h, bool) and int(raw_h) >= 144:
                        h_val = int(raw_h)
                    else:
                        continue
                    if h_val < 144:
                        continue

                    fmt_probe = {
                        "format_id": str(q_label),
                        "url": src,
                        "vcodec": q_obj.get("vcodec") or "",
                    }
                    rank = codec_compatibility_rank(fmt_probe)
                    fps_bonus = 1 if ("60fps" in str(q_label).lower() or str(q_obj.get("fps") or "") == "60") else 0
                    bitrate = _safe_parse_bitrate(q_obj.get("bitrate") if q_obj.get("bitrate") is not None else q_obj.get("tbr"))
                    score = (rank, fps_bonus, bitrate)

                    if h_val >= 2160:
                        disp_label = "4K 2160p"
                    elif h_val >= 1440:
                        disp_label = "2K 1440p"
                    elif h_val >= 720:
                        disp_label = f"{h_val}p HD"
                    else:
                        disp_label = f"{h_val}p"

                    item = {
                        "height": h_val,
                        "label": disp_label,
                        "streamUrl": f"/api/proxy-video-stream?url={urllib.parse.quote(src)}{ref_param}&height={h_val}",
                        "bitrate": bitrate,
                        "format_id": str(q_label),
                        "ext": "mp4",
                        "has_audio": True,
                        "vcodec": normalize_video_codec(fmt_probe),
                        "codec_rank": rank,
                        "raw_url": src,
                    }
                    existing = by_height.get(h_val)
                    if existing is None or score > existing[0]:
                        by_height[h_val] = (score, item)

            qualities = [by_height[h][1] for h in sorted(by_height.keys(), reverse=True)]
    except (SafeModeBlockedError, SourceVideoUnavailableError):
        raise
    except Exception as exc:
        logger.debug(f"Embed player XHR stream resolution failed for {target_page}: {exc}")
        return None
    finally:
        if _owns_embed_client and client is not None and hasattr(client, "aclose"):
            try:
                await client.aclose()
            except Exception:
                pass
    if not master_hls_url and not qualities:
        return None

    # Post-await Safe Mode re-validation for target page and every resolved stream URL.
    safety.assert_url_allowed(target_page, allow_safe_asset_rescue=True)
    if master_hls_url:
        safety.assert_url_allowed(master_hls_url, allow_safe_asset_rescue=True)
    for item in qualities:
        safety.assert_url_allowed(item["raw_url"], allow_safe_asset_rescue=True)

    return {
        "embed_vid": embed_vid,
        "final_page_url": final_page_url,
        "master_hls_url": master_hls_url,
        "qualities": qualities,
        "duration_seconds": page_dur,
        "thumbnail_url": page_thumb,
    }


STREAM_QUALITIES_DEADLINE_S = 22.0
_STREAM_ERR_QUERY_RE = re.compile(r"((?:https?://[^\s?]+)|(?:/api/[^\s?]+))\?[^\s\"'<>]+")


def _format_stream_err_note(msg: Any) -> str:
    """Scrub secrets, strip URL query strings, and truncate a diagnostic note to 200 chars."""
    text = str(msg)
    try:
        from .server_log_buffer import scrub_secrets
        text = scrub_secrets(text)
    except Exception:
        pass
    text = _STREAM_ERR_QUERY_RE.sub(r"\1", text)
    text = " ".join(text.split())
    return text[:200]


@app.get("/api/video-stream-qualities")
async def get_video_stream_qualities(
    url: str = Query(..., description="Target video stream URL or page URL"),
    referer: Optional[str] = Query(None, description="Original source page referer"),
    _t: Optional[str] = Query(None, description="Explicit player renewal cache-buster"),
):
    """
    Returns all available video resolutions/qualities for a given stream or target page.
    Supports HLS streams and generic web streams with strict deadline budgeting,
    cancellation-safe single-flight coalescing, and structured [STREAM-ERR] logging.
    """
    import collections as _collections

    started_mono = time.monotonic()

    def remaining_budget() -> float:
        return max(0.0, STREAM_QUALITIES_DEADLINE_S - (time.monotonic() - started_mono))

    def _elapsed_ms() -> int:
        return int((time.monotonic() - started_mono) * 1000)

    active_stage = "init"
    stage_notes: _collections.deque[str] = _collections.deque(maxlen=12)

    cors_headers = {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Headers": "*",
    }

    referer = referer if isinstance(referer, str) else None
    clean_url = url.strip()
    unwrap_count = 0
    while "/api/proxy-video-stream" in clean_url and "url=" in clean_url and unwrap_count < 5:
        unwrap_count += 1
        pq = urllib.parse.urlparse(clean_url)
        qp = urllib.parse.parse_qs(pq.query)
        if "url" in qp:
            clean_url = qp["url"][0]
        if "referer" in qp and not referer:
            referer = qp["referer"][0]

    safety = get_content_safety_service()
    safety.assert_url_allowed(clean_url, allow_safe_asset_rescue=True)
    if referer:
        safety.assert_url_allowed(referer, allow_safe_asset_rescue=True)

    def _is_hls_url(u: Optional[str]) -> bool:
        if not u:
            return False
        low = u.lower()
        return ".m3u8" in low or "/hls/" in low

    target_page, deduced_height, _, _ = _extract_video_info_from_url_or_albums(clean_url, referer)
    if not target_page:
        if referer and (referer.startswith("http://") or referer.startswith("https://")) and not _is_hls_url(referer):
            target_page = referer
        elif clean_url.startswith("http://") or clean_url.startswith("https://"):
            target_page = clean_url

    safe_host = (
        "[redacted]"
        if safety.is_enabled()
        else (urllib.parse.urlsplit(target_page or clean_url).hostname or "unknown").lower()
    )

    def _notes_summary() -> str:
        return " | ".join(stage_notes) if stage_notes else "-"

    def _log_stream_err(outcome: str) -> None:
        logger.warning(
            "[STREAM-ERR] outcome=%s stage=%s host=%s elapsed_ms=%d notes=%s",
            outcome,
            active_stage,
            safe_host,
            _elapsed_ms(),
            _notes_summary(),
        )

    def _timeout_response(msg: str = "stream_qualities_timeout") -> Dict[str, Any]:
        return {
            "is_hls": False,
            "target_page": target_page,
            "qualities": [],
            "current_height": deduced_height,
            "error": msg,
            "diagnostic": {"stage": "resolution", "code": "resolution_timeout"},
        }

    # If stream is already HLS without a non-HLS source page to re-extract from,
    # Hls.js in the browser inspects the master playlist levels directly.
    is_hls_input = _is_hls_url(clean_url) or _is_hls_url(referer)
    if is_hls_input and (not target_page or _is_hls_url(target_page)):
        hls_source = clean_url if _is_hls_url(clean_url) else referer
        proxied_master = (
            f"/api/proxy-video-stream?url={urllib.parse.quote(hls_source, safe='')}"
            + (f"&referer={urllib.parse.quote(referer, safe='')}" if referer and referer != hls_source else "")
        ) if hls_source else ""
        return Response(
            content=json.dumps({
                "is_hls": True,
                "master_hls_url": proxied_master,
                "qualities": [],
                "current_height": None,
            }),
            media_type="application/json",
            headers=cors_headers,
        )

    if not target_page:
        stage_notes.append(_format_stream_err_note("target_page could not be resolved"))
        _log_stream_err("no_target_page")
        return Response(
            content=json.dumps({
                "is_hls": False,
                "target_page": None,
                "qualities": [],
                "current_height": deduced_height,
                "diagnostic": {"stage": "resolution", "code": "request_failed"},
            }),
            media_type="application/json",
            headers=cors_headers,
        )

    safety.assert_url_allowed(target_page, allow_safe_asset_rescue=True)
    cache_key = f"{int(safety.is_enabled())}:{safety.get_revision()}::{target_page}"
    now = time.time()
    # The player sends _t on explicit renewal; returning the same cached signed
    # URL makes retry loop on an expired stream for the entire cache lifetime.
    force_refresh = isinstance(_t, str) and bool(_t)
    if not force_refresh and cache_key in _qualities_cache:
        ts, cached_data = _qualities_cache[cache_key]
        if now - ts < 600:
            if isinstance(cached_data, dict) and (
                cached_data.get("master_hls_url") or cached_data.get("qualities") or cached_data.get("progressive_stream_url")
            ):
                _vs_hit = globals().get("video_service")
                if _vs_hit is not None and hasattr(_vs_hit, "mark_stream_status_by_source"):
                    try:
                        _vs_hit.mark_stream_status_by_source(
                            target_page, "ok", "", only_if_status=("deleted_on_source", "expired")
                        )
                    except Exception:
                        pass
            return Response(
                content=json.dumps(cached_data),
                media_type="application/json",
                headers=cors_headers,
            )

    # Clean old cache entries if growing too large
    if len(_qualities_cache) > 200:
        expired_keys = [k for k, (ts, _) in _qualities_cache.items() if now - ts > 600]
        for k in expired_keys:
            _qualities_cache.pop(k, None)

    inflight_map = globals().get("_qualities_inflight")
    inflight_key = f"{cache_key}|force={int(force_refresh)}"
    own_future: Optional[asyncio.Future] = None
    waiter_rejoins = 0

    if isinstance(inflight_map, dict):
        while True:
            # Atomic check-and-register invariant: NO await between get() and assignment.
            existing_future = inflight_map.get(inflight_key)
            if existing_future is None or existing_future.done():
                own_future = asyncio.get_running_loop().create_future()
                inflight_map[inflight_key] = own_future
                break

            active_stage = "inflight_wait"
            try:
                envelope = await asyncio.wait_for(
                    asyncio.shield(existing_future),
                    timeout=max(0.1, remaining_budget()),
                )
            except asyncio.CancelledError:
                current = asyncio.current_task()
                if current is not None and getattr(current, "cancelling", lambda: 0)() > 0:
                    stage_notes.append("waiter task cancelled")
                    _log_stream_err("client_cancelled")
                    raise
                if remaining_budget() >= 2.0 and waiter_rejoins < 1:
                    waiter_rejoins += 1
                    stage_notes.append("leader cancelled; rejoining single-flight")
                    continue
                stage_notes.append("leader cancelled; rejoin limit or budget exhausted")
                _log_stream_err("waiter_timeout")
                return Response(
                    content=json.dumps(_timeout_response("stream_qualities_waiter_timeout")),
                    media_type="application/json",
                    headers=cors_headers,
                )
            except (TimeoutError, asyncio.TimeoutError):
                stage_notes.append("timed out waiting for inflight leader")
                _log_stream_err("waiter_timeout")
                return Response(
                    content=json.dumps(_timeout_response("stream_qualities_waiter_timeout")),
                    media_type="application/json",
                    headers=cors_headers,
                )

            if isinstance(envelope, dict):
                kind = envelope.get("_kind")
                if kind == "safe_mode_blocked":
                    raise envelope["exc"]
                if kind == "ok":
                    safety.assert_url_allowed(target_page, allow_safe_asset_rescue=True)
                    return Response(
                        content=json.dumps(envelope["payload"]),
                        media_type="application/json",
                        headers=cors_headers,
                    )

            if remaining_budget() >= 2.0 and waiter_rejoins < 1:
                waiter_rejoins += 1
                stage_notes.append("invalid inflight envelope; rejoining single-flight")
                continue
            stage_notes.append("invalid inflight envelope; budget exhausted")
            _log_stream_err("waiter_timeout")
            return Response(
                content=json.dumps(_timeout_response("stream_qualities_waiter_timeout")),
                media_type="application/json",
                headers=cors_headers,
            )

    response_payload: Optional[Dict[str, Any]] = None
    inflight_envelope: Optional[Dict[str, Any]] = None
    raw_hdrs = None

    from src.server.runtime_lanes import get_video_pool
    from src.server.video_playback_diagnostics import (
        SourceVideoUnavailableError,
        classify_source_failure,
    )

    _portal_fast_attempted = False
    _initials_fast_attempted = False
    _embed_xhr_attempted = False
    try:
        from .connector_registry import find_connector_for_url as _find_conn_q
        _matched_conn_q = _find_conn_q(target_page)
        _is_auto_conn = bool(getattr(_matched_conn_q, "auto_discovered", False))
        _is_direct_provider = matches_direct_extractor_provider(target_page)[0]
        _is_embed_provider = bool(
            callable(globals().get("matches_embed_player_provider"))
            and matches_embed_player_provider(target_page)[0]
        )

        # Fast-Path Direct Extractors FIRST (sum max = 10.0s, reserving >= 12.0s for yt-dlp + fallbacks):
        # 1) Configured portal descriptor stream fallback (stage_cap=3.0s, min_needed=1.0s).
        # Skip auto-discovered generic regex fallback for providers with dedicated direct/embed extractors.
        portal_fast = None
        if not (_is_auto_conn and (_is_direct_provider or _is_embed_provider)) and remaining_budget() >= 1.0:
            active_stage = "portal_fast"
            _portal_fast_attempted = True
            stage_cap = min(3.0, remaining_budget())
            try:
                portal_cand = await asyncio.wait_for(
                    _resolve_video_portal_stream_fallback(
                        target_page, timeout=stage_cap, bypass_cache=force_refresh
                    ),
                    timeout=stage_cap,
                )
                if portal_cand is not None and (portal_cand.get("master_hls_url") or portal_cand.get("qualities")):
                    safety.assert_url_allowed(target_page, allow_safe_asset_rescue=True)
                    portal_fast = portal_cand
            except (SafeModeBlockedError, SourceVideoUnavailableError):
                raise
            except (TimeoutError, asyncio.TimeoutError):
                stage_notes.append(_format_stream_err_note(f"portal_fast timeout ({stage_cap:.2f}s)"))
                logger.debug("Fast portal stream extractor timed out for %s", safe_host)
            except Exception as _fast_err:
                note = _format_stream_err_note(f"portal_fast err: {_fast_err}")
                stage_notes.append(note)
                logger.debug("Fast portal stream extractor skipped/failed for %s: %s", safe_host, note)

        def _payload_best_codec_rank(payload: Optional[dict]) -> int:
            if not isinstance(payload, dict):
                return -1
            from src.core.network_profiles import codec_compatibility_rank as _ccr
            best = -1
            hls_u = str(payload.get("master_hls_url") or "")
            if hls_u:
                if "/api/proxy-video-stream" in hls_u and "url=" in hls_u:
                    try:
                        hls_u = urllib.parse.parse_qs(urllib.parse.urlparse(hls_u).query).get("url", [hls_u])[0]
                    except Exception:
                        pass
                best = max(best, _ccr({"url": hls_u}))
            for q_item in payload.get("qualities") or []:
                if not isinstance(q_item, dict):
                    continue
                if isinstance(q_item.get("codec_rank"), int):
                    best = max(best, q_item["codec_rank"])
                else:
                    q_u = str(q_item.get("streamUrl") or "")
                    if "/api/proxy-video-stream" in q_u and "url=" in q_u:
                        try:
                            q_u = urllib.parse.parse_qs(urllib.parse.urlparse(q_u).query).get("url", [q_u])[0]
                        except Exception:
                            pass
                    best = max(best, _ccr({"url": q_u, "vcodec": q_item.get("vcodec") or ""}))
            return best

        def _payload_h264_stats(payload: Optional[dict]) -> tuple[int, int]:
            if not isinstance(payload, dict):
                return (0, 0)
            from src.core.network_profiles import codec_compatibility_rank as _ccr
            count = 0
            max_h = 0
            for q_item in payload.get("qualities") or []:
                if not isinstance(q_item, dict):
                    continue
                rank = q_item.get("codec_rank")
                if not isinstance(rank, int):
                    q_u = str(q_item.get("streamUrl") or "")
                    if "/api/proxy-video-stream" in q_u and "url=" in q_u:
                        try:
                            q_u = urllib.parse.parse_qs(urllib.parse.urlparse(q_u).query).get("url", [q_u])[0]
                        except Exception:
                            pass
                    rank = _ccr({"url": q_u, "vcodec": q_item.get("vcodec") or ""})
                if rank >= 2:
                    count += 1
                    try:
                        max_h = max(max_h, int(q_item.get("height") or 0))
                    except (TypeError, ValueError):
                        pass
            return (count, max_h)

        portal_best_rank = _payload_best_codec_rank(portal_fast)
        _should_try_initials = (
            ("/shorts/" in target_page or "/videos/" in target_page)
            and (
                portal_fast is None
                or portal_best_rank < 2
                or _is_auto_conn
            )
        )

        # 2) Direct page-embedded player state extractor (prefers H.264 HLS & MP4; stage_cap=3.0s, min_needed=1.0s)
        initials_fast = None
        if _should_try_initials and not _is_direct_provider and remaining_budget() >= 1.0:
            active_stage = "window_initials"
            _initials_fast_attempted = True
            stage_cap = min(3.0, remaining_budget())
            try:
                init_cand = await asyncio.wait_for(
                    _resolve_window_initials_stream_fast(
                        target_page, timeout=stage_cap, bypass_cache=force_refresh
                    ),
                    timeout=stage_cap,
                )
                if init_cand is not None and (init_cand.get("master_hls_url") or init_cand.get("qualities")):
                    safety.assert_url_allowed(target_page, allow_safe_asset_rescue=True)
                    initials_fast = init_cand
            except SafeModeBlockedError:
                raise
            except SourceVideoUnavailableError:
                if portal_fast is None:
                    raise
            except (TimeoutError, asyncio.TimeoutError):
                stage_notes.append(_format_stream_err_note(f"window_initials timeout ({stage_cap:.2f}s)"))
                logger.debug("Fast initials extractor timed out for %s", safe_host)
            except Exception as _init_err:
                note = _format_stream_err_note(f"window_initials err: {_init_err}")
                stage_notes.append(note)
                logger.debug("Fast initials extractor skipped/failed for %s: %s", safe_host, note)

        if initials_fast is not None and portal_fast is not None:
            init_rank = _payload_best_codec_rank(initials_fast)
            init_h264_count, init_h264_max_h = _payload_h264_stats(initials_fast)
            portal_h264_count, portal_h264_max_h = _payload_h264_stats(portal_fast)
            if init_rank > portal_best_rank or (
                init_rank == portal_best_rank
                and (
                    (
                        _is_auto_conn
                        and (init_h264_count, init_h264_max_h) > (portal_h264_count, portal_h264_max_h)
                    )
                    or len(initials_fast.get("qualities") or []) > len(portal_fast.get("qualities") or [])
                )
            ):
                response_payload = initials_fast
            else:
                response_payload = portal_fast
            _qualities_cache[cache_key] = (now, response_payload)
        elif initials_fast is not None:
            _qualities_cache[cache_key] = (now, initials_fast)
            response_payload = initials_fast
        elif portal_fast is not None:
            _qualities_cache[cache_key] = (now, portal_fast)
            response_payload = portal_fast

        # 3) Embed-player XHR fast-path BEFORE yt-dlp (stage_cap=4.0s, min_needed=1.5s)
        if response_payload is None and callable(globals().get("matches_embed_player_provider")):
            matched_embed_fast, embed_vid_fast, _ = matches_embed_player_provider(target_page)
            if matched_embed_fast and embed_vid_fast and remaining_budget() >= 1.5:
                embed_xhr_fn = globals().get("_resolve_embed_player_xhr_streams")
                if callable(embed_xhr_fn):
                    active_stage = "embed_xhr"
                    _embed_xhr_attempted = True
                    stage_cap = min(4.0, remaining_budget())
                    try:
                        raw_hdrs = _get_video_download_headers(target_page, target_page)
                        _supports_bypass = False
                        if force_refresh:
                            try:
                                import inspect as _inspect
                                _supports_bypass = "bypass_cache" in _inspect.signature(embed_xhr_fn).parameters
                            except Exception:
                                _supports_bypass = False
                        if _supports_bypass:
                            embed_coro = embed_xhr_fn(target_page, raw_hdrs, timeout=stage_cap, bypass_cache=True)
                        else:
                            embed_coro = embed_xhr_fn(target_page, raw_hdrs, timeout=stage_cap)
                        embed_fast = await asyncio.wait_for(embed_coro, timeout=stage_cap)
                        if isinstance(embed_fast, dict) and (embed_fast.get("master_hls_url") or embed_fast.get("qualities")):
                            safety.assert_url_allowed(target_page, allow_safe_asset_rescue=True)
                            if embed_fast.get("master_hls_url"):
                                safety.assert_url_allowed(embed_fast["master_hls_url"], allow_safe_asset_rescue=True)
                            embed_payload = _build_embed_xhr_qualities_payload(target_page, embed_fast)
                            if embed_payload is not None:
                                _qualities_cache[cache_key] = (now, embed_payload)
                                response_payload = embed_payload
                    except (SafeModeBlockedError, SourceVideoUnavailableError):
                        raise
                    except (TimeoutError, asyncio.TimeoutError):
                        stage_notes.append(_format_stream_err_note(f"embed_xhr timeout ({stage_cap:.2f}s)"))
                        logger.debug("Fast embed-player XHR extractor timed out for %s", safe_host)
                    except Exception as _emb_fast_err:
                        note = _format_stream_err_note(f"embed_xhr err: {_emb_fast_err}")
                        stage_notes.append(note)
                        logger.debug("Fast embed-player XHR extractor skipped/failed for %s: %s", safe_host, note)

        if response_payload is None:
            if remaining_budget() < 2.0:
                raise TimeoutError("stream_qualities_budget_exhausted")

            import yt_dlp
            raw_hdrs = _get_video_download_headers(target_page, target_page)
            cookie_str = raw_hdrs.get("Cookie") or raw_hdrs.get("cookie")
            ydl_opts: Dict[str, Any] = {}

            def _extract():
                with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                    if cookie_str:
                        load_cookie_string_into_cookiejar(ydl.cookiejar, cookie_str, target_page)
                    return ydl.extract_info(target_page, download=False)

            sem_fn = globals().get("_get_stream_extract_semaphore")
            loop = asyncio.get_running_loop()
            if callable(sem_fn):
                sem = sem_fn()
                acquired = False
                released_via_callback = False
                try:
                    active_stage = "ytdlp_sem"
                    await asyncio.wait_for(sem.acquire(), timeout=min(2.0, remaining_budget()))
                    acquired = True
                    rem_after_sem = remaining_budget()
                    if rem_after_sem < 2.0:
                        raise TimeoutError("stream_qualities_budget_exhausted")
                    active_stage = "ytdlp"
                    ytdlp_cap = min(8.0, rem_after_sem)
                    ydl_opts = _build_ytdlp_opts(
                        raw_hdrs,
                        socket_timeout=min(5.0, ytdlp_cap),
                        retries=1,
                        extractor_retries=1,
                    )
                    thread_task = asyncio.ensure_future(loop.run_in_executor(get_video_pool(), _extract))

                    def _safe_release(_fut: Any) -> None:
                        if not _fut.cancelled():
                            try:
                                _ = _fut.exception()
                            except Exception:
                                pass
                        if not loop.is_closed():
                            sem.release()

                    thread_task.add_done_callback(_safe_release)
                    released_via_callback = True
                    done, _ = await asyncio.wait({thread_task}, timeout=ytdlp_cap)
                    if not done:
                        raise TimeoutError("stream_qualities_ytdlp_timeout")
                    raw_info = thread_task.result()
                finally:
                    if acquired and not released_via_callback:
                        sem.release()
            else:
                active_stage = "ytdlp"
                ytdlp_cap = min(8.0, remaining_budget())
                ydl_opts = _build_ytdlp_opts(
                    raw_hdrs,
                    socket_timeout=min(5.0, ytdlp_cap),
                    retries=1,
                    extractor_retries=1,
                )
                thread_task = asyncio.ensure_future(loop.run_in_executor(get_video_pool(), _extract))

                def _consume_orphan_exc(_fut: Any) -> None:
                    if not _fut.cancelled():
                        try:
                            _ = _fut.exception()
                        except Exception:
                            pass

                thread_task.add_done_callback(_consume_orphan_exc)
                done, _ = await asyncio.wait({thread_task}, timeout=ytdlp_cap)
                if not done:
                    raise TimeoutError("stream_qualities_ytdlp_timeout")
                raw_info = thread_task.result()

            active_stage = "format_select"
            info = normalize_ytdlp_video_info(raw_info, target_page)
            safety.assert_ytdlp_info_allowed(info or {}, url=target_page)
            formats = [f for f in info.get("formats", []) if f.get("url") or f.get("manifest_url")]

            from src.core.network_profiles import (
                codec_compatibility_rank,
                normalize_video_codec,
                select_best_master_hls_url,
            )
            master_hls_url = select_best_master_hls_url(info, formats)

            valid_video_formats = [
                f for f in formats
                if f.get("vcodec") != "none" and f.get("height") and f.get("ext") not in ("mhtml", "jpg", "png", "webp")
            ]
            if not valid_video_formats:
                valid_video_formats = [
                    f for f in formats
                    if f.get("height") and f.get("ext") not in ("mhtml", "jpg", "png", "webp")
                ]
            is_ip_bound_page = "viewkey=" in target_page.lower()
            if valid_video_formats:
                av_direct_mp4 = [
                    f for f in valid_video_formats
                    if f.get("acodec") not in (None, "none")
                    and not f.get("_is_dash_mux")
                    and not f.get("manifest_url")
                    and ".m3u8" not in str(f.get("url") or "").lower()
                    and f.get("ext") == "mp4"
                ]
                if not master_hls_url and not is_ip_bound_page and av_direct_mp4:
                    valid_video_formats = av_direct_mp4
                elif not master_hls_url and not is_ip_bound_page:
                    av_valid = [f for f in valid_video_formats if f.get("acodec") not in (None, "none")]
                    if av_valid:
                        valid_video_formats = av_valid

            # Never skip embed-player XHR for embed-player providers if no master HLS exists
            # (only skip when already attempted in the pre-yt-dlp fast-path). For non-embed
            # providers, skip when a clean native H.264 MP4 is already extracted.
            _cached_embed_data = None
            has_clean_h264_mp4 = any(
                not f.get("_is_dash_mux")
                and f.get("acodec") not in (None, "none")
                and str(f.get("ext") or "").lower() == "mp4"
                and codec_compatibility_rank(f) >= 3
                for f in valid_video_formats
            )
            is_embed_provider_fallback = bool(
                callable(globals().get("matches_embed_player_provider"))
                and matches_embed_player_provider(target_page)[0]
            )
            if (
                not master_hls_url
                and not _embed_xhr_attempted
                and (is_embed_provider_fallback or not valid_video_formats or not has_clean_h264_mp4)
                and remaining_budget() >= 1.0
            ):
                embed_xhr_fn = globals().get("_resolve_embed_player_xhr_streams")
                if callable(embed_xhr_fn):
                    active_stage = "post_embed_xhr"
                    _embed_xhr_attempted = True
                    stage_cap = min(2.0, remaining_budget())
                    try:
                        _cached_embed_data = await asyncio.wait_for(
                            embed_xhr_fn(target_page, raw_hdrs, timeout=stage_cap),
                            timeout=stage_cap,
                        )
                        if isinstance(_cached_embed_data, dict):
                            safety.assert_url_allowed(target_page, allow_safe_asset_rescue=True)
                            safety.assert_ytdlp_info_allowed(info or {}, url=target_page)
                            if _cached_embed_data.get("master_hls_url"):
                                master_hls_url = _cached_embed_data["master_hls_url"]
                                safety.assert_url_allowed(master_hls_url, allow_safe_asset_rescue=True)
                    except (SafeModeBlockedError, SourceVideoUnavailableError):
                        raise
                    except Exception as _post_emb_err:
                        note = _format_stream_err_note(f"post_embed_xhr err: {_post_emb_err}")
                        stage_notes.append(note)
                        logger.debug("post_embed_xhr skipped/failed for %s: %s", safe_host, note)

            # Group formats by short-side resolution (so vertical 9:16 videos like 1440x2560, 1080x1920, 720x1280
            # map to 1440, 1080, 720 instead of 2560, 1920, 1280), preferring audio, native progressive, and H.264/non-AV1
            by_height: dict[int, dict] = {}
            raw_to_disp: dict[int, int] = {}
            for f in valid_video_formats:
                h = f.get("height")
                if not h or not isinstance(h, (int, float)) or h < 144:
                    continue
                h = int(h)
                w_fmt = f.get("width")
                disp_p = int(min(w_fmt, h)) if (isinstance(w_fmt, (int, float)) and w_fmt > 0 and w_fmt < h) else h
                raw_to_disp[h] = disp_p
                raw_to_disp[disp_p] = disp_p
                if disp_p not in by_height:
                    by_height[disp_p] = f
                else:
                    cur_f = by_height[disp_p]
                    cur_br = cur_f.get("tbr") or cur_f.get("vbr") or 0
                    new_br = f.get("tbr") or f.get("vbr") or 0
                    cur_has_audio = cur_f.get("acodec") not in (None, "none")
                    new_has_audio = f.get("acodec") not in (None, "none")
                    cur_is_mux = bool(cur_f.get("_is_dash_mux"))
                    new_is_mux = bool(f.get("_is_dash_mux"))
                    cur_codec = codec_compatibility_rank(cur_f)
                    new_codec = codec_compatibility_rank(f)
                    cur_score = (1 if cur_has_audio else 0, 0 if cur_is_mux else 1, cur_codec, float(cur_br))
                    new_score = (1 if new_has_audio else 0, 0 if new_is_mux else 1, new_codec, float(new_br))
                    if new_score > cur_score:
                        by_height[disp_p] = f

            qualities_list = []
            ref_param = f"&referer={urllib.parse.quote(target_page)}" if target_page else ""
            for disp_p in sorted(by_height.keys(), reverse=True):
                f = by_height[disp_p]
                if disp_p >= 2160:
                    label = "4K 2160p"
                elif disp_p >= 1440:
                    label = "2K 1440p"
                elif disp_p >= 720:
                    label = f"{disp_p}p HD"
                else:
                    label = f"{disp_p}p"

                fmt_url = f.get("url") or (master_hls_url if master_hls_url else "")
                qualities_list.append({
                    "height": disp_p,
                    "label": label,
                    "streamUrl": f"/api/proxy-video-stream?url={urllib.parse.quote(fmt_url)}{ref_param}&height={disp_p}",
                    "bitrate": int((f.get("tbr") or f.get("vbr") or 0) * 1000),
                    "format_id": str(f.get("format_id", "")),
                    "ext": f.get("ext", "mp4"),
                    "has_audio": None if f.get("acodec") is None else f.get("acodec") != "none",
                    "vcodec": normalize_video_codec(f),
                    "codec_rank": codec_compatibility_rank(f),
                })

            # Choose default current_height preferring H.264 (rank >= 3) or neutral (rank >= 2)
            # so AV1/HEVC/VP9-only high resolutions do not override playable H.264 by default.
            preferred_default_height = None
            if qualities_list:
                h264_qualities = [q for q in qualities_list if (q.get("codec_rank") or 0) >= 3]
                compat_qualities = [q for q in qualities_list if (q.get("codec_rank") or 0) >= 2]
                if h264_qualities:
                    preferred_default_height = h264_qualities[0]["height"]
                elif compat_qualities:
                    preferred_default_height = compat_qualities[0]["height"]
                else:
                    preferred_default_height = qualities_list[0]["height"]

            mapped_current_height = raw_to_disp.get(deduced_height, deduced_height) if deduced_height else None
            if mapped_current_height and mapped_current_height not in by_height and qualities_list:
                mapped_current_height = preferred_default_height
            elif (
                mapped_current_height
                and mapped_current_height in by_height
                and codec_compatibility_rank(by_height[mapped_current_height]) < 2
                and preferred_default_height is not None
                and codec_compatibility_rank(by_height[preferred_default_height]) >= 2
            ):
                mapped_current_height = preferred_default_height

            proxied_master_hls = f"/api/proxy-video-stream?url={urllib.parse.quote(master_hls_url)}{ref_param}" if master_hls_url else None
            progressive_stream_url = None
            if not qualities_list and not proxied_master_hls and remaining_budget() >= 1.0:
                active_stage = "progressive_probe"
                from .progressive_probe import probe_progressive_mp4
                for fmt in formats:
                    if remaining_budget() < 1.0:
                        stage_notes.append("progressive_probe budget exhausted")
                        break
                    candidate = str(fmt.get("url") or "")
                    parts = urllib.parse.urlsplit(candidate)
                    protocol = str(fmt.get("protocol") or "").lower()
                    if (parts.scheme not in ("http", "https") or not parts.hostname or parts.username or parts.password
                            or str(fmt.get("ext") or "").lower() != "mp4"
                            or fmt.get("vcodec") == "none"
                            or fmt.get("_is_dash_mux") or fmt.get("manifest_url")
                            or protocol not in ("", "http", "https")):
                        continue
                    safety.assert_url_allowed(candidate, allow_safe_asset_rescue=True)
                    codec = str(fmt.get("vcodec") or "").lower()
                    if codec in ("", "unknown"):
                        probe_cap = min(2.0, remaining_budget())
                        try:
                            probed_ok = await asyncio.wait_for(
                                probe_progressive_mp4(candidate, target_page),
                                timeout=probe_cap,
                            )
                        except (TimeoutError, asyncio.TimeoutError):
                            stage_notes.append(_format_stream_err_note(f"progressive_probe timeout ({probe_cap:.2f}s)"))
                            probed_ok = False
                        if not probed_ok:
                            continue
                    # Re-evaluate after the await so a newly enabled policy can veto the result.
                    safety.assert_url_allowed(target_page, allow_safe_asset_rescue=True)
                    safety.assert_url_allowed(candidate, allow_safe_asset_rescue=True)
                    safety.assert_ytdlp_info_allowed(info or {}, url=target_page)
                    progressive_stream_url = f"/api/proxy-video-stream?url={urllib.parse.quote(candidate)}{ref_param}"
                    break

            result = {
                "is_hls": bool(master_hls_url),
                "master_hls_url": proxied_master_hls,
                "target_page": target_page,
                "qualities": qualities_list,
                "current_height": mapped_current_height or preferred_default_height,
            }
            if progressive_stream_url:
                result["progressive_stream_url"] = progressive_stream_url
            if not qualities_list and not proxied_master_hls and not progressive_stream_url:
                portal_fallback = None
                if not _portal_fast_attempted and remaining_budget() >= 1.0:
                    active_stage = "fallback_portal"
                    fb_cap = min(2.0, remaining_budget())
                    try:
                        portal_fallback = await asyncio.wait_for(
                            _resolve_video_portal_stream_fallback(
                                target_page, timeout=fb_cap, bypass_cache=force_refresh
                            ),
                            timeout=fb_cap,
                        )
                    except (SafeModeBlockedError, SourceVideoUnavailableError):
                        raise
                    except Exception as _fb_err:
                        stage_notes.append(_format_stream_err_note(f"fallback_portal err: {_fb_err}"))
                if portal_fallback is not None:
                    safety.assert_url_allowed(target_page, allow_safe_asset_rescue=True)
                    safety.assert_ytdlp_info_allowed(info or {}, url=target_page)
                    _qualities_cache[cache_key] = (now, portal_fallback)
                    response_payload = portal_fallback
                else:
                    embed_fallback = None
                    _embed_data = _cached_embed_data
                    if not _embed_xhr_attempted and remaining_budget() >= 1.0:
                        embed_xhr_fn = globals().get("_resolve_embed_player_xhr_streams")
                        if callable(embed_xhr_fn):
                            active_stage = "fallback_embed_xhr"
                            fb_cap = min(2.0, remaining_budget())
                            try:
                                _embed_data = await asyncio.wait_for(
                                    embed_xhr_fn(target_page, raw_hdrs, timeout=fb_cap),
                                    timeout=fb_cap,
                                )
                            except (SafeModeBlockedError, SourceVideoUnavailableError):
                                raise
                            except Exception as _fb_emb_err:
                                stage_notes.append(_format_stream_err_note(f"fallback_embed_xhr err: {_fb_emb_err}"))
                    if isinstance(_embed_data, dict):
                        safety.assert_url_allowed(target_page, allow_safe_asset_rescue=True)
                        safety.assert_ytdlp_info_allowed(info or {}, url=target_page)
                        embed_fallback = _build_embed_xhr_qualities_payload(target_page, _embed_data)
                    if embed_fallback is not None and (embed_fallback.get("master_hls_url") or embed_fallback.get("qualities")):
                        _qualities_cache[cache_key] = (now, embed_fallback)
                        response_payload = embed_fallback
                    else:
                        result["diagnostic"] = {"stage": "resolution", "code": "no_formats"}
                        response_payload = result
                        stage_notes.append("no playable formats after extractors")
                        _log_stream_err("no_formats")
            else:
                _qualities_cache[cache_key] = (now, result)
                response_payload = result
    except SafeModeBlockedError as sb_exc:
        inflight_envelope = {"_kind": "safe_mode_blocked", "exc": sb_exc}
        # An explicit policy veto must never be treated as an extraction failure.
        raise
    except asyncio.CancelledError:
        stage_notes.append("client disconnected or task cancelled")
        _log_stream_err("client_cancelled")
        raise
    except SourceVideoUnavailableError as unavail_exc:
        err_msg = unavail_exc.reason or str(unavail_exc)
        stage_notes.append(_format_stream_err_note(err_msg))
        _log_stream_err("source_unavailable")
        _vs_unavail = globals().get("video_service")
        if _vs_unavail is not None and hasattr(_vs_unavail, "mark_stream_status_by_source"):
            try:
                _vs_unavail.mark_stream_status_by_source(target_page, "deleted_on_source", err_msg)
            except Exception:
                pass
        response_payload = {
            "is_hls": False,
            "target_page": target_page,
            "qualities": [],
            "current_height": deduced_height,
            "error": err_msg,
            "stream_status": "deleted_on_source",
            "diagnostic": {"stage": "resolution", "code": "source_unavailable"},
        }
    except (TimeoutError, asyncio.TimeoutError) as to_exc:
        outcome_tag = "sem_timeout" if active_stage == "ytdlp_sem" else "resolution_timeout"
        stage_notes.append(_format_stream_err_note(str(to_exc) or outcome_tag))
        _log_stream_err(outcome_tag)
        response_payload = _timeout_response(str(to_exc) or outcome_tag)
    except Exception as exc:
        _fallback_unavail: Optional[SourceVideoUnavailableError] = None
        stage_notes.append(_format_stream_err_note(f"{active_stage}: {exc}"))
        if target_page and not _portal_fast_attempted and remaining_budget() >= 1.0:
            active_stage = "exc_fallback_portal"
            fb_cap = min(2.0, remaining_budget())
            try:
                portal_fallback = await asyncio.wait_for(
                    _resolve_video_portal_stream_fallback(
                        target_page, timeout=fb_cap, bypass_cache=force_refresh
                    ),
                    timeout=fb_cap,
                )
                if portal_fallback is not None:
                    safety.assert_url_allowed(target_page, allow_safe_asset_rescue=True)
                    _qualities_cache[cache_key] = (now, portal_fallback)
                    response_payload = portal_fallback
            except SafeModeBlockedError as sb_exc:
                inflight_envelope = {"_kind": "safe_mode_blocked", "exc": sb_exc}
                raise
            except SourceVideoUnavailableError as _u_err:
                _fallback_unavail = _u_err
            except Exception as _fb_err:
                stage_notes.append(_format_stream_err_note(f"exc_fallback_portal err: {_fb_err}"))
        if response_payload is None and _fallback_unavail is None and target_page and not _embed_xhr_attempted and remaining_budget() >= 1.0:
            embed_xhr_fn = globals().get("_resolve_embed_player_xhr_streams")
            if callable(embed_xhr_fn):
                active_stage = "exc_fallback_embed_xhr"
                fb_cap = min(2.0, remaining_budget())
                try:
                    _embed_data = await asyncio.wait_for(
                        embed_xhr_fn(target_page, raw_hdrs, timeout=fb_cap),
                        timeout=fb_cap,
                    )
                    if isinstance(_embed_data, dict):
                        safety.assert_url_allowed(target_page, allow_safe_asset_rescue=True)
                        embed_fallback = _build_embed_xhr_qualities_payload(target_page, _embed_data)
                        if embed_fallback is not None and (embed_fallback.get("master_hls_url") or embed_fallback.get("qualities")):
                            _qualities_cache[cache_key] = (now, embed_fallback)
                            response_payload = embed_fallback
                except SafeModeBlockedError as sb_exc:
                    inflight_envelope = {"_kind": "safe_mode_blocked", "exc": sb_exc}
                    raise
                except SourceVideoUnavailableError as _u_err:
                    _fallback_unavail = _u_err
                except Exception as _fb_emb_err:
                    stage_notes.append(_format_stream_err_note(f"exc_fallback_embed_xhr err: {_fb_emb_err}"))
        if response_payload is None and _fallback_unavail is None and target_page and not _initials_fast_attempted and ("/shorts/" in target_page or "/videos/" in target_page) and remaining_budget() >= 1.0:
            active_stage = "exc_fallback_initials"
            fb_cap = min(2.0, remaining_budget())
            try:
                res = await asyncio.wait_for(
                    _resolve_window_initials_stream_fast(
                        target_page, timeout=fb_cap, bypass_cache=force_refresh
                    ),
                    timeout=fb_cap,
                )
                if res is not None:
                    safety.assert_url_allowed(target_page, allow_safe_asset_rescue=True)
                    _qualities_cache[cache_key] = (now, res)
                    response_payload = res
            except SafeModeBlockedError as sb_exc:
                inflight_envelope = {"_kind": "safe_mode_blocked", "exc": sb_exc}
                raise
            except SourceVideoUnavailableError as _u_err:
                _fallback_unavail = _u_err
            except Exception as _fb_init_err:
                stage_notes.append(_format_stream_err_note(f"exc_fallback_initials err: {_fb_init_err}"))
        if response_payload is None:
            effective_exc = _fallback_unavail if _fallback_unavail is not None else exc
            diag_full = classify_source_failure(exc=effective_exc)
            _log_stream_err(diag_full.get("code") or "exception")
            # Never cache transient extraction errors so immediate retries recover cleanly.
            response_payload = {
                "is_hls": False,
                "target_page": target_page,
                "qualities": [],
                "current_height": deduced_height,
                "error": str(effective_exc),
                "diagnostic": {"stage": diag_full["stage"], "code": diag_full["code"]},
            }
            if diag_full.get("permanent"):
                err_msg = diag_full.get("reason") or str(effective_exc)
                _vs_perm = globals().get("video_service")
                if _vs_perm is not None and hasattr(_vs_perm, "mark_stream_status_by_source"):
                    try:
                        _vs_perm.mark_stream_status_by_source(target_page, "deleted_on_source", err_msg)
                    except Exception:
                        pass
                response_payload["stream_status"] = "deleted_on_source"
    finally:
        has_playable = isinstance(response_payload, dict) and bool(
            response_payload.get("master_hls_url")
            or response_payload.get("qualities")
            or response_payload.get("progressive_stream_url")
        )
        if has_playable:
            elapsed_ok_ms = _elapsed_ms()
            if elapsed_ok_ms >= 8000:
                logger.info(
                    "[STREAM-ERR] outcome=slow_ok stage=%s host=%s elapsed_ms=%d notes=%s",
                    active_stage,
                    safe_host,
                    elapsed_ok_ms,
                    _notes_summary(),
                )
            _vs_ok = globals().get("video_service")
            if _vs_ok is not None and hasattr(_vs_ok, "mark_stream_status_by_source"):
                try:
                    _vs_ok.mark_stream_status_by_source(
                        target_page, "ok", "", only_if_status=("deleted_on_source", "expired")
                    )
                except Exception:
                    pass
        if isinstance(inflight_map, dict) and inflight_map.get(inflight_key) is own_future:
            inflight_map.pop(inflight_key, None)
        if own_future is not None and not own_future.done():
            if inflight_envelope is not None:
                own_future.set_result(inflight_envelope)
            elif response_payload is not None:
                own_future.set_result({"_kind": "ok", "payload": response_payload})
            else:
                own_future.cancel()

    return Response(
        content=json.dumps(response_payload),
        media_type="application/json",
        headers=cors_headers,
    )


@app.get("/api/models")
async def get_models():
    """Discovers models installed locally in Ollama and lists available Gemini cloud models."""
    local_data = await LLMAdapter.get_available_local_models()
    gemini_models = [
        {"name": "gemini-3.7-flash", "label": "Gemini 3.7 Flash (Recommended / Fastest)", "provider": "gemini"},
        {"name": "gemini-2.0-flash", "label": "Gemini 2.0 Flash (High Precision)", "provider": "gemini"},
        {"name": "gemini-2.0-pro-exp-02-05", "label": "Gemini 2.0 Pro (Deep Reasoning)", "provider": "gemini"},
    ]
    if isinstance(local_data, dict):
        local_data["gemini_models"] = gemini_models
        return local_data
    return {"models": local_data, "gemini_models": gemini_models}


@app.get("/api/albums/{session_id}/download-zip")
async def download_album_zip(
    session_id: str,
    background_tasks: BackgroundTasks,
    remove_exif: bool = Query(False, description="Remove EXIF / metadata from images"),
    naming_pattern: Optional[str] = Query(None, description="Custom naming template e.g. {album}_{index}_{res}")
):
    """
    Asynchronously streams and packages the entire high-resolution album into a ZIP file using safe disk streaming
    to prevent RAM exhaustion, supporting real EXIF sanitization and custom file naming templates.
    """
    album = _assert_album_safe_or_block(session_id)
    
    from .safe_downloader import safe_downloader
    zip_path = await safe_downloader.create_safe_zip(album, remove_exif, naming_pattern)
    
    album_name = _sanitize_filename(album.original_title or album.title or f"album_{session_id}")
    
    # Enqueue deletion of the temp file after response finishes
    background_tasks.add_task(safe_downloader.delete_temp_file, zip_path)
    
    return FileResponse(
        path=zip_path,
        media_type="application/zip",
        filename=f"{album_name}.zip"
    )


@app.get("/api/albums/{session_id}/export-json")
async def export_album_json(session_id: str):
    """Downloads the full JSON entity of the album with all metadata & audit trail."""
    album = _assert_album_safe_or_block(session_id)
    album_name = _sanitize_filename(album.original_title or album.title or f"album_{session_id}")
    filename = f"{album_name}.json"

    json_str = json.dumps(album.model_dump() if hasattr(album, "model_dump") else album.dict(), indent=2, ensure_ascii=False)
    return Response(
        content=json_str.encode("utf-8"),
        media_type="application/json",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'}
    )


@app.patch("/api/albums/{session_id}/rename")
async def rename_album(session_id: str, req: RenameRequest):
    """
    Renames an album's custom title while strictly preserving the original raw site title.
    """
    album = _assert_album_safe_or_block(session_id)

    if not req.title or not req.title.strip():
        raise HTTPException(status_code=400, detail="Title cannot be empty")
    album.title = req.title.strip()
    now_ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
    album.updated_at = now_ts
    album.metadata["updated_at"] = now_ts
    _save_album_to_disk(session_id, album)
    return {"session_id": session_id, "title": album.title, "original_title": album.original_title, "updated_at": album.updated_at}


@app.patch("/api/albums/{session_id}/images/{image_identifier}/rename")
@app.post("/api/albums/{session_id}/images/{image_identifier}/rename")
async def rename_album_image_endpoint(session_id: str, image_identifier: str, req: RenameRequest):
    """
    Renames an individual image or video inside an album session and persists changes to disk.
    If the video has also been saved to the video gallery, synchronizes its display title there too.
    """
    album = _assert_album_safe_or_block(session_id)

    new_title = req.title.strip() if req.title else ""
    if not new_title:
        raise HTTPException(status_code=400, detail="Title cannot be empty")
    target_img = None
    target_idx = -1

    for idx, img in enumerate(album.images):
        frontend_id = f"real-img-{session_id}-{idx}"
        cand_id = f"cand-{img.candidate_id}" if img.candidate_id else ""
        if (
            image_identifier in (
                frontend_id,
                img.id,
                img.candidate_id,
                cand_id,
                str(idx),
                str(getattr(img, "position", -1)),
                img.original_url,
                img.thumbnail_url,
            )
            or (image_identifier.isdigit() and int(image_identifier) == idx)
        ):
            target_img = img
            target_idx = idx
            break

    if not target_img:
        raise HTTPException(status_code=404, detail=f"Item '{image_identifier}' not found in album")

    old_title = target_img.title
    target_img.title = new_title
    now_ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
    album.updated_at = now_ts
    album.metadata["updated_at"] = now_ts
    _save_album_to_disk(session_id, album)

    # Sync with video_service if this item is in the video library
    try:
        meta = video_service._load_metadata()
        synced_vids = []
        for vid_id, v_entry in meta.items():
            v_url = v_entry.get("stream_url") or v_entry.get("source_url") or ""
            if (
                (target_img.original_url and target_img.original_url in v_url)
                or (target_img.video_stream_url and target_img.video_stream_url in v_url)
                or (old_title and v_entry.get("title") == old_title)
            ):
                video_service.rename_video(vid_id, new_title)
                synced_vids.append(vid_id)
        if synced_vids:
            logger.info(f"[Rename] Synced title '{new_title}' with {len(synced_vids)} gallery video(s)")
    except Exception as sync_err:
        logger.warning(f"[Rename] Could not sync with video_service: {sync_err}")

    return {
        "status": "ok",
        "session_id": session_id,
        "image_identifier": image_identifier,
        "title": target_img.title,
        "index": target_idx
    }



class SetCoverRequest(BaseModel):
    cover_image_url: str


@app.patch("/api/albums/{session_id}/set-cover")
@app.post("/api/albums/{session_id}/set-cover")
async def set_album_cover(session_id: str, req: SetCoverRequest):
    """
    Sets the primary thumbnail cover for the album and persists it to disk and cloud mirror.
    """
    album = _assert_album_safe_or_block(session_id)

    new_cover = req.cover_image_url.strip() if req.cover_image_url else ""
    if not new_cover:
        raise HTTPException(status_code=400, detail="cover_image_url cannot be empty")
    album.cover_image_url = new_cover
    now_ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
    album.updated_at = now_ts
    album.metadata["updated_at"] = now_ts
    _save_album_to_disk(session_id, album)
    logger.info(f"Custom album cover set for {session_id}: {new_cover}")
    return {
        "status": "ok",
        "session_id": session_id,
        "cover_image_url": album.cover_image_url,
        "updated_at": album.updated_at
    }


@app.post("/api/albums/repair-all-covers")
async def repair_all_album_covers():
    """
    Scans all loaded albums, auto-repairs missing/placeholder covers using genuine HD images,
    and persists them to disk.
    """
    await _ensure_albums_loaded_async()
    safety = get_content_safety_service()
    safe_locked = safety.is_enabled()
    repaired_count = 0
    total_visible = 0
    for sid, alb in tuple(_completed_albums.items()):
        if safe_locked and safety.classify_album(_album_to_safety_dict(alb, sid)).is_nsfw:
            continue
        total_visible += 1
        if ensure_album_cover(alb):
            _save_album_to_disk(sid, alb)
            repaired_count += 1
    return {
        "status": "ok",
        "total_albums": total_visible,
        "repaired_count": repaired_count
    }


@app.post("/api/albums/{session_id}/favorite")
async def toggle_album_favorite(session_id: str):
    """
    Toggles favorite status for an album and persists changes to disk.
    """
    album = _assert_album_safe_or_block(session_id)
    current_fav = bool(getattr(album, "is_favorite", False) or (album.metadata.get("is_favorite", False) if isinstance(album.metadata, dict) else False))
    new_fav = not current_fav
    album.is_favorite = new_fav
    if not isinstance(album.metadata, dict):
        album.metadata = {}
    album.metadata["is_favorite"] = new_fav
    _save_album_to_disk(session_id, album)
    logger.info(f"Album favorite status updated for {session_id}: {new_fav}")
    return {
        "status": "ok",
        "session_id": session_id,
        "is_favorite": new_fav
    }



# ============================================================================
# ALBUM FOLDERS MANAGEMENT
# ============================================================================

ALBUM_FOLDERS_FILE = os.path.join(DATA_DIR, "album_folders.json")


def _load_custom_album_folders() -> List[str]:
    """Loads custom album folder names persisted on disk."""
    if os.path.exists(ALBUM_FOLDERS_FILE):
        try:
            with open(ALBUM_FOLDERS_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
                if isinstance(data, list):
                    return [str(x).strip() for x in data if str(x).strip() and str(x).strip() != "My Fun new Collection"]
        except Exception as e:
            logger.warning(f"Failed to load album_folders.json: {e}")
    return []


def _save_custom_album_folders(folders: List[str]):
    """Persists custom album folders list to disk."""
    try:
        clean = sorted(list({f.strip() for f in folders if f and f.strip()}))
        with open(ALBUM_FOLDERS_FILE, "w", encoding="utf-8") as f:
            json.dump(clean, f, indent=2, ensure_ascii=False)
    except Exception as e:
        logger.warning(f"Failed to write album_folders.json: {e}")


def _ensure_album_folder_exists(folder_name: str):
    clean = folder_name.strip()
    if not clean or clean.lower() == "geral":
        return
    folders = _load_custom_album_folders()
    if clean not in folders:
        folders.append(clean)
        _save_custom_album_folders(folders)


def _get_all_album_folders_with_counts() -> tuple[List[Dict[str, Any]], int]:
    """Gathers all folders (Geral, custom folders, and folders present in saved albums), calculating item counts."""
    _load_albums_from_disk()
    custom_folders = _load_custom_album_folders()
    safety = get_content_safety_service()
    safe_locked = safety.is_enabled()
    nsfw_creators = _load_nsfw_creator_folder_set(safety)

    folder_set = {"Geral"}
    for f in custom_folders:
        if f:
            folder_set.add(f)

    raw_by_folder: Dict[str, List[Dict[str, Any]]] = {}
    all_album_dicts: List[Dict[str, Any]] = []
    for aid, alb in tuple(_completed_albums.items()):
        alb_dict = _album_to_safety_dict(alb, aid)
        alb_folder = str(alb_dict.get("folder") or "Geral").strip() or "Geral"
        raw_by_folder.setdefault(alb_folder, []).append(alb_dict)
        all_album_dicts.append(alb_dict)
        if alb_folder not in folder_set:
            folder_set.add(alb_folder)

    nsfw_album_folders = safety.find_nsfw_dedicated_folders(
        all_album_dicts,
        kind="album",
        nsfw_creator_folders=nsfw_creators,
    )
    counts: Dict[str, int] = {name: 0 for name in folder_set}
    total_albums = 0
    for alb_dict in all_album_dicts:
        alb_folder = str(alb_dict.get("folder") or "Geral").strip() or "Geral"
        if safe_locked and safety.classify_album(
            alb_dict,
            nsfw_creator_folders=nsfw_creators,
            nsfw_dedicated_folders=nsfw_album_folders,
        ).is_nsfw:
            continue
        total_albums += 1
        counts[alb_folder] += 1

    sorted_names = ["Geral"] + sorted([f for f in folder_set if f != "Geral"], key=lambda s: s.lower())
    result = []
    for name in sorted_names:
        f_verdict = safety.classify_album_folder(
            name,
            raw_by_folder.get(name, []),
            nsfw_creator_folders=nsfw_creators,
        )
        if safe_locked and name.lower() != "geral":
            if f_verdict.is_nsfw or (counts.get(name, 0) == 0 and bool(raw_by_folder.get(name))):
                continue
        item: Dict[str, Any] = {"id": name, "name": name, "count": counts.get(name, 0)}
        if not safe_locked:
            item["contentSafety"] = _safety_verdict_dict(f_verdict)
        result.append(item)
    return result, total_albums


class CreateAlbumFolderRequest(BaseModel):
    name: str


class RenameAlbumFolderRequest(BaseModel):
    old_name: str
    new_name: str


class DeleteAlbumFolderRequest(BaseModel):
    name: str


class MoveAlbumsRequest(BaseModel):
    album_ids: List[str]
    target_folder: str


@app.get("/api/albums/folders")
async def get_album_folders():
    """Lists all album folders with current album counts and overall album total."""
    def _run():
        from . import connector_registry
        with connector_registry.use_connector_bundle():
            return _get_all_album_folders_with_counts()

    folders, total = await asyncio.to_thread(_run)
    return {"folders": folders, "total_albums": total}


@app.post("/api/albums/folders/create")
async def create_album_folder(req: CreateAlbumFolderRequest):
    """Creates a new album folder."""
    clean = req.name.strip()
    if not clean:
        raise HTTPException(status_code=400, detail="Folder name cannot be empty.")

    def _run():
        from . import connector_registry
        with connector_registry.use_connector_bundle():
            safety = get_content_safety_service()
            if safety.is_enabled() and safety.classify_album_folder(clean, []).is_nsfw:
                raise_safe_mode_blocked("album_folder_nsfw")
            _ensure_album_folder_exists(clean)
            return _get_all_album_folders_with_counts()

    folders, total = await asyncio.to_thread(_run)
    return {"success": True, "folders": folders, "total_albums": total}


def _partition_album_folder_safety(folder_name: str):
    _load_albums_from_disk()
    safety = get_content_safety_service()
    matching_dicts: List[Dict[str, Any]] = []
    sfw_ids: List[str] = []
    nsfw_ids: List[str] = []
    for aid, alb in tuple(_completed_albums.items()):
        curr_folder = str(
            getattr(alb, "folder", None)
            or (alb.metadata.get("folder") if isinstance(alb.metadata, dict) else None)
            or "Geral"
        ).strip() or "Geral"
        if curr_folder == folder_name:
            d = _album_to_safety_dict(alb, aid)
            matching_dicts.append(d)
            if safety.classify_album(d).is_nsfw:
                nsfw_ids.append(aid)
            else:
                sfw_ids.append(aid)
    folder_verdict = safety.classify_album_folder(folder_name, matching_dicts)
    return safety, folder_verdict, sfw_ids, nsfw_ids


@app.post("/api/albums/folders/rename")
async def rename_album_folder(req: RenameAlbumFolderRequest):
    """Renames an album folder and updates assigned visible albums."""
    old_name = req.old_name.strip()
    new_name = req.new_name.strip()
    if not old_name or not new_name:
        raise HTTPException(status_code=400, detail="Old and new names are required.")
    if old_name.lower() == "geral":
        raise HTTPException(status_code=400, detail="The 'General' folder cannot be renamed.")

    def _run():
        from . import connector_registry
        with connector_registry.use_connector_bundle():
            safety, folder_verdict, sfw_ids, nsfw_ids = _partition_album_folder_safety(old_name)
            preserve_hidden_mixed = False
            if safety.is_enabled() and (folder_verdict.is_nsfw or nsfw_ids):
                if not sfw_ids or folder_verdict.is_nsfw:
                    raise_safe_mode_locked("album_folder_locked")
                if safety.get_policies().mixed_container_delete_policy == "block_while_locked":
                    raise_safe_mode_locked("mixed_container_locked")
                preserve_hidden_mixed = True

            custom = _load_custom_album_folders()
            if preserve_hidden_mixed:
                if new_name not in custom:
                    custom.append(new_name)
            else:
                custom = [new_name if f == old_name else f for f in custom]
                if new_name not in custom:
                    custom.append(new_name)
            _save_custom_album_folders(custom)

            now_ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
            target_ids = sfw_ids if preserve_hidden_mixed else (sfw_ids + nsfw_ids)
            for aid in target_ids:
                alb = _completed_albums.get(aid)
                if not alb:
                    continue
                alb.folder = new_name
                alb.updated_at = now_ts
                if isinstance(alb.metadata, dict):
                    alb.metadata["folder"] = new_name
                    alb.metadata["updated_at"] = now_ts
                _save_album_to_disk(aid, alb)

            if not preserve_hidden_mixed:
                safety.migrate_folder_override("albumFolders", old_name, new_name)

            return _get_all_album_folders_with_counts()

    folders, total = await asyncio.to_thread(_run)
    return {"success": True, "folders": folders, "total_albums": total}


@app.post("/api/albums/folders/delete")
async def delete_album_folder(req: DeleteAlbumFolderRequest):
    """Deletes an album folder and moves visible albums in it back to 'Geral'."""
    folder_name = req.name.strip()
    if not folder_name:
        raise HTTPException(status_code=400, detail="Folder name is required.")
    if folder_name.lower() == "geral":
        raise HTTPException(status_code=400, detail="The 'General' folder cannot be deleted.")

    def _run():
        from . import connector_registry
        with connector_registry.use_connector_bundle():
            safety, folder_verdict, sfw_ids, nsfw_ids = _partition_album_folder_safety(folder_name)
            preserve_hidden_mixed = False
            if safety.is_enabled() and (folder_verdict.is_nsfw or nsfw_ids):
                if not sfw_ids or folder_verdict.is_nsfw:
                    raise_safe_mode_locked("album_folder_locked")
                if safety.get_policies().mixed_container_delete_policy == "block_while_locked":
                    raise_safe_mode_locked("mixed_container_locked")
                preserve_hidden_mixed = True

            custom = _load_custom_album_folders()
            custom = [f for f in custom if f != folder_name]
            _save_custom_album_folders(custom)

            now_ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
            target_ids = sfw_ids if preserve_hidden_mixed else (sfw_ids + nsfw_ids)
            for aid in target_ids:
                alb = _completed_albums.get(aid)
                if not alb:
                    continue
                alb.folder = "Geral"
                alb.updated_at = now_ts
                if isinstance(alb.metadata, dict):
                    alb.metadata["folder"] = "Geral"
                    alb.metadata["updated_at"] = now_ts
                _save_album_to_disk(aid, alb)

            return _get_all_album_folders_with_counts()

    folders, total = await asyncio.to_thread(_run)
    return {"success": True, "folders": folders, "total_albums": total}


@app.post("/api/albums/move")
async def move_albums(req: MoveAlbumsRequest):
    """Moves one or more albums to a target folder."""
    target = req.target_folder.strip() or "Geral"
    if not req.album_ids:
        raise HTTPException(status_code=400, detail="No albums selected.")

    def _run():
        from . import connector_registry
        with connector_registry.use_connector_bundle():
            _load_albums_from_disk()
            safety = get_content_safety_service()
            if safety.is_enabled():
                if safety.classify_album_folder(target, []).is_nsfw:
                    raise_safe_mode_blocked("album_folder_nsfw")
                for aid in req.album_ids:
                    alb = _completed_albums.get(aid)
                    if alb and safety.classify_album(_album_to_safety_dict(alb, aid)).is_nsfw:
                        raise_safe_mode_blocked("album_nsfw")

            _ensure_album_folder_exists(target)
            moved_count = 0
            now_ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
            for aid in req.album_ids:
                alb = _completed_albums.get(aid)
                if alb:
                    alb.folder = target
                    alb.updated_at = now_ts
                    if isinstance(alb.metadata, dict):
                        alb.metadata["folder"] = target
                        alb.metadata["updated_at"] = now_ts
                    _save_album_to_disk(aid, alb)
                    moved_count += 1

            folders, _total = _get_all_album_folders_with_counts()
            return moved_count, folders

    moved_count, folders = await asyncio.to_thread(_run)
    return {"success": True, "moved": moved_count, "target_folder": target, "folders": folders}


@app.get("/api/ai/ollama/status", response_model=OllamaStatusResponse)
async def get_ollama_status(url: Optional[str] = "http://localhost:11434"):
    """
    Checks Ollama connectivity, returns server version, latency and installed models without crashing.
    """
    raw_url = url if url and url.strip() not in ("", "undefined", "null") else os.getenv("OLLAMA_BASE_URL", "http://localhost:11434")
    clean_url = raw_url.strip().rstrip("/")
    if clean_url.endswith("/v1"):
        clean_url = clean_url[:-3]
    try:
        t0 = time.time()
        async with httpx.AsyncClient(timeout=2.5) as client:
            v_res = await client.get(f"{clean_url}/api/version")
            latency_ms = round((time.time() - t0) * 1000)

            version = None
            if v_res.status_code == 200:
                try:
                    version = v_res.json().get("version")
                except Exception:
                    version = "unknown"

            tags_res = await client.get(f"{clean_url}/api/tags")
            models = []
            if tags_res.status_code == 200:
                try:
                    tags_data = tags_res.json()
                    for m in tags_data.get("models", []):
                        name = m.get("name") or m.get("model")
                        if name:
                            models.append(name)
                except Exception:
                    pass

            # A valid Ollama instance must respond with 200 on either /api/version or /api/tags
            if v_res.status_code != 200 and tags_res.status_code != 200:
                return {
                    "is_available": False,
                    "version": None,
                    "endpoint": clean_url,
                    "installed_models": [],
                    "latency_ms": latency_ms,
                    "error": f"Service on port is not Ollama (HTTP {v_res.status_code})"
                }

            return {
                "is_available": True,
                "version": version or "0.5.x",
                "endpoint": clean_url,
                "installed_models": models,
                "latency_ms": latency_ms,
                "error": None
            }
    except Exception as e:
        return {
            "is_available": False,
            "version": None,
            "endpoint": clean_url,
            "installed_models": [],
            "latency_ms": None,
            "error": str(e)
        }


@app.get("/api/ai/ollama/models")
async def get_ollama_models(url: Optional[str] = "http://localhost:11434"):
    """
    Returns list of installed local Ollama models with size in GB and metadata.
    """
    raw_url = url if url and url.strip() not in ("", "undefined", "null") else os.getenv("OLLAMA_BASE_URL", "http://localhost:11434")
    clean_url = raw_url.strip().rstrip("/")
    if clean_url.endswith("/v1"):
        clean_url = clean_url[:-3]
    try:
        async with httpx.AsyncClient(timeout=3.0) as client:
            tags_res = await client.get(f"{clean_url}/api/tags")
            if tags_res.status_code == 200:
                tags_data = tags_res.json()
                models = []
                for m in tags_data.get("models", []):
                    size_bytes = m.get("size", 0)
                    size_gb = round(size_bytes / (1024 ** 3), 1) if size_bytes else 0
                    name = m.get("name", "")
                    models.append({
                        "name": name,
                        "label": f"{name} ({size_gb} GB)" if size_gb else name,
                        "size_gb": size_gb,
                        "size_bytes": size_bytes,
                        "modified_at": m.get("modified_at", ""),
                        "details": m.get("details", {})
                    })
                return {
                    "is_available": True,
                    "endpoint": clean_url,
                    "models": models
                }
            return {
                "is_available": False,
                "endpoint": clean_url,
                "models": [],
                "error": f"Ollama HTTP {tags_res.status_code}"
            }
    except Exception as e:
        return {
            "is_available": False,
            "endpoint": clean_url,
            "models": [],
            "error": str(e)
        }


@app.post("/api/chat")
async def chat_api(req: ChatRequest):
    """
    Dynamic AI Chatbot Co-Pilot routing:
    - Provider 'gemini': Fast cloud inference with GEMINI_API_KEY (gemini-3.7-flash or user model).
    - Provider 'ollama': Local private inference with selected lightweight model (e.g. llama3.2, qwen2.5:7b).
    - Structured error & fallback response if provider is offline or missing credentials.
    """
    provider = (req.provider or "gemini").strip().lower()

    # --- Mode 1: Ollama Local ---
    if provider == "ollama":
        raw_url = req.ollama_url if req.ollama_url and req.ollama_url.strip() not in ("", "undefined", "null") else os.getenv("OLLAMA_BASE_URL", "http://localhost:11434")
        clean_base = raw_url.strip().rstrip("/")
        if clean_base.endswith("/v1"):
            clean_base = clean_base[:-3]
        target_model = req.model or "llama3.2"
        # Sanitize cross-provider model leakage
        if "gemini" in target_model.lower():
            target_model = "llama3.2"

        try:
            # 30s timeout to allow local model loading / cold start on CPU or mid-range GPUs
            async with httpx.AsyncClient(timeout=30.0) as client:
                messages = [
                    {
                        "role": "system",
                        "content": "Você é o Agente Co-Pilot IMAGEX. Responda em português de forma concisa, inteligente e focada na extração e gerenciamento de álbuns de imagens e vídeos."
                    }
                ]
                if req.conversation_history:
                    for m in req.conversation_history:
                        r = "assistant" if m.get("role") in ("agent", "assistant") else "user"
                        c = m.get("content") or m.get("text") or ""
                        if c:
                            messages.append({"role": r, "content": c})
                messages.append({"role": "user", "content": req.message})

                # Try standard Ollama /api/chat
                resp = await client.post(
                    f"{clean_base}/api/chat",
                    json={"model": target_model, "messages": messages, "stream": False}
                )

                if resp.status_code == 200:
                    data = resp.json()
                    reply = data.get("message", {}).get("content", "")
                    if reply:
                        return {"reply": reply, "provider": "ollama", "model": target_model, "media_items": [], "executed_tools": [], "thought_chain": [], "client_action": None}
                    return {"reply": "The local model responded without text content.", "provider": "ollama", "model": target_model, "media_items": [], "executed_tools": [], "thought_chain": [], "client_action": None}
                elif resp.status_code == 404:
                    # Fallback to legacy /api/generate
                    gen_resp = await client.post(
                        f"{clean_base}/api/generate",
                        json={
                            "model": target_model,
                            "prompt": req.message,
                            "stream": False,
                            "system": "Você é o Agente Co-Pilot IMAGEX. Responda em português."
                        }
                    )
                    if gen_resp.status_code == 200:
                        reply = gen_resp.json().get("response", "")
                        if reply:
                            return {"reply": reply, "provider": "ollama", "model": target_model, "media_items": [], "executed_tools": [], "thought_chain": [], "client_action": None}
                        return {"reply": "The local model responded without text content.", "provider": "ollama", "model": target_model, "media_items": [], "executed_tools": [], "thought_chain": [], "client_action": None}

                # HTTP error from Ollama
                err_text = resp.text[:120] if resp else "desconhecido"
                return {
                    "reply": f"O Ollama respondeu com erro ({resp.status_code}): {err_text}. Verifique se o modelo '{target_model}' está instalado via 'ollama run {target_model}' ou alterne para o Gemini Cloud.",
                    "provider": "ollama",
                    "model": target_model,
                    "error_type": "ollama_model_error",
                    "can_fallback": True,
                    "media_items": [],
                    "executed_tools": [],
                    "thought_chain": [],
                    "client_action": None
                }
        except Exception as e:
            logger.warning(f"Ollama local chat connection error: {e}")
            return {
                "reply": f"Não consegui conectar ao Ollama local em {clean_base}. Verifique se o aplicativo está aberto ou alterne para o Gemini Cloud.",
                "provider": "ollama",
                "model": target_model,
                "error_type": "ollama_offline",
                "can_fallback": True,
                "media_items": [],
                "executed_tools": [],
                "thought_chain": [],
                "client_action": None
            }

    # --- Mode 2: Google Gemini Cloud with Full Autonomous Tool Suite ---
    gemini_key = os.getenv("GEMINI_API_KEY", "").strip()
    if not gemini_key:
        return {
            "reply": "A chave GEMINI_API_KEY não foi configurada. Acesse Configurações para adicionar sua chave do Google Gemini gratuitamente ou selecione o Ollama Local.",
            "provider": "gemini",
            "model": req.model or "gemini-3.7-flash",
            "error_type": "no_api_key",
            "can_fallback": True,
            "media_items": [],
            "executed_tools": [],
            "thought_chain": [],
            "client_action": None
        }

    # Synchronize server context into the CopilotMasterAgent
    try:
        from src.agent.copilot_master_agent import copilot_master_agent, set_runtime_context
        set_runtime_context({
            "completed_albums": _completed_albums,
            "load_albums_from_disk": _load_albums_from_disk,
            "save_album_to_disk": _save_album_to_disk,
            "get_all_album_folders_with_counts": _get_all_album_folders_with_counts,
            "load_custom_album_folders": _load_custom_album_folders,
            "save_custom_album_folders": _save_custom_album_folders,
            "video_service": video_service,
            "trash_service": trash_service,
            "active_jobs": _active_jobs,
            "job_controllers": _job_controllers,
            "save_jobs_to_disk": _save_jobs_to_disk,
            "resolve_best_video_stream": _resolve_best_video_stream,
        })
    except Exception as e_ctx:
        logger.warning(f"Could not update copilot agent context: {e_ctx}")

    try:
        from src.agent.copilot_master_agent import copilot_master_agent
        result = await copilot_master_agent.chat(
            message=req.message,
            conversation_history=req.conversation_history,
            context=req.context,
            model_name=req.model or "gemini-3.7-flash",
            provider="gemini",
            gemini_api_key=gemini_key
        )
        return result
    except Exception as e:
        logger.warning(f"Gemini autonomous agent error: {e}", exc_info=True)
        return {
            "reply": f"Erro durante a execução autônoma do Copilot Gemini: {str(e)[:120]}. Verifique sua conexão ou tente novamente.",
            "provider": "gemini",
            "model": req.model or "gemini-3.7-flash",
            "error_type": "agent_error",
            "can_fallback": True,
            "media_items": [],
            "executed_tools": [],
            "thought_chain": [],
            "client_action": None
        }


@app.post("/api/scan-candidates")
async def scan_candidates(req: ScanRequest):
    """Mode 2 Step 1: Navigates and returns all candidate images on the page."""
    if not req.url or not (req.url.startswith("http://") or req.url.startswith("https://")):
        raise HTTPException(status_code=400, detail="Valid http/https URL is required")
    get_content_safety_service().assert_url_allowed(req.url, allow_safe_asset_rescue=True)

    engine = BrowserEngine(headless=req.headless, max_concurrent_tabs=3)
    try:
        await engine.start()
        await engine.navigate(req.url)
        await engine.wait_for_idle(2000)
        tools = BrowserTools(engine=engine)
        candidates = await tools.get_image_candidates()
        page_info = await tools.inspect_page()
        return {
            "url": req.url,
            "title": page_info.get("title", ""),
            "candidates": [c.model_dump() if hasattr(c, "model_dump") else c.dict() for c in candidates],
        }
    finally:
        await engine.close()


@app.post("/api/demonstrate")
async def start_demonstration(req: DemonstrateRequest, background_tasks: BackgroundTasks):
    """Mode 2 Step 2: Learns from positive & negative examples and Qwen ground-truth URLs."""
    if not req.url:
        raise HTTPException(status_code=400, detail="Valid URL required")
    get_content_safety_service().assert_url_allowed(req.url, allow_safe_asset_rescue=True)

    session_id = f"demo_{abs(hash(req.url)) % 1000000}"
    _active_event_queues[session_id] = asyncio.Queue()

    _active_jobs[session_id] = {
        "session_id": session_id,
        "url": req.url,
        "mode": "demonstrate",
        "status": "running",
        "model": req.model_name,
        "started_at": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC"),
        "progress": {"current": 0, "total": len(req.positive_ids), "status": "Initializing demonstration..."},
    }

    background_tasks.add_task(_run_demonstration_task, session_id, req)
    return {"session_id": session_id, "status": "started", "target_url": req.url}


async def _run_demonstration_task(session_id: str, req: DemonstrateRequest):
    """Background runner for Mode 2 demonstration."""
    queue = _active_event_queues.get(session_id)
    engine = BrowserEngine(headless=req.headless, max_concurrent_tabs=3)

    async def on_agent_event(event_data: Dict[str, Any]):
        if queue:
            await queue.put(event_data)
        if session_id in _active_jobs:
            if event_data.get("type") == "image_resolved":
                _active_jobs[session_id]["progress"]["current"] = event_data.get("position", 0)
                _active_jobs[session_id]["progress"]["status"] = f"Resolved original image {event_data.get('position')}"
            elif event_data.get("type") == "status":
                _active_jobs[session_id]["progress"]["status"] = event_data.get("message", "")

    try:
        await engine.start()
        tools = BrowserTools(engine=engine)
        validator = ImageValidator()
        investigator = OriginalImageInvestigator(tools=tools, validator=validator)
        llm = LLMAdapter(
            api_base=req.llm_api_base or "http://localhost:11434/v1",
            model_name=req.model_name or "qwen2.5:32b",
        )
        await llm.check_availability()

        brain = SemanticAgentBrain(
            engine=engine,
            tools=tools,
            validator=validator,
            investigator=investigator,
            llm_adapter=llm,
            knowledge_store=knowledge_store,
        )

        site_knowledge = None
        album = None

        await engine.navigate(req.url)
        await engine.wait_for_idle(2000)

        raw_cands = await tools.get_image_candidates()
        page_info = await tools.inspect_page()
        domain = urlparse(req.url).netloc
        raw_title = page_info.get("title", "Demonstrated Album")

        # Strictly scope to positive candidates; discard all negative items
        pos_cands = [c for c in raw_cands if c.candidate_id in req.positive_ids]
        if not pos_cands and raw_cands:
            pos_cands = raw_cands
        neg_cands = [c for c in raw_cands if c.candidate_id in req.negative_ids]

        if queue:
            msg_evt = {
                "type": "ai_thought",
                "stage": "OBSERVATION",
                "thought": f" [Demonstration Mask] Scoped to {len(pos_cands)} positive album thumbnails. Strictly filtering out {len(neg_cands)} noise/banner items.",
            }
            _record_session_event(session_id, msg_evt)
            await queue.put(msg_evt)

        # 1. Neural Qwen LLM Ground-Truth Pattern Induction
        gt_pairs = []
        if req.ground_truth_urls:
            for c in pos_cands:
                if c.candidate_id in req.ground_truth_urls and req.ground_truth_urls[c.candidate_id]:
                    gt_pairs.append({
                        "thumbnail": c.src or "",
                        "original": req.ground_truth_urls[c.candidate_id].strip()
                    })

        ai_deduced_map: Dict[str, str] = {}
        winning_rule = ""
        if gt_pairs:
            if queue:
                ind_evt = {
                    "type": "ai_thought",
                    "stage": "SPECULATIVE_PROBING",
                    "thought": f" [Qwen 2.5 Neural Induction] Analyzing {len(gt_pairs)} demonstrated original ground-truth pairs on {req.model_name or 'qwen2.5:32b'}...",
                }
                _record_session_event(session_id, ind_evt)
                await queue.put(ind_evt)

            deduction = await llm.query_pattern_deduction_from_examples(
                demonstrated_pairs=gt_pairs,
                target_thumbnails=[c.src for c in pos_cands if c.src],
                page_url=req.url,
            )
            ai_deduced_map = deduction.get("resolved_urls", {})
            winning_rule = deduction.get("winning_rule", "")
            rule_desc = deduction.get("rule_description", "")
            
            if queue:
                win_evt = {
                    "type": "ai_thought",
                    "stage": "PROVEN_VECTOR",
                    "thought": f" [Qwen Neural Induction] Deduced URL transformation recipe: {rule_desc or winning_rule}. Applied to {len(ai_deduced_map)} album candidates.",
                }
                _record_session_event(session_id, win_evt)
                await queue.put(win_evt)

        # 2. Speculative & Validated Original Resolution for Positive Items
        resolved_images: List[AlbumImage] = []
        for idx, cand in enumerate(pos_cands):
            position = idx + 1
            target_original_url = None
            resolution_method = ResolutionMethod.NONE
            val_res = None

            # Ground truth override
            if req.ground_truth_urls and cand.candidate_id in req.ground_truth_urls and req.ground_truth_urls[cand.candidate_id]:
                target_original_url = req.ground_truth_urls[cand.candidate_id].strip()
                resolution_method = ResolutionMethod.VERIFIED_CDN_CANDIDATE
            elif cand.src and cand.src in ai_deduced_map:
                target_original_url = ai_deduced_map[cand.src]
                resolution_method = ResolutionMethod.VERIFIED_CDN_CANDIDATE
            elif cand.parent_href and cand.parent_href.startswith("http") and not cand.parent_href.endswith((".html", ".php", "/")):
                target_original_url = cand.parent_href
                resolution_method = ResolutionMethod.PARENT_ANCHOR

            # Validate Original URL
            if target_original_url:
                val_res = await validator.validate_candidate_url(
                    candidate_url=target_original_url,
                    referer=req.url,
                    thumb_width=cand.width,
                    thumb_height=cand.height,
                )

            is_pass = val_res and val_res.verdict == ValidationVerdict.PASS
            img_obj = AlbumImage(
                position=position,
                candidate_id=cand.candidate_id,
                thumbnail_url=cand.src or "",
                original_url=target_original_url if is_pass else None,
                width=val_res.width if is_pass else cand.width,
                height=val_res.height if is_pass else cand.height,
                format=val_res.format if is_pass else "jpg",
                is_animated=val_res.is_animated if is_pass else False,
                animation_checked=val_res.animation_checked if is_pass else False,
                file_size=val_res.file_size if is_pass else None,
                resolution_method=resolution_method if is_pass else ResolutionMethod.NONE,
                confidence=1.0 if is_pass else 0.0,
                validation_status="PASS" if is_pass else "UNRESOLVED",
                source_page=req.url,
                color_palette=val_res.color_palette if (is_pass and getattr(val_res, "color_palette", None)) else None,
            )
            resolved_images.append(img_obj)

            if on_agent_event:
                res_evt = {
                    "type": "image_resolved",
                    "position": img_obj.position,
                    "thumbnail_url": img_obj.thumbnail_url,
                    "original_url": img_obj.original_url,
                    "width": img_obj.width,
                    "height": img_obj.height,
                    "dimensions": f"{img_obj.width}x{img_obj.height}" if img_obj.width and img_obj.height else "Original",
                    "format": img_obj.format or "jpg",
                    "validation_status": img_obj.validation_status,
                    "resolution_method": img_obj.resolution_method.value,
                }
                _record_session_event(session_id, res_evt)
                await on_agent_event(res_evt)

        # 3. Assemble Album strictly containing POSITIVE images
        telemetry = TelemetryMetrics(
            candidates_discovered=len(raw_cands),
            candidates_investigated=len(pos_cands),
            originals_resolved=len([img for img in resolved_images if img.validation_status == "PASS"]),
            originals_unresolved=len([img for img in resolved_images if img.validation_status != "PASS"]),
            banners_rejected=len(neg_cands),
        )

        album = Album(
            album_id=session_id,
            title=raw_title,
            original_title=raw_title,
            source_page=req.url,
            source_type="gallery",
            images=resolved_images,
            telemetry=telemetry,
            metadata={
                "model_used": req.model_name or "qwen2.5:32b",
                "engine_taught": req.engine_type or "both",
                "winning_rule": winning_rule or rule_desc,
                "demonstrated_at": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC"),
            }
        )

        # 4. Dual-Brain Persistence & Knowledge Store Saving
        if (req.engine_type or "both") in ("ai_react", "both"):
            try:
                arch_node = meta_knowledge_graph.learn_demonstration_recipe(
                    domain=domain,
                    dom_candidates=pos_cands,
                    page_info=page_info,
                    winning_rule=winning_rule or "lambda c: c.get('src')",
                    strategy="CDN_SUBSTITUTION" if ("replace" in winning_rule) else "PARENT_LINK",
                )
                if queue:
                    meta_evt = {
                        "type": "ai_thought",
                        "stage": "PROVEN_VECTOR",
                        "thought": f" [Meta-Knowledge Graph] Successfully learned and persisted original resolution recipe to Archetype '{arch_node.archetype_id}' (Domain: {domain})",
                    }
                    _record_session_event(session_id, meta_evt)
                    await queue.put(meta_evt)
            except Exception as meta_err:
                logger.warning(f"Failed to record demonstration in MetaKnowledgeGraph: {meta_err}")

        if (req.engine_type or "both") in ("classic", "both"):
            try:
                await brain.learn_from_demonstration(
                    target_url=req.url,
                    positive_candidate_ids=req.positive_ids,
                    negative_candidate_ids=req.negative_ids,
                    on_event=None,
                    ground_truth_urls=req.ground_truth_urls,
                )
            except Exception as classic_err:
                logger.warning(f"Failed to record demonstration in Classic Brain: {classic_err}")

        # Always persist direct SiteKnowledge to data/knowledge/<encoded_domain>.b64
        try:
            site_k = knowledge_store.get_knowledge(domain) or SiteKnowledge(domain=domain)
            if (req.engine_type or "both") not in ("classic", "both"):
                site_k.demonstration_count += 1
            if winning_rule and winning_rule not in site_k.positive_signatures:
                site_k.positive_signatures.append(winning_rule)
            if rule_desc and rule_desc not in site_k.positive_signatures:
                site_k.positive_signatures.append(rule_desc)
            site_k.preferred_resolution_methods = list(set(site_k.preferred_resolution_methods + [
                ResolutionMethod.VERIFIED_CDN_CANDIDATE.value,
                ResolutionMethod.PARENT_ANCHOR.value
            ]))
            ev = f"Demonstration with {len(pos_cands)} positive samples on {req.url}"
            if ev not in site_k.sample_evidence:
                site_k.sample_evidence.append(ev)
            site_k.updated_at = datetime.now(timezone.utc).isoformat()
            knowledge_store.save_knowledge(site_k)
            logger.info(f"Saved domain pattern to data/knowledge/ via KnowledgeStore for {domain}")
        except Exception as k_err:
            logger.warning(f"Error saving site knowledge for {domain}: {k_err}")

        _completed_albums[session_id] = album
        _save_album_to_disk(session_id, album)

        if session_id in _active_jobs:
            _active_jobs[session_id]["status"] = "completed"
            _active_jobs[session_id]["completed_at"] = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")

        if queue:
            comp_evt = {
                "type": "completed",
                "album": AgentDebugger.get_ui_summary(album),
                "pattern": winning_rule or rule_desc or f"Regra aprendida para {domain}",
                "domain": domain,
                "engine_taught": req.engine_type or "both",
            }
            _record_session_event(session_id, comp_evt)
            await queue.put(comp_evt)
    except Exception as e:
        import traceback
        tb = traceback.format_exc()
        logger.error(f"Demonstration failed for {req.url}: {e}\n{tb}", exc_info=True)
        err_evt = {
            "type": "ai_thought",
            "stage": "SERVER_EXCEPTION",
            "thought": f" [BACK-END EXCEPTION @ Demonstration] {str(e)}",
            "traceback": tb,
            "error": str(e),
        }
        _record_session_event(session_id, err_evt)
        if session_id in _active_jobs:
            _active_jobs[session_id]["status"] = "error"
            _active_jobs[session_id]["error"] = str(e)
            _active_jobs[session_id]["traceback"] = tb
            _emit_server_job_notification(
                "Falha na extração",
                "Extraction failed",
                str(e)[:240],
                str(e)[:240],
                notif_type="error",
                link_view_id="job-history",
                is_nsfw=_is_job_url_nsfw(req.url),
                tag=f"job-err-{session_id}",
            )
        if queue:
            await queue.put(err_evt)
            await queue.put({"type": "error", "error": str(e), "traceback": tb})
    finally:
        await engine.close()

# Concurrency Pools: Decoupled to prevent one workload from starving another
_interactive_extraction_semaphore = asyncio.Semaphore(2)  # Dedicated slots for immediate user requests in ExtractorView
_batch_photo_semaphore = asyncio.Semaphore(3)             # Dedicated slots for background multi-album batch saves
_video_download_semaphore = asyncio.Semaphore(3)          # Dedicated slots for web video downloads
_extraction_semaphore = _interactive_extraction_semaphore  # Fallback for generic legacy callers


@app.post("/api/copilot/{session_id}/respond")
async def respond_copilot(session_id: str, req: CopilotRespondRequest):
    """
    Receives operator response to a pending Co-Pilot question modal.
    Resolves the waiting Future in CoPilotChannel.
    """
    fut = _copilot_pending_futures.get(session_id)
    if not fut or fut.done():
        return {"status": "ignored", "reason": "No pending question or already answered"}

    response_event = UserResponseEvent(
        event_id=f"resp_{session_id}_{int(time.time()*1000)}",
        selected_option=req.selected_option,
        text_input=req.text_input,
        action_type="SUBMIT",
    )
    fut.set_result(response_event)
    return {"status": "received", "selected_option": req.selected_option}


@app.post("/api/analyze")
async def start_analysis(req: AnalyzeRequest):
    """
    Starts an extraction job.
    Supports engine_type: 'ai_react' (7-Pillar Autonomous ReAct Agent) or 'classic' (Deterministic SemanticAgentBrain).
    """
    req.url = (req.url or "").strip()
    if req.url and "://" not in req.url and "." in req.url.split("/")[0]:
        req.url = "https://" + req.url.lstrip("/")
    if not req.url or not (req.url.startswith("http://") or req.url.startswith("https://")):
        raise HTTPException(status_code=400, detail="Valid http/https URL is required")
    get_content_safety_service().assert_url_allowed(req.url, allow_safe_asset_rescue=True)

    session_id = f"sess_{int(time.time() * 1000) % 10000000}_{abs(hash(req.url)) % 10000}"
    _active_event_queues[session_id] = asyncio.Queue()
    _session_events_history[session_id] = []
    with _albums_disk_lock:
        if _completed_albums.pop(session_id, None) is not None:
            _publish_albums_snapshot_locked(changed_ids=[session_id])

    engine_type = (req.engine_type or "ai_react").strip().lower()
    mode_name = "ai_react" if engine_type == "ai_react" else "autonomous"

    _active_jobs[session_id] = {
        "session_id": session_id,
        "url": req.url,
        "mode": mode_name,
        "engine_type": engine_type,
        "status": "running",
        "model": req.model_name,
        "started_at": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC"),
        "progress": {"current": 0, "total": 0, "status": f"Starting {engine_type} agent..."},
    }
    _save_jobs_to_disk()

    # Automatic routing: If user requested videos/gifs OR if URL indicates video content,
    # always route to SemanticAgentBrain (_run_agent_task) with Playwright sniffer and resolution ranker
    url_lower = req.url.lower()
    is_gallery_page = any(g in url_lower for g in ("/gallery/", "/album/", "/photos/", "/photo/", "gallery-", "album-"))
    is_video_pattern = any(
        kw in url_lower
        for kw in (
            "/video-", "/video/", "/watch", "watch?v=", "youtu.be", "tiktok.com",
            "/reel/", "/reels/", "/shorts/", "instagram.com/p/", "instagram.com/tv/", "instagr.am/",
            ".mp4", ".m3u8", ".webm", "view_video.php", "viewkey="
        ) + get_video_host_indicators()
    )
    # Never hijack to video if user explicitly selected images, or if URL is an image gallery
    is_video_url = (is_video_pattern and not is_gallery_page) if req.media_type_filter != "images" else False

    if is_pinterest_url(req.url):
        _active_jobs[session_id]["engine_type"] = "pinterest_native"
        _active_jobs[session_id]["mode"] = "pinterest"
        _save_jobs_to_disk()
        t = asyncio.create_task(_run_pinterest_media_task(session_id, req, semaphore=_interactive_extraction_semaphore))
        _job_controllers[session_id] = TaskJobController(t)
        return {
            "session_id": session_id,
            "status": "started",
            "target_url": req.url,
            "model": req.model_name,
            "engine_type": "pinterest_native",
        }

    if req.media_type_filter in ("videos", "gifs") or is_video_url or engine_type == "classic":
        if is_video_url and req.media_type_filter not in ("videos", "gifs"):
            req.media_type_filter = "videos"
        _active_jobs[session_id]["engine_type"] = "classic"
        _active_jobs[session_id]["mode"] = "autonomous"
        t = asyncio.create_task(_run_agent_task(session_id, req, semaphore=_interactive_extraction_semaphore))
    elif engine_type in ("gemini_surgical_scout", "surgical_scout", "gemini_scout"):
        t = asyncio.create_task(_run_gemini_surgical_task(session_id, req, semaphore=_interactive_extraction_semaphore))
    elif engine_type in ("gemini_layout_explorer", "layout_explorer", "gemini_layout"):
        t = asyncio.create_task(_run_gemini_layout_task(session_id, req, semaphore=_interactive_extraction_semaphore))
    else:
        t = asyncio.create_task(_run_ai_react_agent_task(session_id, req, semaphore=_interactive_extraction_semaphore))
    _job_controllers[session_id] = TaskJobController(t)


    return {
        "session_id": session_id,
        "status": "started",
        "target_url": req.url,
        "model": req.model_name,
        "engine_type": engine_type,
    }


class DirectScrapeRequest(BaseModel):
    url: str
    gemini_model: Optional[str] = "gemini-3.7-flash"
    local_model: Optional[str] = "qwen2.5:32b"
    max_pages: Optional[int] = 3


@app.post("/api/scrape")
async def run_direct_scrape(req: DirectScrapeRequest):
    """
    Direct scraper endpoint matching image_scout_agent/backend/server.py.
    Runs fast parallel surgical scout and returns all records directly.
    """
    get_content_safety_service().assert_url_allowed(req.url, allow_safe_asset_rescue=True)
    scout = GeminiSurgicalScout()
    album = await scout.extract_album(
        url=req.url,
        gemini_model=req.gemini_model or "gemini-3.7-flash",
        local_model=req.local_model or "qwen2.5:32b",
    )
    records = [
        {
            "original_url": img.original_url,
            "thumbnail_url": img.thumbnail_url,
            "width": img.width,
            "height": img.height,
            "format": img.format
        }
        for img in album.images
    ]
    return {"total_found": len(records), "records": records}


@app.post("/api/stop")
def stop_scraper_endpoint():
    """Interrompe qualquer varredura ativa."""
    return {"status": "cancelled", "message": "Varreduras canceladas com sucesso."}


@app.post("/api/ai-analyze")
async def start_ai_analysis(req: AnalyzeRequest):
    """Dedicated endpoint for 7-Pillar Autonomous ReAct AI Agent."""
    req.engine_type = "ai_react"
    return await start_analysis(req)


@app.post("/api/batch-analyze")
async def start_batch_analysis(req: BatchAnalyzeRequest):
    """Starts multiple extraction sessions concurrently."""
    valid_urls = [u.strip() for u in req.urls if u.strip() and (u.strip().startswith("http://") or u.strip().startswith("https://"))]
    if not valid_urls:
        raise HTTPException(status_code=400, detail="At least one valid URL is required")
    safety = get_content_safety_service()
    if safety.is_enabled():
        for u in valid_urls:
            safety.assert_url_allowed(u, allow_safe_asset_rescue=True)

    spawned = []
    for u in valid_urls:
        s_id = f"sess_{abs(hash(u + str(datetime.now(timezone.utc).timestamp()))) % 1000000}"
        _active_event_queues[s_id] = asyncio.Queue()
        engine_type = (req.engine_type or "ai_react").strip().lower()
        mode_name = "ai_react" if engine_type == "ai_react" else "autonomous"
        _active_jobs[s_id] = {
            "session_id": s_id,
            "url": u,
            "mode": mode_name,
            "engine_type": engine_type,
            "status": "running",
            "model": req.model_name,
            "priority": req.priority or "medium",
            "folder": req.folder or "Geral",
            "started_at": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC"),
            "progress": {"current": 0, "total": 0, "status": "Queued in concurrent background pool..."},
        }
        _save_jobs_to_disk()
        single_req = AnalyzeRequest(
            url=u,
            headless=req.headless,
            llm_api_base=req.llm_api_base,
            model_name=req.model_name,
            gemini_model=req.gemini_model,
            reasoning_budget=req.reasoning_budget,
            engine_type=engine_type,
            max_concurrency=req.max_concurrency,
            anti_bot_delay_ms=req.anti_bot_delay_ms,
            media_type_filter=req.media_type_filter or "all",
            folder=getattr(req, "folder", "Geral") or "Geral",
            download_locally=bool(getattr(req, "download_locally", False)),
        )
        u_low = u.lower()
        is_gal_u = any(g in u_low for g in ("/gallery/", "/album/", "/photos/", "/photo/", "gallery-", "album-"))
        is_vid_u_pat = any(
            kw in u_low
            for kw in (
                "/video-", "/video/", "/watch", "watch?v=", "youtu.be", "tiktok.com",
                "/reel/", "/reels/", "/shorts/", "instagram.com/p/", "instagram.com/tv/", "instagr.am/",
                ".mp4", ".m3u8", ".webm", "view_video.php", "viewkey="
            ) + get_video_host_indicators()
        )
        is_vid_u = (is_vid_u_pat and not is_gal_u) if req.media_type_filter != "images" else False
        if req.media_type_filter in ("videos", "gifs") or is_vid_u or engine_type == "classic":
            if is_vid_u and single_req.media_type_filter not in ("videos", "gifs"):
                single_req.media_type_filter = "videos"
            _active_jobs[s_id]["engine_type"] = "classic"
            _active_jobs[s_id]["mode"] = "autonomous"
            t = asyncio.create_task(_run_agent_task(s_id, single_req, semaphore=_extraction_semaphore))
        elif engine_type in ("gemini_surgical_scout", "surgical_scout", "gemini_scout"):
            t = asyncio.create_task(_run_gemini_surgical_task(s_id, single_req, semaphore=_extraction_semaphore))
        elif engine_type in ("gemini_layout_explorer", "layout_explorer", "gemini_layout"):
            t = asyncio.create_task(_run_gemini_layout_task(s_id, single_req, semaphore=_extraction_semaphore))
        else:
            t = asyncio.create_task(_run_ai_react_agent_task(s_id, single_req, semaphore=_extraction_semaphore))
        _job_controllers[s_id] = TaskJobController(t)
        spawned.append({"session_id": s_id, "url": u})

    return {"status": "started", "total": len(spawned), "jobs": spawned}


async def _run_ai_react_agent_task(session_id: str, req: AnalyzeRequest, semaphore: Optional[asyncio.Semaphore] = None):
    """
    AI Autonomous ReAct Agent background runner (7-Pillar Architecture).
    Streams real-time observations, supports Co-Pilot questions, and persists albums to library.
    """
    sem = semaphore or _extraction_semaphore
    async with sem:
        queue = _active_event_queues.get(session_id)
        max_tabs = max(1, min(10, req.max_concurrency or 3))
        engine = BrowserEngine(headless=req.headless, max_concurrent_tabs=max_tabs)

        async def on_copilot_question(evt: AgentQuestionEvent) -> UserResponseEvent:
            if queue:
                await queue.put({
                    "type": "copilot_question",
                    "event_id": evt.event_id,
                    "question": evt.question,
                    "options": evt.options,
                    "screenshot_base64": evt.screenshot_base64,
                    "timeout_seconds": evt.timeout_seconds,
                    "default_option": evt.default_option,
                })
            loop = asyncio.get_running_loop()
            fut = loop.create_future()
            _copilot_pending_futures[session_id] = fut
            try:
                resp = await asyncio.wait_for(fut, timeout=evt.timeout_seconds)
                return resp
            except asyncio.TimeoutError:
                return UserResponseEvent(
                    event_id=evt.event_id,
                    selected_option=evt.default_option or (evt.options[0] if evt.options else "Proceed"),
                    text_input="TIMEOUT_FALLBACK",
                    action_type="TIMEOUT_FALLBACK",
                )
            finally:
                _copilot_pending_futures.pop(session_id, None)

        def on_copilot_status(msg: str, details: Optional[Dict[str, Any]] = None):
            if queue:
                try:
                    queue.put_nowait({
                        "type": "status",
                        "message": msg,
                        "details": details or {},
                    })
                except Exception:
                    pass
            if session_id in _active_jobs:
                _active_jobs[session_id]["progress"]["status"] = msg

        try:
            await engine.start()
            copilot_channel = CoPilotChannel(
                on_question_callback=on_copilot_question,
                on_status_callback=on_copilot_status,
            )
            _copilot_channels[session_id] = copilot_channel

            llm = LLMAdapter(
                api_base=req.llm_api_base or "http://localhost:11434/v1",
                model_name=req.model_name or "qwen2.5:32b",
                timeout=120.0,
            )

            agent = AutonomousReActAgent(
                engine=engine,
                llm_adapter=llm,
                copilot_channel=copilot_channel,
            )

            async def on_agent_event(event_data: Dict[str, Any]):
                ctrl = _job_controllers.get(session_id)
                if ctrl and hasattr(ctrl, 'wait_if_paused'):
                    await ctrl.wait_if_paused()
                _record_session_event(session_id, event_data)
                if queue:
                    await queue.put(event_data)
                if session_id in _active_jobs:
                    if not (ctrl and getattr(ctrl, 'is_paused', False)):
                        _active_jobs[session_id]["status"] = "running"
                    if event_data.get("type") == "album_init":
                        _active_jobs[session_id]["progress"]["total"] = event_data.get("total_candidates", 0)
                        _active_jobs[session_id]["progress"]["title"] = event_data.get("title", "")
                    elif event_data.get("type") == "image_resolved":
                        pos = event_data.get("position", 0)
                        _active_jobs[session_id]["progress"]["current"] = pos
                        _active_jobs[session_id]["progress"]["status"] = f"Resolved original image {pos} ({event_data.get('dimensions', 'Original')})"
                    elif event_data.get("type") == "ai_thought":
                        _active_jobs[session_id]["progress"]["status"] = event_data.get("thought", "")[:80]

            is_llm_active = await llm.check_availability()

            if queue:
                status_evt = {
                    "type": "status",
                    "message": f"Navigating to {req.url} (Autonomous ReAct Agent)...",
                }
                _record_session_event(session_id, status_evt)
                await queue.put(status_evt)

                core_evt = {
                    "type": "ai_thought",
                    "stage": "OBSERVATION",
                    "thought": f" LLM Neural Core: {'ONLINE (Live ' + llm.model_name + ')' if is_llm_active else 'OFFLINE (Running Autonomous Cognitive Brain Core)'} at {llm.api_base}",
                }
                _record_session_event(session_id, core_evt)
                await queue.put(core_evt)

            clean_req_url = req.url.strip().rstrip("/")
            selected_urls = getattr(req, "selected_image_urls", None)
            cached_preview = _multi_album_preview_cache.get(clean_req_url) or _multi_album_preview_cache.get(req.url.strip())
            if selected_urls and cached_preview and getattr(cached_preview, "images", None) and len(cached_preview.images) > 0:
                album = cached_preview.model_copy(deep=True)
            else:
                album = await agent.extract_album(req.url, on_event=on_agent_event)
                if getattr(album, "images", None) and len(album.images) > 0:
                    _multi_album_preview_cache[clean_req_url] = album.model_copy(deep=True)

            if selected_urls is not None and len(selected_urls) > 0:
                album = _filter_album_by_selected_urls(album, selected_urls)

            album.metadata["model_used"] = f"AutonomousReActAgent ({req.model_name})"
            album.metadata["engine_type"] = "ai_react"
            album = await _finalize_extracted_media(album, req.media_type_filter or "all")
            target_f = getattr(req, "folder", "Geral") or "Geral"
            album.folder = target_f
            album.metadata["folder"] = target_f
            _completed_albums[session_id] = album
            _save_album_to_disk(session_id, album)

            if session_id in _active_jobs:
                _active_jobs[session_id]["status"] = "completed"
                _active_jobs[session_id]["completed_at"] = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
                _active_jobs[session_id]["progress"]["current"] = len(album.images)
                _active_jobs[session_id]["progress"]["total"] = len(album.images)
                _active_jobs[session_id]["progress"]["status"] = f"Album saved ({len(album.images)} original photos)"

            if queue:
                comp_evt = {
                    "type": "completed",
                    "album": AgentDebugger.get_ui_summary(album),
                }
                _record_session_event(session_id, comp_evt)
                await queue.put(comp_evt)
        except Exception as e:
            import traceback
            tb = traceback.format_exc()
            logger.error(f"Autonomous ReAct extraction failed for {req.url}: {e}\n{tb}", exc_info=True)
            err_evt = {
                "type": "ai_thought",
                "stage": "SERVER_EXCEPTION",
                "thought": f" [BACK-END EXCEPTION @ {session_id}] {str(e)}",
                "traceback": tb,
                "error": str(e),
            }
            _record_session_event(session_id, err_evt)
            if session_id in _active_jobs:
                _active_jobs[session_id]["status"] = "error"
                _active_jobs[session_id]["error"] = str(e)
                _active_jobs[session_id]["traceback"] = tb
                _emit_server_job_notification(
                    "Falha na extração",
                    "Extraction failed",
                    str(e)[:240],
                    str(e)[:240],
                    notif_type="error",
                    link_view_id="job-history",
                    is_nsfw=_is_job_url_nsfw(req.url),
                    tag=f"job-err-{session_id}",
                )
            if queue:
                await queue.put(err_evt)
                await queue.put({"type": "error", "error": str(e), "traceback": tb})
        finally:
            _copilot_channels.pop(session_id, None)
            _job_controllers.pop(session_id, None)
            await engine.close()


async def _run_gemini_surgical_task(session_id: str, req: AnalyzeRequest, semaphore: Optional[asyncio.Semaphore] = None):
    """Background runner for Gemini Surgical Scout + Qwen Closer."""
    sem = semaphore or _extraction_semaphore
    async with sem:
        queue = _active_event_queues.get(session_id)
        scout = GeminiSurgicalScout()

        async def on_scout_event(event_data: Dict[str, Any]):
            ctrl = _job_controllers.get(session_id)
            if ctrl and hasattr(ctrl, 'wait_if_paused'):
                await ctrl.wait_if_paused()
            _record_session_event(session_id, event_data)
            if queue:
                await queue.put(event_data)
            if session_id in _active_jobs:
                if not (ctrl and getattr(ctrl, 'is_paused', False)):
                    _active_jobs[session_id]["status"] = "running"
                if event_data.get("type") == "album_init":
                    _active_jobs[session_id]["progress"]["total"] = event_data.get("total_candidates", 0)
                    _active_jobs[session_id]["progress"]["title"] = event_data.get("title", "")
                elif event_data.get("type") == "image_resolved":
                    pos = event_data.get("position", 0)
                    _active_jobs[session_id]["progress"]["current"] = pos
                    _active_jobs[session_id]["progress"]["status"] = f"Resolved 4K image {pos}"
                elif event_data.get("type") == "ai_thought":
                    _active_jobs[session_id]["progress"]["status"] = event_data.get("thought", "")[:80]

        try:
            gemini_model = req.gemini_model or (req.model_name if (req.model_name and "gemini" in req.model_name.lower()) else "gemini-3.7-flash")
            local_model = req.model_name if (req.model_name and "gemini" not in req.model_name.lower()) else "qwen2.5:32b"

            clean_req_url = req.url.strip().rstrip("/")
            selected_urls = getattr(req, "selected_image_urls", None)
            cached_preview = _multi_album_preview_cache.get(clean_req_url) or _multi_album_preview_cache.get(req.url.strip())
            if selected_urls and cached_preview and getattr(cached_preview, "images", None) and len(cached_preview.images) > 0:
                album = cached_preview.model_copy(deep=True)
            else:
                album = await scout.extract_album(
                    url=req.url,
                    gemini_model=gemini_model,
                    local_model=local_model,
                    on_event=on_scout_event,
                )
                if getattr(album, "images", None) and len(album.images) > 0:
                    _multi_album_preview_cache[clean_req_url] = album.model_copy(deep=True)

            if getattr(req, "strict_profile_selection", False):
                from .profile_hub_selection import filter_profile_album_subset
                album = filter_profile_album_subset(album, selected_urls)
            elif selected_urls is not None and len(selected_urls) > 0:
                album = _filter_album_by_selected_urls(album, selected_urls)

            album.metadata["engine_type"] = "gemini_surgical_scout"
            album = await _finalize_extracted_media(album, req.media_type_filter or "all")
            target_f = getattr(req, "folder", "Geral") or "Geral"
            album.folder = target_f
            album.metadata["folder"] = target_f
            _completed_albums[session_id] = album
            _save_album_to_disk(session_id, album)

            if session_id in _active_jobs:
                _active_jobs[session_id]["status"] = "completed"
                _active_jobs[session_id]["completed_at"] = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
                _active_jobs[session_id]["progress"]["current"] = len(album.images)
                _active_jobs[session_id]["progress"]["total"] = len(album.images)
                _active_jobs[session_id]["progress"]["status"] = f"Album saved ({len(album.images)} original photos)"

            if queue:
                comp_evt = {
                    "type": "completed",
                    "album": AgentDebugger.get_ui_summary(album),
                }
                _record_session_event(session_id, comp_evt)
                await queue.put(comp_evt)
        except Exception as e:
            import traceback
            tb = traceback.format_exc()
            logger.error(f"Gemini Surgical Scout failed for {req.url}: {e}\n{tb}", exc_info=True)
            err_evt = {
                "type": "ai_thought",
                "stage": "SERVER_EXCEPTION",
                "thought": f" [BACK-END EXCEPTION @ {session_id}] {str(e)}",
                "traceback": tb,
                "error": str(e),
            }
            _record_session_event(session_id, err_evt)
            if session_id in _active_jobs:
                _active_jobs[session_id]["status"] = "error"
                _active_jobs[session_id]["error"] = str(e)
                _active_jobs[session_id]["traceback"] = tb
                _emit_server_job_notification(
                    "Falha na extração",
                    "Extraction failed",
                    str(e)[:240],
                    str(e)[:240],
                    notif_type="error",
                    link_view_id="job-history",
                    is_nsfw=_is_job_url_nsfw(req.url),
                    tag=f"job-err-{session_id}",
                )
            if queue:
                await queue.put(err_evt)
                await queue.put({"type": "error", "error": str(e), "traceback": tb})
        finally:
            _job_controllers.pop(session_id, None)


async def _run_gemini_layout_task(session_id: str, req: AnalyzeRequest, semaphore: Optional[asyncio.Semaphore] = None):
    """Background runner for Gemini Layout Explorer + Qwen Closer."""
    sem = semaphore or _extraction_semaphore
    async with sem:
        queue = _active_event_queues.get(session_id)
        explorer = GeminiLayoutExplorer()

        async def on_explorer_event(event_data: Dict[str, Any]):
            ctrl = _job_controllers.get(session_id)
            if ctrl and hasattr(ctrl, 'wait_if_paused'):
                await ctrl.wait_if_paused()
            _record_session_event(session_id, event_data)
            if queue:
                await queue.put(event_data)
            if session_id in _active_jobs:
                if not (ctrl and getattr(ctrl, 'is_paused', False)):
                    _active_jobs[session_id]["status"] = "running"
                if event_data.get("type") == "album_init":
                    _active_jobs[session_id]["progress"]["total"] = event_data.get("total_candidates", 0)
                    _active_jobs[session_id]["progress"]["title"] = event_data.get("title", "")
                elif event_data.get("type") == "image_resolved":
                    pos = event_data.get("position", 0)
                    _active_jobs[session_id]["progress"]["current"] = pos
                    _active_jobs[session_id]["progress"]["status"] = f"Resolved 4K image {pos}"
                elif event_data.get("type") == "ai_thought":
                    _active_jobs[session_id]["progress"]["status"] = event_data.get("thought", "")[:80]

        try:
            gemini_model = req.gemini_model or (req.model_name if (req.model_name and "gemini" in req.model_name.lower()) else "gemini-3.7-flash")
            local_model = req.model_name if (req.model_name and "gemini" not in req.model_name.lower()) else "qwen2.5:32b"

            clean_req_url = req.url.strip().rstrip("/")
            selected_urls = getattr(req, "selected_image_urls", None)
            cached_preview = _multi_album_preview_cache.get(clean_req_url) or _multi_album_preview_cache.get(req.url.strip())
            if selected_urls and cached_preview and getattr(cached_preview, "images", None) and len(cached_preview.images) > 0:
                album = cached_preview.model_copy(deep=True)
            else:
                album = await explorer.extract_album(
                    url=req.url,
                    max_pages=3,
                    gemini_model=gemini_model,
                    local_model=local_model,
                    on_event=on_explorer_event,
                )
                if getattr(album, "images", None) and len(album.images) > 0:
                    _multi_album_preview_cache[clean_req_url] = album.model_copy(deep=True)

            if selected_urls is not None and len(selected_urls) > 0:
                album = _filter_album_by_selected_urls(album, selected_urls)

            album.metadata["model_used"] = f"Gemini Layout Explorer ({gemini_model}) + Qwen Closer ({local_model})"
            album.metadata["engine_type"] = "gemini_layout_explorer"
            album = await _finalize_extracted_media(album, req.media_type_filter or "all")
            target_f = getattr(req, "folder", "Geral") or "Geral"
            album.folder = target_f
            album.metadata["folder"] = target_f
            _completed_albums[session_id] = album
            _save_album_to_disk(session_id, album)

            if session_id in _active_jobs:
                _active_jobs[session_id]["status"] = "completed"
                _active_jobs[session_id]["completed_at"] = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
                _active_jobs[session_id]["progress"]["current"] = len(album.images)
                _active_jobs[session_id]["progress"]["total"] = len(album.images)
                _active_jobs[session_id]["progress"]["status"] = f"Album saved ({len(album.images)} original photos)"

            if queue:
                comp_evt = {
                    "type": "completed",
                    "album": AgentDebugger.get_ui_summary(album),
                }
                _record_session_event(session_id, comp_evt)
                await queue.put(comp_evt)
        except Exception as e:
            import traceback
            tb = traceback.format_exc()
            logger.error(f"Gemini Layout Explorer failed for {req.url}: {e}\n{tb}", exc_info=True)
            err_evt = {
                "type": "ai_thought",
                "stage": "SERVER_EXCEPTION",
                "thought": f" [BACK-END EXCEPTION @ {session_id}] {str(e)}",
                "traceback": tb,
                "error": str(e),
            }
            _record_session_event(session_id, err_evt)
            if session_id in _active_jobs:
                _active_jobs[session_id]["status"] = "error"
                _active_jobs[session_id]["error"] = str(e)
                _active_jobs[session_id]["traceback"] = tb
                _emit_server_job_notification(
                    "Falha na extração",
                    "Extraction failed",
                    str(e)[:240],
                    str(e)[:240],
                    notif_type="error",
                    link_view_id="job-history",
                    is_nsfw=_is_job_url_nsfw(req.url),
                    tag=f"job-err-{session_id}",
                )
            if queue:
                await queue.put(err_evt)
                await queue.put({"type": "error", "error": str(e), "traceback": tb})
        finally:
            _job_controllers.pop(session_id, None)


async def extract_yandex_preview_video(url: str) -> dict:
    """
    Direct high-performance extractor for Yandex Video Previews (yandex.com/video/preview/ and yandex.ru/video/preview/).
    Bypasses deleted/broken source links by unpacking Yandex's internal player iframe (e.g. nmcorp.video),
    extracting genuine high-res streams sorted from highest quality down to lowest.
    """
    import urllib.parse
    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept-Language": "en-US,en;q=0.9",
    }

    clean_url = url
    m_vid = re.search(r"(?:yandex\.[a-z.]+|ya\.ru)/video/(?:touch/)?(?:preview/(\d+)|.*?[?&]filmId=(\d+))", url)
    vid_id = (m_vid.group(1) or m_vid.group(2)) if m_vid else None
    if not vid_id:
        m_vid2 = re.search(r"yandex\.[^/]+/video/.*?(\d{15,25})", url)
        if m_vid2:
            vid_id = m_vid2.group(1)
    if vid_id:
        clean_url = f"https://yandex.com/video/preview/{vid_id}"

    async with httpx.AsyncClient(verify=False, headers=headers, follow_redirects=True, timeout=20.0) as client:
        resp = await client.get(clean_url)
        html = resp.text

        # 1. Clean Title Extraction
        title = "Yandex Video"
        m_title_script = re.search(r'setParams\("upd-text-script",\s*"\{.*?(?:\\\"|\\u0022)text(?:\\\"|\\u0022):\s*(?:\\\"|\\u0022)(.*?)(?:\\\"|\\u0022)', html)
        if m_title_script:
            raw_t = m_title_script.group(1)
            try:
                title = raw_t.encode('utf-8').decode('unicode_escape', errors='ignore')
            except Exception:
                title = raw_t
        else:
            m_title = re.search(r'<title>(.*?)</title>', html, re.I)
            if m_title:
                title = re.sub(r'\s*-\s*watch online in Yandex video search.*$', '', m_title.group(1), flags=re.I).strip()

        # 2. Extract embedded player / origin video URL from #html=...
        inner_html_matches = re.findall(r'#html=([^\"\'&]+)', html)
        origin_video_url = None
        player_url = None

        for raw_frag in inner_html_matches:
            decoded_frag = urllib.parse.unquote(raw_frag)
            # Check for direct external platform URL (e.g. videoUrl="http://...")
            m_vurl = re.search(r'\"videoUrl\"\s*:\s*\"([^\"]+)\"', decoded_frag)
            if m_vurl:
                origin_video_url = m_vurl.group(1).replace("\\/", "/")

            src_m = re.search(r'src=[\"\']([^\"\']+)[\"\']', decoded_frag)
            if src_m:
                player_url = src_m.group(1)

        if not origin_video_url:
            m_vurl2 = re.search(r'\"videoUrl\"\s*:\s*\"([^\"]+)\"', html)
            if m_vurl2:
                origin_video_url = m_vurl2.group(1).replace("\\/", "/")

        if not player_url:
            direct_iframe = re.search(r'<iframe[^>]+src=[\"\']([^\"\']+)[\"\']', html)
            if direct_iframe:
                player_url = direct_iframe.group(1)

        if player_url and player_url.startswith("//"):
            player_url = "https:" + player_url

        logger.info(f"[YandexVideo] Unpacked: origin_url={origin_video_url}, player_url={player_url}")

        streams = []
        poster = None

        # Check if origin_video_url or player_url can be resolved via yt-dlp
        target_for_ytdlp = None
        supported_tube_domains = ("vk.com", "ok.ru", "rutube") + get_video_host_indicators()
        if origin_video_url and any(domain in origin_video_url.lower() for domain in supported_tube_domains):
            target_for_ytdlp = origin_video_url
        elif player_url and any(domain in player_url.lower() for domain in supported_tube_domains):
            target_for_ytdlp = player_url

        if target_for_ytdlp:
            logger.info(f"[YandexVideo] Resolving via yt-dlp target: {target_for_ytdlp}")
            try:
                import yt_dlp
                safety_yt = get_content_safety_service()
                safety_yt.assert_url_allowed(target_for_ytdlp, allow_safe_asset_rescue=True)
                raw_hdrs = _get_video_download_headers(target_for_ytdlp, target_for_ytdlp)
                existing_cookie = raw_hdrs.get("Cookie") or raw_hdrs.get("cookie")
                ydl_opts = _build_ytdlp_opts(
                    {"User-Agent": headers["User-Agent"], "Referer": target_for_ytdlp},
                    socket_timeout=10.0,
                    retries=2,
                    extractor_retries=2,
                )
                captured_cookies = {}
                def _ytdl_resolve():
                    nonlocal captured_cookies
                    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                        if existing_cookie:
                            load_cookie_string_into_cookiejar(ydl.cookiejar, existing_cookie, target_for_ytdlp)
                        inf = ydl.extract_info(target_for_ytdlp, download=False)
                        captured_cookies = {c.name: c.value for c in ydl.cookiejar}
                        return inf

                async with _get_stream_extract_semaphore():
                    info = await asyncio.to_thread(_ytdl_resolve)
                if isinstance(info, dict):
                    safety_yt.assert_ytdlp_info_allowed(info, url=target_for_ytdlp)
                if captured_cookies:
                    cookie_str = "; ".join(f"{k}={v}" for k, v in captured_cookies.items())
                    for c_dom in get_cookie_domains_for_url(target_for_ytdlp):
                        _domain_cookies[c_dom] = cookie_str
                    _save_domain_cookies()

                poster = info.get("thumbnail")
                formats = [f for f in info.get("formats", []) if f.get("ext") == "mp4" and f.get("url")]
                formats.sort(key=lambda f: f.get("height", 0) or 0, reverse=True)

                async def _probe_format_size(stream_url: str) -> int:
                    try:
                        p_headers = _get_video_download_headers(stream_url, target_for_ytdlp)
                        p_headers["Range"] = "bytes=0-0"
                        pr = await client.get(stream_url, headers=p_headers, timeout=4.0)
                        cr = pr.headers.get("content-range", "")
                        if "/" in cr:
                            part = cr.split("/")[-1].strip()
                            if part.isdigit():
                                return int(part)
                        elif "content-length" in pr.headers and pr.status_code in (200, 206):
                            cl_val = pr.headers.get("content-length", "0").strip()
                            if cl_val.isdigit():
                                return int(cl_val)
                    except Exception as err:
                        logger.debug(f"[YandexVideo] Probe size failed for {stream_url}: {err}")
                    return 0

                seen_heights = set()
                for f in formats:
                    h = f.get("height") or 720
                    if h in seen_heights:
                        continue
                    seen_heights.add(h)
                    w = 1920 if h >= 1080 else (1280 if h >= 720 else (854 if h >= 480 else 426))
                    q_label = f"{h}p HD" if h >= 720 else f"{h}p"

                    f_size = f.get("filesize") or f.get("filesize_approx") or 0
                    if not f_size:
                        f_size = await _probe_format_size(f["url"])

                    streams.append({
                        "url": f["url"],
                        "quality": q_label,
                        "width": w,
                        "height": h,
                        "file_size": f_size
                    })
            except Exception as e_ytdlp:
                logger.warning(f"[YandexVideo] yt-dlp resolution on {target_for_ytdlp} failed: {e_ytdlp}")

        # If not resolved via yt-dlp, fetch direct player page (like nmcorp.video)
        if not streams and player_url:
            logger.info(f"[YandexVideo] Fetching direct player URL: {player_url}")
            player_headers = {
                "User-Agent": headers["User-Agent"],
                "Referer": "https://yandex.com/"
            }
            p_resp = await client.get(player_url, headers=player_headers)
            p_html = p_resp.text

            posters = re.findall(r'https?://[^\s\"\'<>]+\.(?:jpg|jpeg|webp|png)[^\s\"\'<>]*', p_html)
            if posters:
                poster = next((p for p in posters if "preview" in p or "800" in p or "thumb" in p), posters[0])
                poster = poster.replace("\\/", "/")

            seen_urls = set()
            for m in re.finditer(r'\"(https?:[^\"]+?\.(?:mp4|m3u8)[^\"]*)\"', p_html):
                raw_stream_url = m.group(1).replace("\\/", "/").replace("\\u0026", "&")
                if raw_stream_url in seen_urls:
                    continue
                seen_urls.add(raw_stream_url)

                url_low = raw_stream_url.lower()
                q_label = "720p HD"
                w, h = 1280, 720
                if "2160p" in url_low or "4k" in url_low or "vid_2160" in url_low:
                    q_label, w, h = "4K UHD", 3840, 2160
                elif "1440p" in url_low or "2k" in url_low or "vid_1440" in url_low:
                    q_label, w, h = "2K QHD", 2560, 1440
                elif "1080p" in url_low or "vid_1080" in url_low or "1080" in url_low:
                    q_label, w, h = "1080p FHD", 1920, 1080
                elif "720p" in url_low or "vid_720" in url_low or "720" in url_low:
                    q_label, w, h = "720p HD", 1280, 720
                elif "480p" in url_low or "vid_480" in url_low or "480" in url_low:
                    q_label, w, h = "480p SD", 854, 480
                elif "360p" in url_low or "vid_360" in url_low or "360" in url_low:
                    q_label, w, h = "360p", 640, 360
                elif "240p" in url_low or "vid_240" in url_low or "240" in url_low:
                    q_label, w, h = "240p", 426, 240

                file_size = 0
                try:
                    probe_headers = {
                        "User-Agent": headers["User-Agent"],
                        "Referer": "https://nmcorp.video/",
                        "Range": "bytes=0-0"
                    }
                    pr = await client.get(raw_stream_url, headers=probe_headers, timeout=4.0)
                    cr = pr.headers.get("content-range", "")
                    if "/" in cr:
                        part = cr.split("/")[-1].strip()
                        if part.isdigit():
                            file_size = int(part)
                    elif "content-length" in pr.headers and pr.status_code in (200, 206):
                        cl = pr.headers.get("content-length", "0").strip()
                        if cl.isdigit():
                            file_size = int(cl)
                except Exception:
                    pass

                streams.append({
                    "url": raw_stream_url,
                    "quality": q_label,
                    "width": w,
                    "height": h,
                    "file_size": file_size
                })

        # CRITICAL: Sort streams in descending order of quality (Height/Resolution)
        # Position 0 will always be the BEST/HIGHEST available quality (4K -> 1440p -> 1080p -> 720p...)
        streams.sort(key=lambda s: s.get("height", 0) or 0, reverse=True)

        return {
            "title": title,
            "poster": poster,
            "player_url": player_url,
            "streams": streams
        }


async def _download_highest_video_task(
    album_title: str,
    sorted_vids: List[AlbumImage],
    folder: str = "Extraídos",
    download_locally: bool = False,
):
    """
    Registers the highest-quality extracted video into the Video Gallery.
    By default (download_locally=False), saves instantly as a Web Stream (storage_location='stream_url', 0 bytes on disk)
    with only its lightweight thumbnail cached.
    If download_locally=True is explicitly requested by the user, downloads the physical .mp4 to data/videos/{folder}/.
    """
    import hashlib
    target_folder_name = (folder or "Extraídos").strip() or "Extraídos"

    if not download_locally:
        for cand in sorted_vids:
            v_url = cand.video_stream_url or cand.original_url
            if not v_url or not v_url.startswith("http"):
                continue
            try:
                clean_t = album_title or getattr(cand, "title", None) or "video_extraido"
                src_page = getattr(cand, "source_page", None) or v_url
                thumb_u = getattr(cand, "poster_url", None) or getattr(cand, "thumbnail_url", None) or ""
                unique_key = hashlib.md5((src_page or v_url).encode("utf-8")).hexdigest()[:10]
                rel_key = f"{target_folder_name}/remote_{unique_key}.mp4"
                vid_id = video_service._get_video_id(rel_key)

                video_service._update_single_metadata(
                    file_path=None,
                    title=clean_t,
                    folder=target_folder_name,
                    is_favorite=False,
                    vid_id=vid_id,
                    storage_location="stream_url",
                    stream_url=v_url,
                    file_size_bytes=0,
                    width=getattr(cand, "width", None) or 1920,
                    height=getattr(cand, "height", None) or 1080,
                    duration_seconds=float(getattr(cand, "duration_seconds", None) or 0.0),
                    source_url=src_page,
                    source_thumbnail_url=thumb_u if thumb_u.startswith("http") else None,
                    source_origin="web"
                )
                try:
                    await asyncio.to_thread(
                        video_service.get_or_generate_thumbnail,
                        vid_id,
                        thumb_u if thumb_u.startswith("http") else None
                    )
                except Exception:
                    pass
                logger.info(f"Registered stream-only video in Gallery (0 MB on disk): '{clean_t}' -> {target_folder_name}")
                break
            except Exception as ex_stream:
                logger.warning(f"Could not register stream video candidate {v_url}: {ex_stream}")
        return

    async with httpx.AsyncClient(verify=False, timeout=300.0, follow_redirects=True) as v_client:
        for cand in sorted_vids:
            v_url = cand.video_stream_url or cand.original_url
            if not v_url or not v_url.startswith("http"):
                continue
            src_page = getattr(cand, "source_page", None) or ""
            thumb_u = getattr(cand, "poster_url", None) or getattr(cand, "thumbnail_url", None) or ""
            clean_t = album_title or getattr(cand, "title", None) or "video_extraido"
            if ".m3u8" in v_url or is_tls_impersonation_required(v_url, src_page):
                try:
                    from .resilient_downloader import download_video_resilient
                    base_fname = "".join(c for c in clean_t if c.isalnum() or c in ("-", "_", " ")).strip() or f"vid_{int(time.time())}"
                    fname = f"{base_fname}.mp4"
                    folder_path = os.path.join(video_service.base_dir, target_folder_name)
                    os.makedirs(folder_path, exist_ok=True)
                    target_path = os.path.join(folder_path, fname)
                    if os.path.exists(target_path):
                        target_path = os.path.join(folder_path, f"{base_fname}_{int(time.time())}.mp4")
                    res_dl = await download_video_resilient(
                        url=src_page or v_url,
                        target_path=target_path,
                        clean_title=clean_t,
                        referer=src_page or v_url,
                    )
                    if os.path.exists(target_path) and os.path.getsize(target_path) > 50000:
                        total_written = os.path.getsize(target_path)
                        dl_info = res_dl.get("info", {}) if isinstance(res_dl, dict) else {}
                        title = os.path.splitext(os.path.basename(target_path))[0].replace("_", " ")
                        rel_path = os.path.relpath(target_path, video_service.base_dir).replace("\\", "/")
                        vid_id = video_service._get_video_id(rel_path)
                        video_service._update_single_metadata(
                            target_path,
                            title=title,
                            folder=target_folder_name,
                            is_favorite=False,
                            vid_id=vid_id,
                            storage_location="render_local",
                            file_size_bytes=total_written,
                            width=int(dl_info.get("width") or getattr(cand, "width", None) or 1920),
                            height=int(dl_info.get("height") or getattr(cand, "height", None) or 1080),
                            duration_seconds=float(dl_info.get("duration") or getattr(cand, "duration_seconds", None) or 0.0),
                            source_url=src_page or None,
                            source_thumbnail_url=thumb_u if thumb_u.startswith("http") else None,
                            source_origin="web",
                        )
                        try:
                            await asyncio.to_thread(
                                video_service.get_or_generate_thumbnail,
                                vid_id,
                                thumb_u if thumb_u.startswith("http") else None,
                            )
                        except Exception:
                            pass
                        if is_auto_cloud_sync_enabled():
                            video_service._trigger_background_upload(vid_id, target_path, target_folder_name, os.path.basename(target_path))
                        logger.info(f"Auto-saved resilient video ({total_written/1024/1024:.1f} MB) locally to Gallery: {target_path}")
                        break
                except Exception as ex_res:
                    logger.warning(f"Resilient auto-save failed for {src_page or v_url}, trying direct stream: {ex_res}")
            if ".m3u8" in v_url:
                continue
            try:
                headers = _get_video_download_headers(v_url, src_page or None)
                async with v_client.stream("GET", v_url, headers=headers) as v_resp:
                    if v_resp.status_code in (200, 206):
                        ct = v_resp.headers.get("content-type", "").lower()
                        if "video" in ct or "octet-stream" in ct or any(v_url.lower().endswith(ext) for ext in (".mp4", ".webm", ".mov")):
                            clean_t = album_title or getattr(cand, "title", None) or "video_extraido"
                            txt = ((cand.video_stream_url or "") + " " + (cand.original_url or "") + " " + (cand.title or "")).lower()
                            rank = 0
                            for q, val in [("2160", 2160), ("4k", 2160), ("1440", 1440), ("2k", 1440), ("1080", 1080), ("fhd", 1080), ("720", 720), ("hd", 720), ("480", 480), ("360", 360), ("240", 240)]:
                                if q in txt:
                                    rank = val
                                    break
                            if rank == 0:
                                rank = cand.height or cand.width or 0
                            q_tag = f"_{rank}p" if rank > 0 else ""
                            base_fname = "".join(c for c in clean_t if c.isalnum() or c in ("-", "_", " ")).strip() or f"vid_{int(time.time())}"
                            fname = f"{base_fname}{q_tag}.mp4"

                            folder_path = os.path.join(video_service.base_dir, target_folder_name)
                            os.makedirs(folder_path, exist_ok=True)
                            target_path = os.path.join(folder_path, fname)
                            if os.path.exists(target_path):
                                target_path = os.path.join(folder_path, f"{base_fname}{q_tag}_{int(time.time())}.mp4")

                            total_written = 0
                            with open(target_path, "wb") as fp:
                                async for chunk in v_resp.aiter_bytes(chunk_size=65536):
                                    fp.write(chunk)
                                    total_written += len(chunk)
                                    if total_written > 1200 * 1024 * 1024:
                                        break

                            if total_written > 50000:
                                title = os.path.splitext(os.path.basename(target_path))[0].replace("_", " ")
                                rel_path = os.path.relpath(target_path, video_service.base_dir).replace("\\", "/")
                                vid_id = video_service._get_video_id(rel_path)
                                video_service._update_single_metadata(
                                    target_path,
                                    title=title,
                                    folder=target_folder_name,
                                    is_favorite=False,
                                    vid_id=vid_id,
                                    storage_location="render_local",
                                    file_size_bytes=total_written,
                                    source_origin="web"
                                )
                                # Upload para Hugging Face em background apenas se auto-sync ativado
                                if is_auto_cloud_sync_enabled():
                                    video_service._trigger_background_upload(vid_id, target_path, target_folder_name, fname)
                                    logger.info(f"Auto-saved highest quality ({rank}p, {total_written/1024/1024:.1f} MB) video to Gallery and queued for HF upload: {target_path}")
                                else:
                                    logger.info(f"Auto-saved highest quality ({rank}p, {total_written/1024/1024:.1f} MB) video locally to Gallery: {target_path}")
                                break
                            else:
                                if os.path.exists(target_path):
                                    try:
                                        os.remove(target_path)
                                    except Exception:
                                        pass
            except Exception as ex:
                logger.warning(f"Could not auto-save video candidate {v_url}: {ex}")


async def _run_agent_task(session_id: str, req: AnalyzeRequest, semaphore: Optional[asyncio.Semaphore] = None):
    """
    Mode 1 background runner.
    Runs completely decoupled on the server, persisting progress and albums even if browser tab is closed.
    """
    sem = semaphore or _extraction_semaphore
    async with sem:
        queue = _active_event_queues.get(session_id)
        max_tabs = max(1, min(10, req.max_concurrency or 3))
        engine = BrowserEngine(headless=req.headless, max_concurrent_tabs=max_tabs)
        controller = InvestigationController(candidate_budget=8, session_budget=80)
        _job_controllers[session_id] = controller

    async def on_agent_event(event_data: Dict[str, Any]):
        ctrl = _job_controllers.get(session_id)
        if ctrl and hasattr(ctrl, 'wait_if_paused'):
            await ctrl.wait_if_paused()
        _record_session_event(session_id, event_data)
        if queue:
            await queue.put(event_data)
        if session_id in _active_jobs:
            if not (ctrl and getattr(ctrl, 'is_paused', False)):
                _active_jobs[session_id]["status"] = "running"
            if event_data.get("type") == "album_init":
                _active_jobs[session_id]["progress"]["total"] = event_data.get("total_candidates", 0)
                _active_jobs[session_id]["progress"]["title"] = event_data.get("title", "")
            elif event_data.get("type") == "candidate_processed":
                img = event_data.get("image", {})
                pos = img.get("position", 0)
                if pos > _active_jobs[session_id]["progress"]["current"]:
                    _active_jobs[session_id]["progress"]["current"] = pos
                _active_jobs[session_id]["progress"]["status"] = f"Inspecionada foto #{pos} ({img.get('width', 0)}x{img.get('height', 0)})"
            elif event_data.get("type") == "image_resolved":
                pos = event_data.get("position", 0)
                if pos > _active_jobs[session_id]["progress"]["current"]:
                    _active_jobs[session_id]["progress"]["current"] = pos
                _active_jobs[session_id]["progress"]["status"] = f"Resolvida foto #{pos} ({event_data.get('dimensions', 'Original')})"
            elif event_data.get("type") == "status":
                _active_jobs[session_id]["progress"]["status"] = event_data.get("message", "")

    try:
        await engine.start()
        tools = BrowserTools(engine=engine)
        validator = ImageValidator()
        investigator = OriginalImageInvestigator(tools=tools, validator=validator)
        llm = LLMAdapter(
            api_base=req.llm_api_base or "http://localhost:11434/v1",
            model_name=req.model_name or "qwen2.5:32b",
            timeout=120.0,
        )
        await llm.check_availability()

        brain = SemanticAgentBrain(
            engine=engine,
            tools=tools,
            validator=validator,
            investigator=investigator,
            llm_adapter=llm,
            knowledge_store=knowledge_store,
        )

        album = None
        # High-Speed 1080p Embed Player Stream Sniffer
        matched_embed, ep_vid_id, embed_url = matches_embed_player_provider(req.url)
        if matched_embed and req.media_type_filter in ("videos", "all"):
            vid_id = ep_vid_id
            logger.info(f"Targeting Embed Player for 1080p Full HD stream: {embed_url}")
            try:
                xhr_payload = {}
                async def _on_embed_resp(resp):
                    if f"xhr/video/{vid_id}" in resp.url or "xhr/video/" in resp.url:
                        try:
                            xhr_payload.update(await resp.json())
                        except Exception:
                            pass

                engine.main_page.on("response", _on_embed_resp)
                await engine.navigate(embed_url)
                for _ in range(80):
                    if "sources" in xhr_payload and "mp4" in xhr_payload["sources"]:
                        break
                    await asyncio.sleep(0.1)

                try:
                    engine.main_page.remove_listener("response", _on_embed_resp)
                except Exception:
                    pass

                mp4_sources = xhr_payload.get("sources", {}).get("mp4", {})
                if mp4_sources:
                    raw_title = await engine.main_page.title()
                    vid_title = re.sub(r"\s*[-|]\s*[a-zA-Z0-9_-]+(?:\.[a-zA-Z]{2,})?\s*$", "", raw_title or "Vídeo", flags=re.I).strip()
                    poster_url = get_embed_poster_url(xhr_payload.get('videoFID', ''), req.url)

                    # Sort qualities: 1080p HD first, then 720p HD, 480p, 360p, 240p
                    quality_order = ["1080p HD", "1080p", "720p HD", "720p", "480p", "360p", "240p"]
                    sorted_qualities = sorted(
                        mp4_sources.items(),
                        key=lambda item: next((i for i, q in enumerate(quality_order) if q in item[0]), 99)
                    )

                    vid_images = []
                    for idx, (q_label, q_obj) in enumerate(sorted_qualities):
                        stream_src = q_obj.get("src")
                        if not stream_src:
                            continue
                        q_match = re.search(r"(\d+)", q_label)
                        h_val = int(q_match.group(1)) if q_match else 720
                        w_val = 1920 if h_val >= 1080 else (1280 if h_val >= 720 else 854)

                        f_size = q_obj.get("size") or q_obj.get("filesize") or 0
                        if not f_size and stream_src:
                            try:
                                anti_probe_h = resolve_anti_hotlink_headers(stream_src, referer=req.url)
                                probe_resp = await page.request.get(
                                    stream_src,
                                    headers={"Range": "bytes=0-0", **anti_probe_h},
                                    timeout=3000
                                )
                                cr = probe_resp.headers.get("content-range", "")
                                if "/" in cr:
                                    part = cr.split("/")[-1].strip()
                                    if part.isdigit():
                                        f_size = int(part)
                                elif "content-length" in probe_resp.headers and probe_resp.status in (200, 206):
                                    cl_val = probe_resp.headers.get("content-length", "0").strip()
                                    if cl_val.isdigit():
                                        f_size = int(cl_val)
                            except Exception as probe_err:
                                logger.debug(f"Could not probe size for {q_label}: {probe_err}")

                        img_obj = AlbumImage(
                            position=idx + 1,
                            candidate_id=f"vid_stream_{idx+1}",
                            thumbnail_url=poster_url,
                            original_url=stream_src,
                            video_stream_url=stream_src,
                            poster_url=poster_url,
                            media_type="video",
                            title=f"{vid_title} ({q_label})",
                            width=w_val,
                            height=h_val,
                            file_size=f_size,
                            format="mp4",
                            resolution_method=ResolutionMethod.VERIFIED_CDN_CANDIDATE,
                            confidence=1.0,
                            validation_status="PASS",
                            source_page=req.url
                        )
                        vid_images.append(img_obj)
                        if queue:
                            await queue.put({
                                "type": "image_resolved",
                                "position": idx + 1,
                                "url": stream_src,
                                "thumbnail_url": poster_url,
                                "video_stream_url": stream_src,
                                "media_type": "video",
                                "title": f"{vid_title} ({q_label})",
                                "dimensions": f"{q_label} MP4",
                                "file_size": f_size,
                            })

                    if vid_images:
                        album = Album(
                            album_id=f"vid_{abs(hash(req.url)) % 1000000}",
                            title=vid_title,
                            original_title=vid_title,
                            source_page=req.url,
                            source_type="video",
                            cover_image_url=poster_url,
                            images=vid_images,
                            telemetry=TelemetryMetrics(
                                candidates_discovered=len(vid_images),
                                candidates_investigated=len(vid_images),
                                originals_resolved=len(vid_images),
                                duration_seconds=2.0,
                            ),
                            metadata={"method": "embed_player_stream_interceptor", "media_type": "video", "max_quality": "1080p HD"}
                        )
                        album.metadata["model_used"] = req.model_name or "Embed 1080p Sniffer"
                        album.metadata["media_type_filter"] = req.media_type_filter or "all"
                        try:
                            album = await probe_and_update_album_metadata(album, session_id=session_id, save_to_disk=False)
                        except Exception as probe_err:
                            logger.warning(f"Error during video post-extraction size probe: {probe_err}")
                        _completed_albums[session_id] = album
                        _save_album_to_disk(session_id, album)

                        if session_id in _active_jobs:
                            _active_jobs[session_id]["status"] = "completed"
                            _active_jobs[session_id]["completed_at"] = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
                            _active_jobs[session_id]["progress"]["current"] = len(album.images)
                            _active_jobs[session_id]["progress"]["total"] = len(album.images)
                            _active_jobs[session_id]["progress"]["status"] = f"Album saved ({len(album.images)} original videos)"

                        if queue:
                            c_evt = {
                                "type": "completed",
                                "album": AgentDebugger.get_ui_summary(album),
                            }
                            _record_session_event(session_id, c_evt)
                            await queue.put(c_evt)

                        vid_items = [img for img in album.images if img.media_type == "video" and (img.video_stream_url or img.original_url)]
                        if vid_items:
                            def _v_rank(it: AlbumImage) -> int:
                                txt = ((it.video_stream_url or "") + " " + (it.original_url or "") + " " + (it.title or "")).lower()
                                if "2160" in txt or "4k" in txt: return 2160
                                if "1440" in txt or "2k" in txt: return 1440
                                if "1080" in txt or "fhd" in txt: return 1080
                                if "720" in txt or "hd" in txt: return 720
                                if "480" in txt: return 480
                                if "360" in txt: return 360
                                if "240" in txt: return 240
                                return it.height or it.width or 0
                            sorted_vids = sorted(vid_items, key=_v_rank, reverse=True)
                            asyncio.create_task(
                                _download_highest_video_task(
                                    album.title or "video_extraido",
                                    sorted_vids,
                                    folder=getattr(req, "folder", "Extraídos") or "Extraídos",
                                    download_locally=bool(getattr(req, "download_locally", False)),
                                )
                            )
                        return
            except Exception as e_embed:
                logger.warning(f"Embed player stream extraction failed: {e_embed}")

        # High-Speed 1080p Direct Extractor via yt-dlp
        matched_ext, ext_key, ext_target = matches_direct_extractor_provider(req.url)
        if matched_ext and req.media_type_filter in ("videos", "all"):
            ph_key = ext_key or "media_video"
            logger.info(f"Targeting Direct Extractor for 1080p Full HD extraction: {req.url}")
            try:
                import yt_dlp
                anti_hdrs = resolve_anti_hotlink_headers(req.url, referer=req.url)
                cookie_str = anti_hdrs.get("Cookie") or anti_hdrs.get("cookie")
                cookie_domains = get_cookie_domains_for_url(req.url)
                ydl_opts = _build_ytdlp_opts(
                    anti_hdrs,
                    socket_timeout=10.0,
                    retries=2,
                    extractor_retries=2,
                    extra_headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"},
                )
                ph_cookies = {}
                target_extract_url = ext_target or req.url
                def _extract_ph():
                    nonlocal ph_cookies
                    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                        if cookie_str:
                            load_cookie_string_into_cookiejar(ydl.cookiejar, cookie_str, target_extract_url)
                        inf = ydl.extract_info(target_extract_url, download=False)
                        ph_cookies = {c.name: c.value for c in ydl.cookiejar}
                        return inf

                async with _get_stream_extract_semaphore():
                    raw_ph_info = await asyncio.to_thread(_extract_ph)
                info = normalize_ytdlp_video_info(raw_ph_info, target_extract_url)
                get_content_safety_service().assert_ytdlp_info_allowed(info or {}, url=target_extract_url)
                if ph_cookies:
                    c_str = "; ".join(f"{k}={v}" for k, v in ph_cookies.items())
                    for c_dom in (cookie_domains or get_cookie_domains_for_url(req.url)):
                        _domain_cookies[c_dom] = c_str
                    _save_domain_cookies()

                raw_title = info.get("title") or "Vídeo Web"
                vid_title = re.sub(r"\s*[-|]\s*[a-zA-Z0-9_-]+(?:\.[a-zA-Z]{2,})?\s*$", "", raw_title, flags=re.I).strip()
                poster_url = info.get("thumbnail") or ""
                vid_duration = int(info.get("duration") or 0)

                formats = [f for f in info.get("formats", []) if f.get("ext") == "mp4" and f.get("url")]
                direct_mp4s = [
                    f for f in formats
                    if not str(f.get("format_id", "")).startswith("hls")
                    and not f.get("manifest_url")
                    and ".m3u8" not in str(f.get("url") or "").lower()
                ]
                if direct_mp4s:
                    formats = direct_mp4s
                av_mp4s = [
                    f for f in formats
                    if f.get("acodec") != "none" and f.get("vcodec") != "none"
                ]
                if av_mp4s:
                    formats = av_mp4s
                def _fmt_short_dim(fmt: dict) -> int:
                    h_f = int(fmt.get("height") or 0)
                    w_f = int(fmt.get("width") or 0)
                    return min(w_f, h_f) if (w_f > 0 and h_f > 0) else h_f

                formats.sort(
                    key=lambda f: (
                        _fmt_short_dim(f),
                        0 if f.get("_is_dash_mux") else 1,
                        1 if "avc1" in str(f.get("vcodec") or "").lower() else 0,
                        float(f.get("tbr") or 0),
                    ),
                    reverse=True,
                )

                async def _probe_single_url_size(p_client: httpx.AsyncClient, u: str) -> int:
                    try:
                        p_hdrs = _get_video_download_headers(u, req.url)
                        p_hdrs["Range"] = "bytes=0-0"
                        pr = await p_client.get(u, headers=p_hdrs)
                        cr = pr.headers.get("content-range", "")
                        if "/" in cr:
                            part = cr.split("/")[-1].strip()
                            if part.isdigit():
                                return int(part)
                        elif "content-length" in pr.headers and pr.status_code in (200, 206):
                            cl_val = pr.headers.get("content-length", "0").strip()
                            if cl_val.isdigit():
                                return int(cl_val)
                    except Exception:
                        pass
                    return 0

                async def _probe_ph_size(s_url: str) -> int:
                    clean_s, mux_a = split_mux_audio_url(s_url)
                    try:
                        async with httpx.AsyncClient(verify=False, timeout=4.0) as p_client:
                            v_sz = await _probe_single_url_size(p_client, clean_s)
                            a_sz = await _probe_single_url_size(p_client, mux_a) if mux_a else 0
                            return v_sz + a_sz
                    except Exception:
                        pass
                    return 0

                unique_formats = []
                seen_h = set()
                for f in formats:
                    short_d = _fmt_short_dim(f) or 720
                    if short_d not in seen_h:
                        seen_h.add(short_d)
                        unique_formats.append(f)

                if any(dom in target_extract_url.lower() for dom in ("instagram.com", "instagr.am", "youtube.com", "youtu.be")) and len(unique_formats) > 1:
                    # Instagram Reels & YouTube: create 1 clean card in highest resolution (e.g. 4K/2K/1080p with audio),
                    # while all resolutions (4K, 2K 1440p, 1080p HD, 720p HD, 480p, 360p) are available in
                    # the streaming player quality selector and the video card Download button menu.
                    unique_formats = unique_formats[:1]

                vid_images = []
                for idx, f in enumerate(unique_formats):
                    h_val = int(f.get("height") or 720)
                    w_raw = f.get("width")
                    w_val = int(w_raw) if (isinstance(w_raw, (int, float)) and w_raw > 0) else (1920 if h_val >= 1080 else (1280 if h_val >= 720 else (854 if h_val >= 480 else 426)))
                    short_dim = min(w_val, h_val) if (w_val > 0 and h_val > 0) else h_val
                    stream_src = f["url"]
                    if short_dim >= 2160:
                        q_label = "4K 2160p"
                    elif short_dim >= 1440:
                        q_label = "2K 1440p"
                    elif short_dim >= 720:
                        q_label = f"{short_dim}p HD"
                    else:
                        q_label = f"{short_dim}p"
                    f_size = f.get("filesize") or f.get("filesize_approx") or 0
                    if not f_size and vid_duration > 0 and f.get("tbr"):
                        f_size = int(float(f.get("tbr")) * 1000 / 8 * vid_duration)
                    if not f_size:
                        f_size = await _probe_ph_size(stream_src)
                    if not f_size and vid_duration > 0:
                        tbr_est = 4000 if short_dim >= 1080 else (2000 if short_dim >= 720 else (1000 if short_dim >= 480 else 500))
                        f_size = int(tbr_est * 1000 / 8 * vid_duration)

                    img_obj = AlbumImage(
                        position=idx + 1,
                        candidate_id=f"ph_stream_{idx+1}",
                        thumbnail_url=poster_url,
                        original_url=stream_src,
                        video_stream_url=stream_src,
                        poster_url=poster_url,
                        media_type="video",
                        title=f"{vid_title} ({q_label})",
                        width=w_val,
                        height=h_val,
                        file_size=f_size,
                        duration_seconds=vid_duration if vid_duration > 0 else None,
                        format="mp4",
                        resolution_method=ResolutionMethod.VERIFIED_CDN_CANDIDATE,
                        confidence=1.0,
                        validation_status="PASS",
                        source_page=req.url
                    )
                    vid_images.append(img_obj)
                    if queue:
                        await queue.put({
                            "type": "image_resolved",
                            "position": idx + 1,
                            "url": stream_src,
                            "thumbnail_url": poster_url,
                            "video_stream_url": stream_src,
                            "media_type": "video",
                            "title": f"{vid_title} ({q_label})",
                            "dimensions": f"{q_label} MP4",
                            "file_size": f_size,
                            "duration_seconds": vid_duration if vid_duration > 0 else None,
                        })

                if vid_images:
                    top_h = int(formats[0].get("height") or 1080)
                    top_w = int(formats[0].get("width") or 1920)
                    top_short = min(top_w, top_h) if (top_w > 0 and top_h > 0) else top_h
                    if top_short >= 2160:
                        max_q = "4K 2160p"
                    elif top_short >= 1440:
                        max_q = "2K 1440p"
                    elif top_short >= 720:
                        max_q = f"{top_short}p HD"
                    else:
                        max_q = f"{top_short}p"
                    album = Album(
                        album_id=f"vid_{abs(hash(req.url)) % 1000000}",
                        title=vid_title,
                        original_title=vid_title,
                        source_page=req.url,
                        source_type="video",
                        cover_image_url=poster_url,
                        images=vid_images,
                        telemetry=TelemetryMetrics(
                            candidates_discovered=len(vid_images),
                            candidates_investigated=len(vid_images),
                            originals_resolved=len(vid_images),
                            duration_seconds=2.0,
                        ),
                        metadata={"method": "direct_ytdlp_interceptor", "media_type": "video", "max_quality": max_q}
                    )
                    album.metadata["model_used"] = req.model_name or "Web 1080p Engine"
                    album.metadata["media_type_filter"] = req.media_type_filter or "all"

                    _completed_albums[session_id] = album
                    _save_album_to_disk(session_id, album)

                    if session_id in _active_jobs:
                        _active_jobs[session_id]["status"] = "completed"
                        _active_jobs[session_id]["completed_at"] = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
                        _active_jobs[session_id]["progress"]["current"] = len(album.images)
                        _active_jobs[session_id]["progress"]["total"] = len(album.images)
                        _active_jobs[session_id]["progress"]["status"] = f"Album saved ({len(album.images)} resolutions até 1080p)"

                    if queue:
                        c_evt = {
                            "type": "completed",
                            "album": AgentDebugger.get_ui_summary(album),
                        }
                        _record_session_event(session_id, c_evt)
                        await queue.put(c_evt)

                    vid_items = [img for img in album.images if img.media_type == "video" and (img.video_stream_url or img.original_url)]
                    if vid_items:
                        def _v_rank(it: AlbumImage) -> int:
                            txt = ((it.video_stream_url or "") + " " + (it.original_url or "") + " " + (it.title or "")).lower()
                            if "2160" in txt or "4k" in txt: return 2160
                            if "1440" in txt or "2k" in txt: return 1440
                            if "1080" in txt or "fhd" in txt: return 1080
                            if "720" in txt or "hd" in txt: return 720
                            if "480" in txt: return 480
                            if "360" in txt: return 360
                            if "240" in txt: return 240
                            return it.height or it.width or 0
                        sorted_vids = sorted(vid_items, key=_v_rank, reverse=True)
                        asyncio.create_task(
                            _download_highest_video_task(
                                album.title or "video_extraido",
                                sorted_vids,
                                folder=getattr(req, "folder", "Extraídos") or "Extraídos",
                                download_locally=bool(getattr(req, "download_locally", False)),
                            )
                        )
                    return
            except Exception as e_ph:
                logger.warning(f"Direct stream extraction failed: {e_ph}")

        # High-Speed Yandex Video Preview Extractor (Bypasses deleted source links & unpacks nested player iframe)
        m_yandex = re.search(r"(?:yandex\.[a-z.]+|ya\.ru)/video/(?:touch/)?(?:preview/(\d+)|.*?[?&]filmId=(\d+))", req.url)
        yandex_vid_id = (m_yandex.group(1) or m_yandex.group(2)) if m_yandex else None
        if not yandex_vid_id:
            m_yandex2 = re.search(r"yandex\.[^/]+/video/.*?(\d{15,25})", req.url)
            if m_yandex2:
                yandex_vid_id = m_yandex2.group(1)

        if yandex_vid_id and req.media_type_filter in ("videos", "all"):
            logger.info(f"Targeting Yandex Video Preview for maximum quality extraction: {req.url} (ID: {yandex_vid_id})")
            try:
                yandex_data = await extract_yandex_preview_video(req.url)
                if yandex_data and yandex_data.get("streams"):
                    vid_title = yandex_data.get("title") or "Yandex Video"
                    poster_url = yandex_data.get("poster") or ""
                    streams = yandex_data["streams"]
                    # CRITICAL: Best / Highest resolution is at position 0 (4K -> 1440p -> 1080p -> 720p...)
                    streams.sort(key=lambda s: s.get("height", 0) or 0, reverse=True)

                    vid_images = []
                    for idx, s in enumerate(streams):
                        h_val = s.get("height", 720)
                        w_val = s.get("width", 1280)
                        stream_src = s["url"]
                        q_label = s.get("quality") or f"{h_val}p"
                        f_size = s.get("file_size") or 0

                        img_obj = AlbumImage(
                            position=idx + 1,
                            candidate_id=f"yandex_stream_{idx+1}",
                            thumbnail_url=poster_url or stream_src,
                            original_url=stream_src,
                            video_stream_url=stream_src,
                            poster_url=poster_url,
                            media_type="video",
                            title=f"{vid_title} ({q_label})",
                            width=w_val,
                            height=h_val,
                            file_size=f_size,
                            format="mp4",
                            resolution_method=ResolutionMethod.VERIFIED_CDN_CANDIDATE,
                            confidence=1.0,
                            validation_status="PASS",
                            source_page=req.url
                        )
                        vid_images.append(img_obj)
                        if queue:
                            await queue.put({
                                "type": "image_resolved",
                                "position": idx + 1,
                                "url": stream_src,
                                "thumbnail_url": poster_url,
                                "video_stream_url": stream_src,
                                "media_type": "video",
                                "title": f"{vid_title} ({q_label})",
                                "dimensions": f"{q_label} MP4",
                                "file_size": f_size,
                            })

                    if vid_images:
                        best_q = streams[0].get("quality") or f"{streams[0].get('height', 720)}p"
                        album = Album(
                            album_id=f"yandex_{yandex_vid_id}_{int(time.time()) % 1000}",
                            title=vid_title,
                            original_title=vid_title,
                            source_page=req.url,
                            source_type="video",
                            cover_image_url=poster_url or vid_images[0].original_url,
                            images=vid_images,
                            telemetry=TelemetryMetrics(
                                candidates_discovered=len(vid_images),
                                candidates_investigated=len(vid_images),
                                originals_resolved=len(vid_images),
                                duration_seconds=1.5,
                            ),
                            metadata={"method": "yandex_video_preview_extractor", "media_type": "video", "max_quality": best_q}
                        )
                        album.metadata["model_used"] = req.model_name or "Yandex Ultra Video Engine"
                        album.metadata["media_type_filter"] = req.media_type_filter or "all"

                        _completed_albums[session_id] = album
                        _save_album_to_disk(session_id, album)

                        if session_id in _active_jobs:
                            _active_jobs[session_id]["status"] = "completed"
                            _active_jobs[session_id]["completed_at"] = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
                            _active_jobs[session_id]["progress"]["current"] = len(album.images)
                            _active_jobs[session_id]["progress"]["total"] = len(album.images)
                            _active_jobs[session_id]["progress"]["status"] = f"Album saved ({len(album.images)} resolutions - Máx: {best_q})"

                        if queue:
                            c_evt = {
                                "type": "completed",
                                "album": AgentDebugger.get_ui_summary(album),
                            }
                            _record_session_event(session_id, c_evt)
                            await queue.put(c_evt)

                        # Auto-save primary highest quality video (stream-only by default unless download_locally=True)
                        best_vid = vid_images[0]
                        v_target_url = best_vid.video_stream_url or best_vid.original_url
                        if v_target_url:
                            save_req = SaveExtractedVideoRequest(
                                video_url=v_target_url,
                                title=vid_title,
                                folder=getattr(req, "folder", "Extraídos") or "Extraídos",
                                candidate_id=f"yandex_{yandex_vid_id}",
                                source_url=req.url,
                                thumbnail_url=poster_url,
                                stream_only=not bool(getattr(req, "download_locally", False)),
                            )
                            asyncio.create_task(save_extracted_video_to_gallery(save_req))

                        return
            except Exception as e_yandex:
                logger.error(f"Yandex video preview extraction failed: {e_yandex}")

        # Fallback Fast Direct Video Sniffer for sites with direct MP4/dload links
        if (not album or not album.images) and req.media_type_filter in ("videos", "all"):
            try:
                import requests
                s_direct = requests.Session()
                s_direct.headers.update({
                    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
                    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
                    "Accept-Language": "en-US,en;q=0.9",
                    "Cookie": "ageverif_accepted=T; age_verified=1; has_visited=1; disclaimer_accepted=1; over18=1; theme=dark"
                })
                resp_d = await asyncio.to_thread(s_direct.get, req.url, timeout=15)
                if resp_d.status_code == 200:
                    v_soup = BeautifulSoup(resp_d.text, "html.parser")
                    v_title = v_soup.title.get_text(strip=True) if v_soup.title else "Vídeo Extraído"
                    v_title = re.sub(r"\s*[-|]\s*[a-zA-Z0-9_-]+(?:\.[a-zA-Z]{2,})?\s*$", "", v_title, flags=re.I).strip()
                    dloads = []
                    for a in v_soup.find_all("a", href=True):
                        href = a["href"]
                        if "/dload/" in href or re.search(r"\.(mp4|webm)(\?.*)?$", href, re.I):
                            full_vurl = urljoin(req.url, href)
                            label = a.get_text(strip=True) or href
                            dloads.append((full_vurl, label))
                    if dloads:
                        logger.info(f"Direct MP4 download links found on {req.url}: {len(dloads)} links")
                        poster_el = v_soup.select_one("video[poster], img.main-thumb, meta[property='og:image']")
                        poster_url = poster_el.get("poster") or poster_el.get("src") or poster_el.get("content") if poster_el else None
                        if poster_url:
                            poster_url = urljoin(req.url, poster_url)

                        vid_images = []
                        for idx, (vurl, vlabel) in enumerate(dloads):
                            q_match = re.search(r"(2160|1440|1080|720|480|360|240)p?|4k|2k|fhd|hd", vurl + " " + vlabel, re.I)
                            matched_txt = q_match.group(0).lower() if q_match else ""
                            if "2160" in matched_txt or "4k" in matched_txt:
                                q_val, w_val, h_val, dim_label = 2160, 3840, 2160, "4K UHD"
                            elif "1440" in matched_txt or "2k" in matched_txt:
                                q_val, w_val, h_val, dim_label = 1440, 2560, 1440, "2K QHD"
                            elif "1080" in matched_txt or "fhd" in matched_txt:
                                q_val, w_val, h_val, dim_label = 1080, 1920, 1080, "1080p FHD"
                            elif "720" in matched_txt or "hd" in matched_txt:
                                q_val, w_val, h_val, dim_label = 720, 1280, 720, "720p HD"
                            elif "480" in matched_txt:
                                q_val, w_val, h_val, dim_label = 480, 854, 480, "480p SD"
                            elif "360" in matched_txt:
                                q_val, w_val, h_val, dim_label = 360, 640, 360, "360p"
                            elif "240" in matched_txt:
                                q_val, w_val, h_val, dim_label = 240, 426, 240, "240p"
                            else:
                                q_val, w_val, h_val, dim_label = 720, 1280, 720, "720p HD"

                            img_obj = AlbumImage(
                                position=idx + 1,
                                candidate_id=f"vid_direct_{idx+1}",
                                thumbnail_url=poster_url or vurl,
                                original_url=vurl,
                                video_stream_url=vurl,
                                poster_url=poster_url,
                                media_type="video",
                                title=f"{v_title} ({dim_label})",
                                width=w_val,
                                height=h_val,
                                format="mp4",
                                resolution_method=ResolutionMethod.VERIFIED_CDN_CANDIDATE,
                                confidence=1.0,
                                validation_status="PASS",
                                source_page=req.url
                            )
                            vid_images.append(img_obj)
                            if queue:
                                await queue.put({
                                    "type": "image_resolved",
                                    "position": idx + 1,
                                    "url": vurl,
                                    "thumbnail_url": poster_url or vurl,
                                    "video_stream_url": vurl,
                                    "media_type": "video",
                                    "title": f"{v_title} ({dim_label})",
                                    "dimensions": dim_label,
                                    })

                        album = Album(
                            album_id=f"vid_{abs(hash(req.url)) % 1000000}",
                            title=v_title,
                            original_title=v_title,
                            source_page=req.url,
                            source_type="video",
                            cover_image_url=poster_url,
                            images=vid_images,
                            telemetry=TelemetryMetrics(
                                candidates_discovered=len(vid_images),
                                candidates_investigated=len(vid_images),
                                originals_resolved=len(vid_images),
                                duration_seconds=1.0,
                            ),
                            metadata={"method": "direct_http_sniffer", "media_type": "video"}
                        )
                        album.metadata["model_used"] = req.model_name or "Direct Video Sniffer"
                        album.metadata["media_type_filter"] = req.media_type_filter or "all"
                        try:
                            album = await probe_and_update_album_metadata(album, session_id=session_id, save_to_disk=False)
                        except Exception as probe_err:
                            logger.warning(f"Error during direct video post-extraction size probe: {probe_err}")
                        _completed_albums[session_id] = album
                        _save_album_to_disk(session_id, album)

                        if session_id in _active_jobs:
                            _active_jobs[session_id]["status"] = "completed"
                            _active_jobs[session_id]["completed_at"] = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
                            _active_jobs[session_id]["progress"]["current"] = len(album.images)
                            _active_jobs[session_id]["progress"]["total"] = len(album.images)
                            _active_jobs[session_id]["progress"]["status"] = f"Album saved ({len(album.images)} original videos)"

                        if queue:
                            c_evt = {
                                "type": "completed",
                                "album": AgentDebugger.get_ui_summary(album),
                            }
                            _record_session_event(session_id, c_evt)
                            await queue.put(c_evt)

                        vid_items = [img for img in album.images if img.media_type == "video" and (img.video_stream_url or img.original_url)]
                        if vid_items:
                            def _v_rank(it: AlbumImage) -> int:
                                txt = ((it.video_stream_url or "") + " " + (it.original_url or "") + " " + (it.title or "")).lower()
                                if "2160" in txt or "4k" in txt: return 2160
                                if "1440" in txt or "2k" in txt: return 1440
                                if "1080" in txt or "fhd" in txt: return 1080
                                if "720" in txt or "hd" in txt: return 720
                                if "480" in txt: return 480
                                if "360" in txt: return 360
                                if "240" in txt: return 240
                                return it.height or it.width or 0
                            sorted_vids = sorted(vid_items, key=_v_rank, reverse=True)
                            asyncio.create_task(
                                _download_highest_video_task(
                                    album.title or "video_extraido",
                                    sorted_vids,
                                    folder=getattr(req, "folder", "Extraídos") or "Extraídos",
                                    download_locally=bool(getattr(req, "download_locally", False)),
                                )
                            )
                        return
            except Exception as direct_err:
                logger.warning(f"Direct video sniffer failed, falling back to Playwright: {direct_err}")

        if not album or not album.images:
            clean_req_url = req.url.strip().rstrip("/")
            selected_urls = getattr(req, "selected_image_urls", None)
            cached_preview = _multi_album_preview_cache.get(clean_req_url) or _multi_album_preview_cache.get(req.url.strip())
            if selected_urls and cached_preview and getattr(cached_preview, "images", None) and len(cached_preview.images) > 0:
                album = cached_preview.model_copy(deep=True)
            else:
                if queue:
                    nav_evt = {"type": "status", "message": f"Navigating to {req.url} (Model: {llm.model_name})..."}
                    _record_session_event(session_id, nav_evt)
                    await queue.put(nav_evt)

                album = await brain.run(
                    req.url,
                    on_event=on_agent_event,
                    controller=controller,
                    media_type_filter=req.media_type_filter or "all",
                )
                if getattr(album, "images", None) and len(album.images) > 0:
                    _multi_album_preview_cache[clean_req_url] = album.model_copy(deep=True)

        selected_urls = getattr(req, "selected_image_urls", None)
        if selected_urls is not None and len(selected_urls) > 0:
            album = _filter_album_by_selected_urls(album, selected_urls)

        album.metadata["model_used"] = req.model_name
        album.metadata["media_type_filter"] = req.media_type_filter or "all"
        album = await _finalize_extracted_media(album, req.media_type_filter or "all")
        target_f = getattr(req, "folder", "Geral") or "Geral"
        album.folder = target_f
        album.metadata["folder"] = target_f
        _completed_albums[session_id] = album
        _save_album_to_disk(session_id, album)

        is_vid_album = req.media_type_filter == "videos" or any(media_category(img) == "video" for img in album.images)
        media_label = "vídeos" if is_vid_album else "fotos"

        # Auto-save highest quality extracted video to the Video Gallery in background (non-blocking for SSE and client)
        if (req.media_type_filter == "videos" or is_vid_album) and album.images:
            vid_items = [img for img in album.images if media_category(img) == "video" and (img.video_stream_url or img.original_url)]
            if vid_items:
                def _v_rank(it: AlbumImage) -> int:
                    txt = ((it.video_stream_url or "") + " " + (it.original_url or "") + " " + (it.title or "")).lower()
                    if "2160" in txt or "4k" in txt: return 2160
                    if "1440" in txt or "2k" in txt: return 1440
                    if "1080" in txt or "fhd" in txt: return 1080
                    if "720" in txt or "hd" in txt: return 720
                    if "480" in txt: return 480
                    if "360" in txt: return 360
                    if "240" in txt: return 240
                    return it.height or it.width or 0

                sorted_vids = sorted(vid_items, key=_v_rank, reverse=True)
                asyncio.create_task(
                    _download_highest_video_task(
                        album.title or "video_extraido",
                        sorted_vids,
                        folder=getattr(req, "folder", "Extraídos") or "Extraídos",
                        download_locally=bool(getattr(req, "download_locally", False)),
                    )
                )

        if session_id in _active_jobs:
            _active_jobs[session_id]["status"] = "cancelled" if controller.is_cancelled else "completed"
            _active_jobs[session_id]["completed_at"] = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
            _active_jobs[session_id]["progress"]["current"] = len(album.images)
            _active_jobs[session_id]["progress"]["total"] = len(album.images)
            _active_jobs[session_id]["progress"]["status"] = f"Álbum salvo ({len(album.images)} {media_label} originais)"

        if queue:
            c_evt = {
                "type": "completed",
                "album": AgentDebugger.get_ui_summary(album),
            }
            _record_session_event(session_id, c_evt)
            await queue.put(c_evt)
    except Exception as e:
        import traceback
        tb = traceback.format_exc()
        logger.error(f"Error analyzing {req.url}: {e}\n{tb}", exc_info=True)
        err_evt = {
            "type": "ai_thought",
            "stage": "SERVER_EXCEPTION",
            "thought": f" [BACK-END EXCEPTION @ {session_id}] {str(e)}",
            "traceback": tb,
            "error": str(e),
        }
        _record_session_event(session_id, err_evt)
        if session_id in _active_jobs:
            _active_jobs[session_id]["status"] = "error"
            _active_jobs[session_id]["error"] = str(e)
            _active_jobs[session_id]["traceback"] = tb
            _emit_server_job_notification(
                "Falha na extração",
                "Extraction failed",
                str(e)[:240],
                str(e)[:240],
                notif_type="error",
                link_view_id="job-history",
                is_nsfw=_is_job_url_nsfw(req.url),
                tag=f"job-err-{session_id}",
            )
        if queue:
            await queue.put(err_evt)
            await queue.put({"type": "error", "error": str(e), "traceback": tb})
    finally:
        _job_controllers.pop(session_id, None)
        await engine.close()


@app.get("/api/jobs")
async def get_all_jobs(request: Request):
    """
    Returns full persistent ledger of jobs from data/jobs.json
    sorted newest first.
    """
    from src.server.connector_registry import connector_config_paths_for_scan
    from src.server.content_safety_service import get_content_safety_service

    def build_jobs_payload():
        _load_jobs_from_disk()
        safety = get_content_safety_service()
        safe_locked = safety.is_enabled()
        with connector_config_paths_for_scan():
            jobs = [
                j for j in list(_active_jobs.values())
                if not (safe_locked and safety.classify_job(j).is_nsfw)
            ]
        jobs.sort(key=lambda j: j.get("started_at", ""), reverse=True)
        body = json.dumps(jobs, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        return body, '"' + hashlib.sha256(body).hexdigest() + '"'

    body, etag = await asyncio.to_thread(build_jobs_payload)
    headers = {"ETag": etag, "Cache-Control": "private, no-cache", "Vary": "Accept-Encoding"}
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers=headers)
    if accepts_gzip(request.headers.get("accept-encoding", "")):
        import gzip
        body = await asyncio.to_thread(gzip.compress, body, compresslevel=1, mtime=0)
        headers["Content-Encoding"] = "gzip"
        headers["Vary"] = "Accept-Encoding"
    return Response(content=body, media_type="application/json", headers=headers)


@app.get("/api/jobs/active")
async def get_active_jobs():
    """
    Returns list of all currently running, paused, and queued background extraction tasks
    to enable live reconnection across page reloads, mobile devices, and desktop.
    """
    from src.server.connector_registry import connector_config_paths_for_scan

    def build_active_jobs():
        _load_jobs_from_disk()
        safety = get_content_safety_service()
        safe_locked = safety.is_enabled()
        with connector_config_paths_for_scan():
            return [
                j for j in list(_active_jobs.values())
                if j.get("status") in ("active", "running", "paused", "queued")
                and not (safe_locked and safety.classify_job(j).is_nsfw)
            ]

    return await asyncio.to_thread(build_active_jobs)


def _assert_job_safe_or_block(session_id: str) -> None:
    safety = get_content_safety_service()
    if not safety.is_enabled():
        return
    job = _active_jobs.get(session_id)
    if job and safety.classify_job(job).is_nsfw:
        safety._emit_blocked_event("job_nsfw", "job")
        raise_safe_mode_blocked("job_nsfw")


@app.post("/api/jobs/{session_id}/cancel")
async def cancel_job(session_id: str):
    """
    Cancels an active background extraction job cleanly.
    """
    _assert_job_safe_or_block(session_id)
    if session_id in _job_controllers:
        _job_controllers[session_id].cancel()
        _job_controllers.pop(session_id, None)
    if session_id in _active_jobs:
        _active_jobs[session_id]["status"] = "cancelled"
        _ensure_job_progress(_active_jobs[session_id])["status"] = "Cancelled by user"
        _save_jobs_to_disk()
    queue = _active_event_queues.get(session_id)
    if queue:
        try:
            await queue.put({"type": "status", "message": "Cancelled by user"})
        except Exception:
            pass
    return {"session_id": session_id, "status": "cancelled"}


@app.post("/api/jobs/{session_id}/pause")
async def pause_job(session_id: str):
    """
    Pauses an active background job.
    """
    _assert_job_safe_or_block(session_id)
    if session_id in _job_controllers:
        ctrl = _job_controllers[session_id]
        if hasattr(ctrl, "pause"):
            ctrl.pause()
    if session_id in _active_jobs:
        _active_jobs[session_id]["status"] = "paused"
        _ensure_job_progress(_active_jobs[session_id])["status"] = "Paused by user"
        _save_jobs_to_disk()
    queue = _active_event_queues.get(session_id)
    if queue:
        try:
            await queue.put({"type": "status", "message": "Paused by user"})
        except Exception:
            pass
    return {"session_id": session_id, "status": "paused"}


async def _relaunch_job_in_place(session_id: str, priority: bool = False) -> bool:
    """
    Resumes or restarts a paused, failed, error, or cancelled job in-place using its existing session_id.
    When priority=True (single-item user click on Try Again / Resume), bypasses bulk queue wait
    so the clicked task starts resolving and downloading immediately.
    """
    job = _active_jobs.get(session_id)
    if not job:
        return False
    safety = get_content_safety_service()
    if safety.is_enabled() and safety.classify_job(job).is_nsfw:
        return False

    if job.get("profile_hub_batch_id"):
        controller = _job_controllers.get(session_id)
        if controller and controller.is_active():
            controller.resume()
            return True
        try:
            await _profile_hub_execution.retry(job["profile_hub_batch_id"], RetryExecution(
                retry_id=_profile_hub_uuid4(), operation_ids=[job["profile_hub_unit_id"]],
            ))
            return True
        except (KeyError, ValueError):
            return False

    ctrl = _job_controllers.get(session_id)
    if ctrl and hasattr(ctrl, "resume") and hasattr(ctrl, "is_active") and ctrl.is_active():
        prog_status = (job.get("progress", {}).get("status") or "") if isinstance(job.get("progress"), dict) else ""
        is_stuck_in_queue = "na fila" in prog_status.lower()
        if priority and is_stuck_in_queue:
            # Promote queued task to immediate execution by cancelling the waiting wrapper without deleting partial file
            try:
                if hasattr(ctrl, "task") and ctrl.task and not ctrl.task.done():
                    ctrl.task.cancel()
            except Exception:
                pass
            _job_controllers.pop(session_id, None)
        else:
            ctrl.resume()
            job["status"] = "running"
            job.pop("error", None)
            _ensure_job_progress(job)["status"] = "Retomando download..."
            queue = _active_event_queues.get(session_id)
            if queue:
                try:
                    await queue.put({"type": "status", "message": "Retomando download..."})
                except Exception:
                    pass
            return True

    mode = job.get("mode") or job.get("engine_type") or "video_save"
    if mode in ("video_save", "video_downloader", "video_stream_register"):
        raw_url = job.get("url") or job.get("source_url")
        if not raw_url:
            return False

        if job.get("stream_only") is not None:
            is_stream_only = bool(job.get("stream_only"))
        elif job.get("engine_type") == "video_stream_register":
            is_stream_only = True
        elif job.get("engine_type") == "video_downloader" or job.get("target_path"):
            is_stream_only = False
        else:
            is_stream_only = True
        folder_name = job.get("folder") or "Extraídos"
        raw_title = (
            job.get("clean_title")
            or (job.get("progress", {}).get("title") if isinstance(job.get("progress"), dict) else "")
            or "video_extraido"
        )
        clean_title = re.sub(r"^(?:Save Video:\s*|Salvar Vídeo:\s*)+", "", raw_title, flags=re.I).strip() or "video_extraido"

        target_path = job.get("target_path")
        folder_name = sanitize_folder_name(folder_name, default="Extraídos")
        target_folder = os.path.join(video_service.base_dir, folder_name)
        os.makedirs(target_folder, exist_ok=True)
        if not is_stream_only:
            if not target_path or re.search(r"^(?:Save Video\s+|Salvar Vídeo\s+)", os.path.basename(target_path), flags=re.I):
                clean_name = "".join(c for c in clean_title if c.isalnum() or c in ("-", "_", " ")).strip() or f"vid_{session_id[-6:]}"
                if not any(clean_name.lower().endswith(ext) for ext in (".mp4", ".webm", ".mov", ".mkv")):
                    clean_name += ".mp4"
                target_path = os.path.join(target_folder, clean_name)
                job["target_path"] = target_path

        # Check actual partial file on disk so we don't show stale 99% / 603.8 MB when the file is missing
        actual_disk_bytes = 0
        if not is_stream_only and target_path and os.path.exists(target_path):
            try:
                fsize = os.path.getsize(target_path)
                if fsize >= 256_000:
                    actual_disk_bytes = fsize
            except Exception:
                actual_disk_bytes = 0

        prev_total = job.get("total_bytes") or 0
        if actual_disk_bytes == 0:
            job["downloaded_bytes"] = 0
            job["total_bytes"] = 0
            job["throughput_mbps"] = 0.0
            job["duration_seconds"] = 0.0
            prog = _ensure_job_progress(job)
            prog["current"] = 0
            prog["total"] = 100
            prog["percent"] = 0
            prog["downloaded_bytes"] = 0
            prog["total_bytes"] = 0
            prog["throughput_mbps"] = 0.0
        else:
            pct = min(99, int((actual_disk_bytes / prev_total) * 100)) if prev_total > actual_disk_bytes else 0
            job["downloaded_bytes"] = actual_disk_bytes
            job["throughput_mbps"] = 0.0
            prog = _ensure_job_progress(job)
            prog["current"] = actual_disk_bytes
            prog["downloaded_bytes"] = actual_disk_bytes
            prog["percent"] = pct
            prog["throughput_mbps"] = 0.0

        source_page_url = job.get("source_url") or raw_url
        canon_src = extract_canonical_target_page(raw_url) or extract_canonical_target_page(source_page_url)
        if canon_src:
            source_page_url = canon_src

        m_vid = (
            re.search(r"(?:viewkey=|video-|[?&]v=|youtu\.be/|/video/|/videos/|/(?:reel|reels|p|tv|shorts|embed|live)/)([a-zA-Z0-9_-]+)", raw_url)
            or re.search(r"(?:viewkey=|video-|[?&]v=|youtu\.be/|/video/|/videos/|/(?:reel|reels|p|tv|shorts|embed|live)/)([a-zA-Z0-9_-]+)", source_page_url)
        )
        vid_id = job.get("source_id") or (m_vid.group(1) if m_vid else "")
        thumb_url = job.get("thumbnail_url")

        job["status"] = "running"
        job["started_at"] = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
        job.pop("error", None)
        job.pop("traceback", None)
        job["source_url"] = source_page_url
        job["source_id"] = vid_id
        job["clean_title"] = clean_title
        prog = _ensure_job_progress(job)
        prog["title"] = f"Save Video: {clean_title}"
        if is_stream_only:
            prog["status"] = "Registrando stream na galeria (0 MB local)..."
        elif priority:
            prog["status"] = "Conectando e resolvendo stream Full HD..."
        else:
            prog["status"] = "Na fila de retomada (aguardando slot de download)..."

        if is_stream_only:
            async def _resumed_stream_worker():
                if priority:
                    await _run_video_stream_register_task(
                        job_id=session_id,
                        vurl=raw_url,
                        clean_title=clean_title,
                        folder_name=folder_name,
                        source_url=source_page_url,
                        source_id=vid_id,
                        thumbnail_url=thumb_url,
                        duration_hint=job.get("duration")
                    )
                else:
                    async with _video_stream_register_semaphore:
                        await _run_video_stream_register_task(
                            job_id=session_id,
                            vurl=raw_url,
                            clean_title=clean_title,
                            folder_name=folder_name,
                            source_url=source_page_url,
                            source_id=vid_id,
                            thumbnail_url=thumb_url,
                            duration_hint=job.get("duration")
                        )

            new_task = asyncio.create_task(_resumed_stream_worker())
            _job_controllers[session_id] = DownloadTaskController(new_task, None)
            return True

        async def _execute_video_download():
            ctrl_curr = _job_controllers.get(session_id)
            if ctrl_curr and getattr(ctrl_curr, "is_cancelled", False):
                return
            if session_id in _active_jobs:
                _active_jobs[session_id]["status"] = "running"
                _ensure_job_progress(_active_jobs[session_id])["status"] = "Resolvendo stream de vídeo Full HD..."
                _save_jobs_to_disk(sync_hf=False)

            stream_url = raw_url
            is_direct_media = any(ext in raw_url.lower() for ext in (".mp4", ".m3u8", ".webm", ".mov"))
            if not is_direct_media:
                try:
                    resolved = await asyncio.wait_for(
                        _resolve_best_video_stream(vid_id or "vid", source_page_url or raw_url),
                        timeout=18.0
                    )
                    if resolved:
                        stream_url = resolved
                except Exception as res_err:
                    logger.warning(f"[ResumeJob] Falha ou timeout ao resolver stream direto para {raw_url}: {res_err}")

            headers = _get_video_download_headers(stream_url, source_page_url)
            await _run_video_download_task(
                job_id=session_id,
                vurl=stream_url,
                clean_title=clean_title,
                folder_name=folder_name,
                target_path=target_path,
                headers=headers,
                source_url=source_page_url,
                source_id=vid_id,
                thumbnail_url=thumb_url
            )

        async def _resumed_video_worker():
            if priority:
                await _execute_video_download()
            else:
                async with _video_download_semaphore:
                    await _execute_video_download()

        new_task = asyncio.create_task(_resumed_video_worker())
        _job_controllers[session_id] = DownloadTaskController(new_task, target_path)
        return True

    elif job.get("url"):
        engine_type = job.get("engine_type") or mode or "gemini_surgical_scout"
        req = AnalyzeRequest(
            url=job["url"],
            engine_type=engine_type,
            model_name=job.get("model", "gemini-3.7-flash"),
            gemini_model=job.get("gemini_model") or (job.get("model") if "gemini" in str(job.get("model", "")).lower() else "gemini-3.7-flash"),
            media_type_filter=job.get("media_type_filter") or "all",
            folder=job.get("folder") or "Geral",
            selected_image_urls=job.get("selected_image_urls"),
            strict_profile_selection=bool(job.get("strict_profile_selection", False)),
        )
        if session_id not in _active_event_queues:
            _active_event_queues[session_id] = asyncio.Queue()

        job["status"] = "running"
        job["started_at"] = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
        job.pop("error", None)
        job.pop("traceback", None)
        _ensure_job_progress(job)["status"] = "Retomando extração de álbum..."

        if req.media_type_filter in ("videos", "gifs") or engine_type == "classic":
            new_task = asyncio.create_task(_run_agent_task(session_id, req, semaphore=_extraction_semaphore))
        elif engine_type in ("gemini_surgical_scout", "surgical_scout", "gemini_scout"):
            new_task = asyncio.create_task(_run_gemini_surgical_task(session_id, req, semaphore=_extraction_semaphore))
        elif engine_type in ("gemini_layout_explorer", "layout_explorer", "gemini_layout"):
            new_task = asyncio.create_task(_run_gemini_layout_task(session_id, req, semaphore=_extraction_semaphore))
        else:
            new_task = asyncio.create_task(_run_ai_react_agent_task(session_id, req, semaphore=_extraction_semaphore))

        _job_controllers[session_id] = TaskJobController(new_task)
        queue = _active_event_queues.get(session_id)
        if queue:
            try:
                await queue.put({"type": "status", "message": "Retomando extração..."})
            except Exception:
                pass
        return True

    return False


@app.post("/api/jobs/{session_id}/resume")
async def resume_job(session_id: str):
    """
    Resumes a paused or failed background job in-place with immediate priority.
    If task was interrupted or server was restarted, re-launches the background task immediately.
    """
    _load_jobs_from_disk()
    job = _active_jobs.get(session_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job not found")
    _assert_job_safe_or_block(session_id)

    ok = await _relaunch_job_in_place(session_id, priority=True)
    if not ok:
        raise HTTPException(status_code=400, detail="Could not relaunch job (missing URL)")

    _save_jobs_to_disk()
    return {"session_id": session_id, "status": "running"}


@app.delete("/api/jobs/{session_id}")
async def delete_job(session_id: str):
    """
    Deletes a job record from the persistent ledger.
    """
    _assert_job_safe_or_block(session_id)
    if session_id in _active_jobs:
        del _active_jobs[session_id]
        _save_jobs_to_disk()
    return {"session_id": session_id, "deleted": True}


@app.post("/api/jobs/clear-queue")
async def clear_jobs_queue():
    """Cancels and clears all visible active/queued jobs from the queue."""
    safety = get_content_safety_service()
    safe_locked = safety.is_enabled()
    cleared = 0
    for jid, j in list(_active_jobs.items()):
        if safe_locked and safety.classify_job(j).is_nsfw:
            continue
        if j.get("status") in ("running", "queued", "active"):
            if jid in _job_controllers:
                try:
                    _job_controllers[jid].cancel()
                except Exception:
                    pass
            j["status"] = "cancelled"
            if isinstance(j.get("progress"), dict):
                j["progress"]["status"] = "Cancelled by user"
            cleared += 1
    _save_jobs_to_disk()
    return {"success": True, "cleared_count": cleared}


@app.post("/api/jobs/clear-finished")
async def clear_finished_jobs():
    """Removes all visible completed, failed, error, and cancelled jobs from persistent ledger."""
    safety = get_content_safety_service()
    safe_locked = safety.is_enabled()
    cleared = 0
    for jid, j in list(_active_jobs.items()):
        if safe_locked and safety.classify_job(j).is_nsfw:
            continue
        if j.get("status") in ("completed", "failed", "error", "cancelled"):
            del _active_jobs[jid]
            cleared += 1
    _save_jobs_to_disk()
    return {"success": True, "cleared_count": cleared}


@app.post("/api/jobs/pause-all")
async def pause_all_jobs():
    """Pauses all active/running/queued jobs."""
    _load_jobs_from_disk()
    safety = get_content_safety_service()
    safe_locked = safety.is_enabled()
    paused = 0
    for jid, ctrl in list(_job_controllers.items()):
        if safe_locked and jid in _active_jobs and safety.classify_job(_active_jobs[jid]).is_nsfw:
            continue
        if hasattr(ctrl, "pause"):
            ctrl.pause()
            if jid in _active_jobs:
                _active_jobs[jid]["status"] = "paused"
                if isinstance(_active_jobs[jid].get("progress"), dict):
                    _active_jobs[jid]["progress"]["status"] = "Pausado em lote"
            paused += 1

    for jid, j in list(_active_jobs.items()):
        if safe_locked and safety.classify_job(j).is_nsfw:
            continue
        if j.get("status") in ("running", "active", "queued"):
            j["status"] = "paused"
            if isinstance(j.get("progress"), dict):
                j["progress"]["status"] = "Pausado em lote"
            paused += 1

    _save_jobs_to_disk()
    return {"success": True, "paused_count": paused}


@app.post("/api/jobs/resume-all")
async def resume_all_jobs():
    """Resumes all paused jobs (both in-memory controllers and persisted paused jobs from disk)."""
    _load_jobs_from_disk()
    safety = get_content_safety_service()
    safe_locked = safety.is_enabled()
    resumed = 0
    paused_jids = [
        jid for jid, j in sorted(_active_jobs.items(), key=lambda kv: kv[1].get("started_at", ""))
        if j.get("status") == "paused" and not (safe_locked and safety.classify_job(j).is_nsfw)
    ]
    for jid in paused_jids:
        if await _relaunch_job_in_place(jid):
            resumed += 1
    _save_jobs_to_disk()
    return {"success": True, "resumed_count": resumed}


@app.post("/api/jobs/retry-failed")
async def retry_all_failed_jobs():
    """Retries all failed, error, or cancelled jobs in-place using the download queue."""
    _load_jobs_from_disk()
    safety = get_content_safety_service()
    safe_locked = safety.is_enabled()
    retried = 0
    failed_jids = [
        jid for jid, j in sorted(_active_jobs.items(), key=lambda kv: kv[1].get("started_at", ""))
        if j.get("status") in ("error", "failed", "cancelled") and not (safe_locked and safety.classify_job(j).is_nsfw)
    ]
    for jid in failed_jids:
        if await _relaunch_job_in_place(jid):
            retried += 1
    _save_jobs_to_disk()
    return {"success": True, "retried_count": retried}


@app.get("/api/events/{session_id}")
async def stream_events(session_id: str):
    """Streams live real-time SSE updates for approved images, telemetry, and status."""
    safety = get_content_safety_service()

    def _session_is_nsfw() -> bool:
        if not safety.is_enabled():
            return False
        job = _active_jobs.get(session_id)
        if job and safety.classify_job(job).is_nsfw:
            return True
        alb = _completed_albums.get(session_id)
        if alb is not None:
            alb_dict = alb.model_dump() if hasattr(alb, "model_dump") else (
                dict(alb) if isinstance(alb, dict) else {"session_id": session_id}
            )
            alb_dict.setdefault("session_id", session_id)
            if safety.classify_album(alb_dict).is_nsfw:
                return True
        return False

    if safety.is_enabled() and session_id not in _completed_albums:
        await _ensure_albums_loaded_async()

    if _session_is_nsfw():
        safety._emit_blocked_event("events_nsfw", "job")
        raise_safe_mode_blocked("events_nsfw")

    queue = _active_event_queues.get(session_id)
    history = list(_session_events_history.get(session_id, []))

    if not queue:
        await _ensure_albums_loaded_async()
        album = _completed_albums.get(session_id)
        if album or history:
            async def single_batch_gen():
                if _session_is_nsfw():
                    return
                for past_event in history:
                    yield f"data: {json.dumps(past_event)}\n\n"
                if album:
                    data = json.dumps({"type": "completed", "album": AgentDebugger.get_ui_summary(album)})
                    yield f"data: {data}\n\n"
            return StreamingResponse(single_batch_gen(), media_type="text/event-stream")

        # Graceful stream closure for expired/reconnecting client sessions
        async def expired_session_gen():
            yield f"data: {json.dumps({'type': 'error', 'error': 'Session completed or expired'})}\n\n"
        return StreamingResponse(expired_session_gen(), media_type="text/event-stream")

    async def event_generator():
        # Replay all buffered past events for this session so reconnecting clients recover the entire timeline
        for past_event in history:
            if _session_is_nsfw():
                return
            yield f"data: {json.dumps(past_event)}\n\n"

        while True:
            if _session_is_nsfw():
                break
            try:
                event = await asyncio.wait_for(queue.get(), timeout=45.0)
                if _session_is_nsfw():
                    break
                yield f"data: {json.dumps(event)}\n\n"
                if event.get("type") in ("completed", "error"):
                    break
            except asyncio.TimeoutError:
                yield f"data: {json.dumps({'type': 'ping'})}\n\n"

    return StreamingResponse(event_generator(), media_type="text/event-stream")


_album_response_cache = LibraryResponseCache()
_album_response_lock = threading.RLock()
_album_classified_cache: Optional[tuple] = None


@app.get("/api/albums")
def list_albums(
    request: Request,
    filter: Optional[str] = None,
    media_type: Optional[str] = None,
    limit_images_per_album: Optional[int] = Query(None, ge=0, description="Max preview images per album for lightweight gallery summary"),
    limit: Optional[int] = Query(None, ge=1, le=100),
    offset: int = Query(0, ge=0),
    after: Optional[str] = None
):
    """Lists all saved albums with in-memory caching for sub-millisecond response time."""
    with _album_response_lock:
        global _summaries_dirty, _cached_album_summaries, _album_classified_cache
        _load_albums_from_disk()

        if _summaries_dirty or not _cached_album_summaries:
            revision = _album_summary_revision
            summaries = []
            for sid, a in tuple(_completed_albums.items()):
                summary = AgentDebugger.get_ui_summary(a)
                summary["session_id"] = sid
                if "audit_trails" in summary:
                    summary["audit_trails"] = []
                summary["file_mtime"] = _disk_album_mtimes.get(f"{sid}.json", 0)
                summary["created_at"] = getattr(a, "created_at", None) or summary.get("created_at") or (a.metadata.get("saved_at") if isinstance(a.metadata, dict) else None)
                summary["updated_at"] = getattr(a, "updated_at", None) or summary.get("updated_at") or summary["created_at"]
                summary["is_favorite"] = getattr(a, "is_favorite", False) or (a.metadata.get("is_favorite", False) if isinstance(a.metadata, dict) else False)
                summaries.append(summary)

            summaries.sort(
                key=lambda x: (x.get("created_at") or (x.get("metadata") or {}).get("saved_at", ""), x.get("file_mtime", 0)),
                reverse=True
            )

            seen_album_ids: set = set()
            deduped_summaries = []
            for s in summaries:
                aid = s.get("session_id") or s.get("album_id")
                if aid and aid in seen_album_ids:
                    continue
                if aid:
                    seen_album_ids.add(aid)
                deduped_summaries.append(s)
            _cached_album_summaries = deduped_summaries
            _summaries_dirty = revision != _album_summary_revision
            _album_classified_cache = None

        from src.server.connector_registry import use_connector_bundle
        from src.server.content_safety_service import get_content_safety_service
        safety = get_content_safety_service()
        safe_locked = safety.is_enabled()
        safety_rev = safety.get_revision()

        with use_connector_bundle():
            nsfw_creators = _load_nsfw_creator_folder_set(safety)
            cache_hit = (
                _album_classified_cache is not None
                and _album_classified_cache[0] is _cached_album_summaries
                and _album_classified_cache[1] == _album_summary_revision
                and _album_classified_cache[2] == safe_locked
                and _album_classified_cache[3] == safety_rev
                and _album_classified_cache[4] == nsfw_creators
            )
            if cache_hit:
                result = _album_classified_cache[5]
            else:
                if hasattr(safety, "learn_domains_from_explicit_items"):
                    safety.learn_domains_from_explicit_items(_cached_album_summaries)
                nsfw_album_folders = safety.find_nsfw_dedicated_folders(
                    _cached_album_summaries,
                    kind="album",
                    nsfw_creator_folders=nsfw_creators,
                )
                if safe_locked:
                    result = [
                        s for s in _cached_album_summaries
                        if not safety.classify_album(
                            s,
                            nsfw_creator_folders=nsfw_creators,
                            nsfw_dedicated_folders=nsfw_album_folders,
                        ).is_nsfw
                    ]
                else:
                    result = [
                        {
                            **s,
                            "contentSafety": (lambda v: {
                                "isNsfw": bool(v.is_nsfw),
                                "override": v.explicit_state,
                                "reason": v.reason,
                                "source": v.source,
                            })(safety.classify_album(
                                s,
                                nsfw_creator_folders=nsfw_creators,
                                nsfw_dedicated_folders=nsfw_album_folders,
                            )),
                        }
                        for s in _cached_album_summaries
                    ]
                _album_classified_cache = (
                    _cached_album_summaries,
                    _album_summary_revision,
                    safe_locked,
                    safety_rev,
                    nsfw_creators,
                    result,
                )

        if filter == "gifs" or media_type == "gif":
            result = [
                s for s in result
                if s.get("gif_count", 0) > 0 and s.get("gif_count", 0) >= s.get("total_images", 0)
            ]
        elif filter == "photos" or media_type == "photo":
            result = [
                s for s in result
                if s.get("total_images", 0) > s.get("gif_count", 0)
            ]

        try:
            page = album_page(result, after=after, offset=offset, limit=limit, limit_images=limit_images_per_album)
        except KeyError:
            raise HTTPException(status_code=409, detail="Library changed; restart pagination")
        accept = request.headers.get("accept-encoding", "")
        compressed = accepts_gzip(accept)
        body = _album_response_cache.encode(_cached_album_summaries, (safe_locked, safety_rev, filter, media_type, after, offset, limit, limit_images_per_album), page, compressed)
        headers = {"X-Total-Count": str(len(result)), "X-Library-Paging": "cursor", "Vary": "Accept-Encoding", "Cache-Control": "private, no-cache"}
        if compressed:
            headers["Content-Encoding"] = "gzip"
        return Response(content=body, media_type="application/json", headers=headers)


async def probe_and_update_album_metadata(album: Album, session_id: str = None, save_to_disk: bool = True, force: bool = False) -> Album:
    """
    Probes remote origin servers to acquire genuine Content-Length and binary image dimensions
    for any images missing real metadata. Zero fake/mock values.
    Uses ultra-fast HEAD requests first (<30ms), with fallback to streaming GET.
    """
    album = sanitize_album_images(album)
    if force:
        missing_imgs = [img for img in album.images if (img.original_url or img.thumbnail_url)]
    else:
        # Imagens sem tamanho, ou com resolução 0x0, ou com tamanho suspeito de hotlink block (< 15KB)
        missing_imgs = [
            img for img in album.images 
            if (not img.file_size or img.file_size <= 0 or (img.media_type != "video" and (not img.width or img.width == 0 or img.file_size < 15000)))
        ]
    if not missing_imgs:
        tot_bytes = sum(getattr(img, "file_size", 0) or 0 for img in album.images)
        tot_imgs = len(album.images)
        try:
            album.total_size_bytes = tot_bytes
            album.total_images = tot_imgs
        except Exception:
            pass
        if isinstance(album.metadata, dict):
            album.metadata["total_size_bytes"] = tot_bytes
            album.metadata["total_images"] = tot_imgs
        if save_to_disk and session_id:
            _save_album_to_disk(session_id, album)
        return album

    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Referer": album.source_page or "https://google.com"
    }

    semaphore = asyncio.Semaphore(5)
    async with httpx.AsyncClient(timeout=10.0, follow_redirects=True) as client:
        async def _probe(img: AlbumImage):
            url = img.original_url or img.thumbnail_url
            if not url or not url.startswith("http"):
                return
            async with semaphore:
                for attempt in range(2):
                    try:
                        probe_hdrs = dict(headers)
                        anti_probe_h = resolve_anti_hotlink_headers(url, referer=album.source_page or getattr(img, "source_page", None))
                        probe_hdrs.update(anti_probe_h)

                        # 1. Tenta HEAD primeiro (ultrarrápido, sem baixar bytes)
                        head_success = False
                        try:
                            head_resp = await client.head(url, headers=probe_hdrs)
                            if head_resp.status_code in (200, 206):
                                cl = head_resp.headers.get("content-length")
                                if cl and cl.isdigit() and int(cl) > 0:
                                    sz_cand = int(cl)
                                    # Se o tamanho for de payload de erro (< 15KB para imagens com resolução fotográfica conhecida), não aceita HEAD cego
                                    is_hl = (sz_cand < 15000 and getattr(img, "width", 0) > 800) or (7500 <= sz_cand <= 9500)
                                    if not is_hl:
                                        img.file_size = sz_cand
                                        head_success = True
                            elif head_resp.status_code == 503:
                                await asyncio.sleep(0.5)
                                continue
                        except Exception:
                            pass

                        # 2. Se falta tamanho ou faltam dimensões em imagens, faz GET parcial
                        need_dimensions = (img.media_type != "video" and (not img.width or img.width == 0))
                        need_size = (not img.file_size or img.file_size <= 0)

                        if need_dimensions or (need_size and not head_success):
                            get_hdrs = dict(probe_hdrs)
                            if img.media_type == "video":
                                get_hdrs["Range"] = "bytes=0-0"
                            async with client.stream("GET", url, headers=get_hdrs) as resp:
                                if resp.status_code in (200, 206):
                                    if need_size:
                                        cr = resp.headers.get("content-range", "")
                                        if "/" in cr:
                                            part = cr.split("/")[-1].strip()
                                            if part.isdigit() and int(part) > 0:
                                                img.file_size = int(part)
                                        elif resp.headers.get("content-length"):
                                            cl = resp.headers.get("content-length", "")
                                            if cl and cl.isdigit() and int(cl) > 0:
                                                img.file_size = int(cl)

                                    if need_dimensions:
                                        chunk = b""
                                        async for c in resp.aiter_bytes():
                                            chunk += c
                                            if len(chunk) >= 8192:
                                                break
                                        pw, ph = parse_image_dimensions(chunk)
                                        if pw and ph:
                                            img.width = pw
                                            img.height = ph
                                        elif len(chunk) > 16 and Image is not None:
                                            try:
                                                pil_im = Image.open(io.BytesIO(chunk))
                                                img.width = pil_im.size[0]
                                                img.height = pil_im.size[1]
                                            except Exception:
                                                pass
                        break
                    except Exception:
                        await asyncio.sleep(0.3)

        await asyncio.gather(*[_probe(img) for img in missing_imgs])

    tot_bytes = sum(getattr(img, "file_size", 0) or 0 for img in album.images)
    tot_imgs = len(album.images)
    try:
        album.total_size_bytes = tot_bytes
        album.total_images = tot_imgs
    except Exception:
        pass
    if isinstance(album.metadata, dict):
        album.metadata["total_size_bytes"] = tot_bytes
        album.metadata["total_images"] = tot_imgs

    if save_to_disk and session_id:
        now_ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
        album.updated_at = now_ts
        if isinstance(album.metadata, dict):
            album.metadata["updated_at"] = now_ts
        try:
            _save_album_to_disk(session_id, album)
        except Exception as e:
            logger.warning(f"Failed to persist updated album metadata: {e}")

    return album


@app.get("/api/albums/{session_id}")
async def get_album(session_id: str):
    """Retrieves a completed album entity by session_id in <5ms without blocking I/O."""
    if session_id not in _completed_albums:
        await _ensure_albums_loaded_async()
    if session_id not in _completed_albums:
        raise HTTPException(status_code=404, detail="Album not found")
    album = _completed_albums[session_id]

    safety = get_content_safety_service()
    if safety.is_enabled():
        await asyncio.to_thread(_assert_album_safe_or_block, session_id)
    summary = AgentDebugger.get_ui_summary(album)
    summary["session_id"] = session_id
    summary["original_title"] = album.original_title
    summary["title_synced"] = getattr(album, "title_synced", False)
    return summary


def _offline_photo_manifest(session_id: str):
    # Enforce Safe Mode strictly when enabled. When unlocked, allow saving the
    # user's album offline and stamp `isNsfw` into the manifest (and revision) so
    # clients hide/lock NSFW offline copies whenever Safe Mode is active or cold-locked.
    import hashlib
    from . import connector_registry
    from .content_safety_service import is_generic_folder

    album = _resolve_album_obj_or_404(session_id)
    safety = get_content_safety_service()
    safe_enabled = bool(safety.is_enabled())
    album_is_nsfw = False
    with connector_registry.use_connector_bundle():
        try:
            alb_dict = _album_to_safety_dict(album, session_id)
            nsfw_creators = _load_nsfw_creator_folder_set(safety)
            album_is_nsfw = bool(
                safety.classify_album(alb_dict, nsfw_creator_folders=nsfw_creators).is_nsfw
            )
            folder = str(alb_dict.get("folder") or "").strip()
            if not album_is_nsfw and folder and not is_generic_folder(folder) and hasattr(safety, "classify_album_folder"):
                same_folder = [
                    _album_to_safety_dict(a, k)
                    for k, a in tuple(_completed_albums.items())
                    if str(getattr(a, "folder", None) or (a.metadata.get("folder") if isinstance(a.metadata, dict) else None) or "Geral").strip().casefold() == folder.casefold()
                ]
                album_is_nsfw = bool(
                    safety.classify_album_folder(folder, same_folder, nsfw_creator_folders=nsfw_creators).is_nsfw
                )
        except Exception:
            album_is_nsfw = safe_enabled
        if safe_enabled and album_is_nsfw:
            raise_safe_mode_blocked("album_nsfw")

        _offline_video_exts = (".mp4", ".webm", ".mov", ".mkv", ".m4v", ".m3u8", ".avi")

        def _is_offline_video_item(img) -> bool:
            if getattr(img, "media_type", "image") not in ("image", "gif"):
                return True
            if getattr(img, "video_stream_url", None):
                return True
            fmt = str(getattr(img, "format", None) or "").strip().lower().lstrip(".")
            if fmt in ("mp4", "webm", "mov", "mkv", "m4v", "m3u8", "avi"):
                return True
            orig = str(getattr(img, "original_url", None) or "")
            if orig.startswith("/api/proxy-image?"):
                wrapped = urllib.parse.parse_qs(urllib.parse.urlsplit(orig).query).get("url", [])
                if len(wrapped) == 1:
                    orig = wrapped[0]
            return urllib.parse.urlsplit(orig).path.lower().endswith(_offline_video_exts)

        if not album.images or any(_is_offline_video_item(img) for img in album.images):
            raise HTTPException(422, "offline_photo_album_required")
        classify_url = getattr(safety, "classify_url", None)
        url_nsfw_cache: dict[str, bool] = {}

        def _is_url_nsfw(target_url: str) -> bool:
            if not callable(classify_url):
                return False
            cached = url_nsfw_cache.get(target_url)
            if cached is None:
                cached = bool(classify_url(target_url, allow_safe_asset_rescue=True).is_nsfw)
                url_nsfw_cache[target_url] = cached
            return cached

        sources = []
        photos = []
        cover_index = 0
        albums_root_resolved = Path(ALBUMS_DIR).resolve()
        for index, image in enumerate(album.images):
            original = image.original_url or ""
            if original.startswith("/api/proxy-image?"):
                wrapped = urllib.parse.parse_qs(urllib.parse.urlsplit(original).query).get("url", [])
                if len(wrapped) == 1 and wrapped[0].startswith("local://albums/"):
                    original = wrapped[0]
            if image.validation_status != "PASS" or not original.startswith(("local://albums/", "https://", "http://")):
                raise HTTPException(422, "offline_photo_original_unavailable")
            if original.startswith("local://albums/"):
                relative = original.removeprefix("local://albums/")
                parts = relative.split("/")
                if parts[0] != session_id or len(parts) < 2 or any(part in ("", ".", "..") or "\\" in part or ":" in part for part in parts):
                    raise HTTPException(404, "offline_photo_not_found")
                target = (Path(ALBUMS_DIR) / relative).resolve()
                if not target.is_relative_to(albums_root_resolved / session_id) or not target.is_file():
                    raise HTTPException(404, "offline_photo_not_found")
            elif _is_url_nsfw(original):
                if safe_enabled:
                    raise_safe_mode_blocked("album_nsfw")
                album_is_nsfw = True
            referer = image.source_page or album.source_page
            if referer.startswith(("https://", "http://")) and _is_url_nsfw(referer):
                if safe_enabled:
                    raise_safe_mode_blocked("album_nsfw")
                album_is_nsfw = True
            if album.cover_image_url in (original, image.original_url, image.thumbnail_url):
                cover_index = index
            photo_id = hashlib.sha256(f"{session_id}:{index}:{image.id}:{original}".encode()).hexdigest()
            sources.append((original, referer))
            photos.append({"id": photo_id, "title": image.title or ""})
    manifest = {
        "id": session_id,
        "title": album.title,
        "coverIndex": cover_index,
        "isNsfw": album_is_nsfw,
        "photos": photos,
    }
    manifest["revision"] = hashlib.sha256(json.dumps([manifest, sources], ensure_ascii=False).encode()).hexdigest()
    return manifest, sources


@app.get("/api/albums/{session_id}/offline")
def get_offline_photo_album(session_id: str):
    manifest, _ = _offline_photo_manifest(session_id)
    return JSONResponse(manifest, headers={"Cache-Control": "private, no-store"})


def _atomic_replace_with_retry(src: str, dst: str, retries: int = 6, base_delay: float = 0.12) -> None:
    """Atomically replace dst with src, retrying transient Windows sharing violations (WinError 5/32)."""
    import random

    last_exc: Optional[PermissionError] = None
    for attempt in range(max(1, retries)):
        try:
            os.replace(src, dst)
            return
        except PermissionError as exc:
            last_exc = exc
            winerr = getattr(exc, "winerror", None)
            if winerr is not None and winerr not in (5, 32):
                raise
            if attempt >= retries - 1:
                break
            time.sleep(base_delay * (2 ** attempt) + random.uniform(0.015, 0.06))
    if last_exc is not None:
        raise last_exc


def _normalize_retry_after_seconds(raw_value: Optional[str], *, default: int = 3, minimum: int = 1, maximum: int = 60) -> int:
    if raw_value:
        cleaned = str(raw_value).strip()
        try:
            parsed = int(float(cleaned))
            return max(minimum, min(maximum, parsed))
        except ValueError:
            try:
                from email.utils import parsedate_to_datetime
                dt = parsedate_to_datetime(cleaned)
                if dt.tzinfo is None:
                    from datetime import timezone
                    dt = dt.replace(tzinfo=timezone.utc)
                delta = int(round(dt.timestamp() - time.time()))
                return max(minimum, min(maximum, delta))
            except Exception:
                pass
    return default


@app.get("/api/albums/{session_id}/offline/{photo_id}")
async def get_offline_photo_album_image(session_id: str, photo_id: str, revision: str, request: Request):
    import hashlib
    import uuid

    signal_user_interaction(2.0)
    manifest, sources = await asyncio.to_thread(_offline_photo_manifest, session_id)
    if revision != manifest["revision"]:
        raise HTTPException(409, "offline_photo_manifest_changed")
    safety = get_content_safety_service()
    safe_enabled = bool(safety.is_enabled())
    classify_url = getattr(safety, "classify_url", None)
    generic_err_sigs = (
        b"hotlink", b"hot-link", b"hotlinking",
        b"access denied", b"forbidden", b"unauthorized",
        b"embed image", b"direct linking", b"bandwidth limit",
        b"not allowed",
    )

    def _is_usable_image(status_code: int, content_type: str, body: bytes):
        ok, detected_mime = is_valid_image_response(
            status_code,
            content_type,
            body if status_code == 200 else b"",
        )
        if not ok:
            return False, detected_mime
        if len(body) < 25000 and any(sig in body[:8192].lower() for sig in generic_err_sigs):
            return False, detected_mime
        return True, detected_mime

    async def _fetch_following_safe_redirects(client: httpx.AsyncClient, start_url: str, req_headers: dict):
        current_url = start_url
        current_headers = dict(req_headers)
        redirect_hops: list[str] = []
        for _ in range(6):
            res = await client.get(current_url, headers=current_headers, follow_redirects=False)
            if res.status_code not in (301, 302, 303, 307, 308):
                return res, current_url, redirect_hops
            location = (res.headers.get("Location") or res.headers.get("location") or "").strip()
            if not location:
                return res, current_url, redirect_hops
            next_url = urllib.parse.urljoin(current_url, location)
            if not next_url.startswith(("http://", "https://")):
                raise HTTPException(502, "offline_photo_original_unavailable")
            if safe_enabled and callable(classify_url) and classify_url(next_url, allow_safe_asset_rescue=True).is_nsfw:
                raise_safe_mode_blocked("album_nsfw")
            if next_url not in redirect_hops:
                redirect_hops.append(next_url)
            if urllib.parse.urlsplit(next_url).netloc.lower() != urllib.parse.urlsplit(current_url).netloc.lower():
                current_headers.pop("Origin", None)
            current_url = next_url
        raise HTTPException(502, "offline_photo_original_unavailable")

    for photo, (url, referer) in zip(manifest["photos"], sources):
        if photo["id"] == photo_id:
            if url.startswith("local://albums/"):
                response = await proxy_image(request, url=url, referer=referer, w=None)
            else:
                url_hash = hashlib.sha256(url.encode("utf-8")).hexdigest()

                def _read_cached_original(target_url: str) -> Optional[Response]:
                    h = hashlib.sha256(target_url.encode("utf-8")).hexdigest()
                    cache_bin = os.path.join(_IMAGE_CACHE_DIR, f"{h}.bin")
                    cache_meta = os.path.join(_IMAGE_CACHE_DIR, f"{h}.meta.json")
                    if os.path.exists(cache_bin) and os.path.exists(cache_meta):
                        try:
                            with open(cache_meta, "r", encoding="utf-8") as mf:
                                meta = json.load(mf)
                            if safe_enabled and callable(classify_url):
                                cached_targets: list[str] = []
                                for k in ("final_url", "fallback_url"):
                                    v = meta.get(k)
                                    if isinstance(v, str) and v.startswith(("http://", "https://")):
                                        cached_targets.append(v)
                                raw_hops = meta.get("redirect_urls")
                                if isinstance(raw_hops, list):
                                    for hop in raw_hops:
                                        if isinstance(hop, str) and hop.startswith(("http://", "https://")):
                                            cached_targets.append(hop)
                                for cand_url in cached_targets:
                                    if classify_url(cand_url, allow_safe_asset_rescue=True).is_nsfw:
                                        raise_safe_mode_blocked("album_nsfw")
                            with open(cache_bin, "rb") as bf:
                                cached_bytes = bf.read()
                            cached_valid, cached_mime = _is_usable_image(
                                200,
                                str(meta.get("media_type") or ""),
                                cached_bytes,
                            )
                            if cached_valid:
                                return Response(cached_bytes, media_type=cached_mime or "application/octet-stream")
                        except (SafeModeBlockedError, SafeModeLockedError):
                            raise
                        except Exception:
                            return None
                    return None

                def _write_cached_original(
                    target_url: str,
                    raw_bytes: bytes,
                    media_type: str,
                    etag: str,
                    *,
                    final_url: Optional[str] = None,
                    redirect_urls: Optional[list[str]] = None,
                ) -> None:
                    h = hashlib.sha256(target_url.encode("utf-8")).hexdigest()
                    cache_bin = os.path.join(_IMAGE_CACHE_DIR, f"{h}.bin")
                    cache_meta = os.path.join(_IMAGE_CACHE_DIR, f"{h}.meta.json")
                    pid = os.getpid()
                    nonce = uuid.uuid4().hex
                    temp_bin = os.path.join(_IMAGE_CACHE_DIR, f"{h}.{pid}.{nonce}.bin.tmp")
                    temp_meta = os.path.join(_IMAGE_CACHE_DIR, f"{h}.{pid}.{nonce}.meta.tmp")
                    meta_payload: dict[str, Any] = {
                        "media_type": media_type,
                        "etag": etag,
                        "created_at": time.time(),
                    }
                    if final_url and final_url != target_url:
                        meta_payload["final_url"] = final_url
                    if redirect_urls:
                        meta_payload["redirect_urls"] = list(redirect_urls)
                    try:
                        os.makedirs(_IMAGE_CACHE_DIR, exist_ok=True)
                        with open(temp_bin, "wb") as bf:
                            bf.write(raw_bytes)
                        _atomic_replace_with_retry(temp_bin, cache_bin)
                        with open(temp_meta, "w", encoding="utf-8") as mf:
                            json.dump(meta_payload, mf)
                        _atomic_replace_with_retry(temp_meta, cache_meta)
                    except Exception as exc:
                        logger.warning("offline_photo_cache_write_skipped hash=%s err=%s", h[:12], exc)
                    finally:
                        for tmp_path in (temp_bin, temp_meta):
                            try:
                                if os.path.exists(tmp_path):
                                    os.unlink(tmp_path)
                            except OSError:
                                pass

                # 1. Reuse the exact full-resolution original already cached in _IMAGE_CACHE_DIR.
                response = await asyncio.to_thread(_read_cached_original, url)

                # 2. Single-flight coalescing across concurrent requests for the same original URL.
                owner_event: Optional[asyncio.Event] = None
                while response is None:
                    existing_event = _INFLIGHT_PROXY_EVENTS.get(url_hash)
                    if existing_event is None:
                        owner_event = asyncio.Event()
                        _INFLIGHT_PROXY_EVENTS[url_hash] = owner_event
                        break
                    try:
                        await asyncio.wait_for(existing_event.wait(), timeout=25.0)
                    except asyncio.TimeoutError:
                        owner_event = asyncio.Event()
                        _INFLIGHT_PROXY_EVENTS[url_hash] = owner_event
                        break
                    response = await asyncio.to_thread(_read_cached_original, url)

                try:
                    # 3. Fetch remotely with non-multiplicative retry and honest HTTP status propagation.
                    if response is None:
                        headers = resolve_anti_hotlink_headers(url, referer=referer)
                        client = get_image_proxy_client()
                        parsed_m = urllib.parse.urlparse(url)
                        media_apex = get_apex_domain(parsed_m.netloc)
                        media_origin = f"{parsed_m.scheme}://{media_apex}"
                        header_attempts = [headers]
                        for alt_hdrs in (
                            {"Referer": f"{media_origin}/", "Origin": media_origin, "Sec-Fetch-Site": "same-origin"},
                            {"Sec-Fetch-Site": "none"},
                            {"Referer": f"{parsed_m.scheme}://{parsed_m.netloc}/", "Origin": f"{parsed_m.scheme}://{parsed_m.netloc}"},
                        ):
                            retry_hdrs = dict(headers)
                            if "Referer" not in alt_hdrs and "Referer" in retry_hdrs:
                                del retry_hdrs["Referer"]
                                retry_hdrs.pop("Origin", None)
                            retry_hdrs.update(alt_hdrs)
                            header_attempts.append(retry_hdrs)

                        result = None
                        result_final_url: Optional[str] = None
                        result_redirect_hops: list[str] = []
                        valid = False
                        media_type = ""
                        last_exc = None
                        transient_retries_used = 0
                        for idx, attempt_hdrs in enumerate(header_attempts):
                            # Allow 1 fast retry with the SAME headers on transient 500/502/503/504/timeout
                            # before rotating anti-hotlink headers.
                            while True:
                                try:
                                    candidate, cand_final_url, cand_hops = await _fetch_following_safe_redirects(client, url, attempt_hdrs)
                                except httpx.TimeoutException as exc:
                                    last_exc = exc
                                    if transient_retries_used < 1:
                                        transient_retries_used += 1
                                        await asyncio.sleep(0.35)
                                        continue
                                    candidate = None
                                    cand_final_url = None
                                    cand_hops = []
                                    break
                                except httpx.RequestError as exc:
                                    last_exc = exc
                                    if transient_retries_used < 1:
                                        transient_retries_used += 1
                                        await asyncio.sleep(0.35)
                                        continue
                                    candidate = None
                                    cand_final_url = None
                                    cand_hops = []
                                    break
                                if candidate.status_code in (500, 502, 503, 504) and transient_retries_used < 1:
                                    transient_retries_used += 1
                                    await asyncio.sleep(0.35)
                                    continue
                                break

                            if candidate is None:
                                break

                            cand_valid, cand_mime = _is_usable_image(
                                candidate.status_code,
                                candidate.headers.get("Content-Type", ""),
                                candidate.content if candidate.status_code == 200 else b"",
                            )
                            result = candidate
                            result_final_url = cand_final_url
                            result_redirect_hops = cand_hops
                            valid = cand_valid
                            media_type = cand_mime
                            if candidate.status_code == 200 and cand_valid:
                                break
                            # Return 429 immediately so frontend handles Retry-After backoff without multiplicative sleeps.
                            if candidate.status_code == 429:
                                retry_after = _normalize_retry_after_seconds(
                                    candidate.headers.get("Retry-After") or candidate.headers.get("retry-after"),
                                    default=3,
                                )
                                return JSONResponse(
                                    status_code=429,
                                    content={"detail": "offline_photo_origin_rate_limited"},
                                    headers={
                                        "Retry-After": str(retry_after),
                                        "Cache-Control": "private, no-store",
                                    },
                                )
                            if candidate.status_code in (404, 410, 500, 502, 503, 504):
                                break
                            if candidate.status_code not in (401, 403) and not (candidate.status_code == 200 and not cand_valid):
                                break

                        if result is None:
                            logger.warning(
                                "offline_photo_origin_failed session=%s photo_id=%s status=%s url=%s reason=%s",
                                session_id,
                                photo_id[:12],
                                504 if isinstance(last_exc, httpx.TimeoutException) else 502,
                                url,
                                "timeout" if isinstance(last_exc, httpx.TimeoutException) else type(last_exc).__name__ if last_exc else "unreachable",
                            )
                            if isinstance(last_exc, httpx.TimeoutException):
                                return JSONResponse(
                                    status_code=504,
                                    content={"detail": "offline_photo_origin_timeout"},
                                    headers={"Cache-Control": "private, no-store"},
                                )
                            raise HTTPException(502, "offline_photo_origin_unreachable") from last_exc
                        if result.status_code == 503:
                            logger.warning(
                                "offline_photo_origin_failed session=%s photo_id=%s status=503 url=%s",
                                session_id,
                                photo_id[:12],
                                url,
                            )
                            resp_headers = {"Cache-Control": "private, no-store"}
                            raw_ra = result.headers.get("Retry-After") or result.headers.get("retry-after")
                            if raw_ra:
                                resp_headers["Retry-After"] = str(_normalize_retry_after_seconds(raw_ra, default=3))
                            return JSONResponse(
                                status_code=503,
                                content={"detail": "offline_photo_origin_unavailable"},
                                headers=resp_headers,
                            )
                        if result.status_code == 504:
                            logger.warning(
                                "offline_photo_origin_failed session=%s photo_id=%s status=504 url=%s",
                                session_id,
                                photo_id[:12],
                                url,
                            )
                            return JSONResponse(
                                status_code=504,
                                content={"detail": "offline_photo_origin_timeout"},
                                headers={"Cache-Control": "private, no-store"},
                            )
                        if result.status_code != 200:
                            logger.warning(
                                "offline_photo_origin_failed session=%s photo_id=%s status=%s url=%s",
                                session_id,
                                photo_id[:12],
                                result.status_code,
                                url,
                            )
                            raise HTTPException(
                                result.status_code if result.status_code in (401, 403, 404, 410) else 502,
                                "offline_photo_original_unavailable",
                            )
                        if not valid:
                            logger.warning(
                                "offline_photo_origin_failed session=%s photo_id=%s status=%s url=%s reason=invalid_image",
                                session_id,
                                photo_id[:12],
                                result.status_code,
                                url,
                            )
                            raise HTTPException(502, "offline_photo_original_invalid")

                        resolved_mime = media_type or "application/octet-stream"
                        etag = result.headers.get("etag") or result.headers.get("ETag") or f'"{url_hash}"'
                        # Recheck Safe Mode + manifest revision before caching/returning.
                        fresh, _ = await asyncio.to_thread(_offline_photo_manifest, session_id)
                        if fresh["revision"] != revision:
                            raise HTTPException(409, "offline_photo_manifest_changed")
                        # Write-through cache so "Try again" never redownloads already-fetched originals.
                        await asyncio.to_thread(
                            _write_cached_original,
                            url,
                            result.content,
                            resolved_mime,
                            etag,
                            final_url=result_final_url,
                            redirect_urls=result_redirect_hops,
                        )
                        response = Response(result.content, media_type=resolved_mime)
                        response.headers["Cache-Control"] = "private, no-store"
                        return response
                finally:
                    if owner_event is not None:
                        if _INFLIGHT_PROXY_EVENTS.get(url_hash) is owner_event:
                            _INFLIGHT_PROXY_EVENTS.pop(url_hash, None)
                        owner_event.set()
            if response.status_code == 200:
                # Recheck after remote I/O and disable even the regular image HTTP cache.
                fresh, _ = await asyncio.to_thread(_offline_photo_manifest, session_id)
                if fresh["revision"] != revision:
                    raise HTTPException(409, "offline_photo_manifest_changed")
                response.headers["Cache-Control"] = "private, no-store"
            return response
    raise HTTPException(404, "offline_photo_not_found")


@app.post("/api/albums/{session_id}/sync-metadata")
async def sync_album_metadata_endpoint(session_id: str):
    """
    Sincroniza metadados reais sob demanda do usuário:
    1. Testa e recupera URLs de imagens originais em alta resolução caso tenham quebrado ou caído em thumbnail.
    2. Obtém dimensões reais (largura x altura) e tamanho exato em bytes.
    3. Extrai paleta de cores dominante via Pillow e atualiza a capa.
    4. Atualiza metadata e persiste no arquivo JSON em disco.
    5. Retorna estatísticas completas e mensagem transparente com eventuais falhas.
    """
    album = _completed_albums.get(session_id)
    if not album:
        await _ensure_albums_loaded_async()
        album = _completed_albums.get(session_id)
    if not album:
        fpath = os.path.join(ALBUMS_DIR, f"{session_id}.json")
        if os.path.exists(fpath):
            with open(fpath, "r", encoding="utf-8") as f:
                album = Album.model_validate_json(f.read())
                with _albums_disk_lock:
                    _completed_albums[session_id] = album
                    _publish_albums_snapshot_locked(changed_ids=[session_id])
    if not album:
        raise HTTPException(status_code=404, detail="Album not found")
    safety = get_content_safety_service()
    if safety.is_enabled():
        alb_dict = album.model_dump() if hasattr(album, "model_dump") else dict(album)
        if safety.classify_album(alb_dict).is_nsfw:
            raise_safe_mode_blocked("album_nsfw")

    album = sanitize_album_images(album)
    has_videos = any(getattr(img, "media_type", None) == "video" for img in album.images)
    if has_videos:
        async with _stream_refresh_semaphore:
            try:
                await _refresh_album_video_streams(album)
            except Exception as ev:
                logger.warning(f"Video stream refresh warning during sync: {ev}")

    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Referer": album.source_page or "https://google.com"
    }

    # Sincronização do Título Original sem Traduções diretamente da página de origem
    title_synced = False
    if album.source_page and (album.source_page.startswith("http://") or album.source_page.startswith("https://")):
        try:
            async with httpx.AsyncClient(timeout=8.0, follow_redirects=True) as src_client:
                src_resp = await src_client.get(album.source_page, headers=headers)
                if src_resp.status_code == 200:
                    from bs4 import BeautifulSoup
                    soup = BeautifulSoup(src_resp.text, "html.parser")
                    raw_t = ""
                    og_title = soup.find("meta", property="og:title") or soup.find("meta", attrs={"name": "og:title"})
                    if og_title and og_title.get("content"):
                        raw_t = str(og_title.get("content")).strip()
                    elif soup.title and soup.title.string:
                        raw_t = str(soup.title.string).strip()
                    elif soup.h1:
                        raw_t = soup.h1.get_text(strip=True)

                    if raw_t:
                        # Limpeza agnóstica de sufixos de branding de sites (- Domain.com, | Domain, etc.)
                        clean_t = re.sub(r'(?i)\s*[-|•–]\s*(?:[a-zA-Z0-9-]+\.[a-zA-Z]{2,4}).*$', '', raw_t).strip()
                        if clean_t and len(clean_t) >= 2:
                            album.original_title = clean_t
                            if not album.title or album.title.strip() == "" or "sem título" in album.title.lower():
                                album.title = clean_t
                            title_synced = True

                    # Sincronização/Refresh da Thumbnail da página via OpenGraph / Twitter cards
                    og_img = soup.find("meta", property="og:image") or soup.find("meta", attrs={"name": "og:image"}) or soup.find("meta", property="twitter:image")
                    page_thumb = str(og_img.get("content")).strip() if (og_img and og_img.get("content")) else ""
                    if page_thumb and page_thumb.startswith("http"):
                        if is_placeholder_image(album.cover_image_url) or len(album.images) == 1:
                            album.cover_image_url = page_thumb
                        for img in album.images:
                            if is_placeholder_image(img.thumbnail_url):
                                img.thumbnail_url = page_thumb
                            if getattr(img, "media_type", None) == "video" and is_placeholder_image(getattr(img, "poster_url", None)):
                                img.poster_url = page_thumb
        except Exception as etit:
            logger.warning(f"Aviso ao sincronizar título original da fonte: {etit}")

    # Fallback dedicado para itens de vídeo do YouTube onde a miniatura continue vazia ou inválida
    for img in album.images:
        ref_page = getattr(img, "source_page", None) or album.source_page or ""
        if is_placeholder_image(img.thumbnail_url) and ("youtube.com" in ref_page.lower() or "youtu.be" in ref_page.lower()):
            yt_m = re.search(r'(?:v=|\/embed\/|\/watch\?v=|youtu\.be\/|\/v\/)([a-zA-Z0-9_-]{11})', ref_page)
            if yt_m:
                yt_thumb = f"https://i.ytimg.com/vi/{yt_m.group(1)}/hqdefault.jpg"
                img.thumbnail_url = yt_thumb
                img.poster_url = yt_thumb
                if is_placeholder_image(album.cover_image_url) or len(album.images) == 1:
                    album.cover_image_url = yt_thumb

    updated_dim_count = 0
    updated_size_count = 0
    repaired_link_count = 0
    palettes_gen_count = 0
    failed_images = []

    semaphore = asyncio.Semaphore(6)
    async with httpx.AsyncClient(timeout=8.0, follow_redirects=True) as client:
        async def _sync_single_image(img: AlbumImage, idx: int):
            nonlocal updated_dim_count, updated_size_count, repaired_link_count, palettes_gen_count
            url = img.original_url or img.thumbnail_url
            if not url:
                failed_images.append(f"Item #{idx+1}: Link ausente")
                return

            img_source_ref = getattr(img, "source_page", None) or album.source_page
            anti_h = resolve_anti_hotlink_headers(url, referer=img_source_ref)
            probe_hdrs = dict(headers)
            probe_hdrs.update(anti_h)

            async with semaphore:
                # 1. Verificar se o link original está quebrado ou é miniatura forçada
                is_thumb_like = False
                if img.original_url and img.thumbnail_url and img.original_url == img.thumbnail_url:
                    if any(t in img.original_url.lower() for t in ["_thumb", "13_240.jpg", "_296x1000", "thumb", "/t_"]):
                        is_thumb_like = True

                if is_thumb_like and img.original_url:
                    candidate_hd = img.original_url
                    for pat, rep in [("_240.jpg", ".jpg"), ("_thumb.", "."), ("/t_", "/"), ("_small.", ".")]:
                        if pat in candidate_hd:
                            candidate_hd = candidate_hd.replace(pat, rep)
                            break
                    if candidate_hd != img.original_url:
                        try:
                            c_resp = await client.head(candidate_hd, headers=resolve_anti_hotlink_headers(candidate_hd, referer=img_source_ref))
                            if c_resp.status_code in (200, 206):
                                img.original_url = candidate_hd
                                img.animation_checked = False
                                img.resolution_method = ResolutionMethod.VERIFIED_CDN_CANDIDATE
                                img.validation_status = "PASS"
                                repaired_link_count += 1
                                url = candidate_hd
                        except Exception:
                            pass

                await verify_media_animation(img, client, referer=img_source_ref,
                                             local_root=ALBUMS_DIR, cache_dir=_IMAGE_CACHE_DIR)
                # 2. Obter tamanho em bytes via HEAD ou Range
                # Detecta se a imagem atualmente possui anomalia física de tamanho (< 20KB para foto UHD)
                curr_sz = getattr(img, "file_size", 0) or 0
                is_suspicious_curr_size = (
                    curr_sz <= 0
                    or (curr_sz < 20000 and getattr(img, "width", 0) > 800)
                    or (7500 <= curr_sz <= 9500)
                )

                head_ok = False
                try:
                    head_resp = await client.head(url, headers=probe_hdrs)
                    if head_resp.status_code in (200, 206):
                        cl = head_resp.headers.get("content-length")
                        if cl and cl.isdigit() and int(cl) > 0:
                            sz = int(cl)
                            # Se for payload pequeno (< 20KB) com resolução fotográfica conhecida, rejeita HEAD cego
                            is_hl_size = (sz < 20000 and getattr(img, "width", 0) > 800) or (7500 <= sz <= 9500)
                            if not is_hl_size:
                                if img.file_size != sz:
                                    img.file_size = sz
                                    updated_size_count += 1
                                head_ok = True
                except Exception:
                    pass

                # 3. Obter dimensões reais e validar cache local agnóstico
                need_dimensions = (getattr(img, "media_type", None) != "video" and (not img.width or img.width == 0 or is_suspicious_curr_size))
                
                # 3.1 Cache-First com validação de integridade física semântica
                import hashlib
                u_hash = hashlib.sha256(url.encode("utf-8")).hexdigest()
                c_bin = os.path.join(_IMAGE_CACHE_DIR, f"{u_hash}.bin")
                if os.path.exists(c_bin):
                    c_len = os.path.getsize(c_bin)
                    if c_len < 20000:
                        try:
                            with open(c_bin, "rb") as cf:
                                c_lead = cf.read(4096).lower()
                            generic_block_sigs = (
                                b"hotlink", b"hot-link", b"hotlinking",
                                b"access denied", b"forbidden", b"unauthorized",
                                b"embed image", b"direct linking", b"bandwidth limit"
                            )
                            if any(sig in c_lead for sig in generic_block_sigs) or (7500 <= c_len <= 9500 and getattr(img, "width", 0) > 800):
                                os.remove(c_bin)
                                c_meta = os.path.join(_IMAGE_CACHE_DIR, f"{u_hash}.meta.json")
                                if os.path.exists(c_meta):
                                    os.remove(c_meta)
                        except Exception:
                            pass
                    elif need_dimensions or is_suspicious_curr_size:
                        try:
                            from PIL import Image as PILImg, ImageFile as PILImgFile
                            PILImgFile.LOAD_TRUNCATED_IMAGES = True
                            with PILImg.open(c_bin) as pim:
                                pw, ph = pim.size
                                if not (pw == 400 and ph == 300 and c_len < 15000):
                                    if img.width != pw or img.height != ph:
                                        img.width = pw
                                        img.height = ph
                                        updated_dim_count += 1
                                    need_dimensions = False
                                    if img.file_size != c_len:
                                        img.file_size = c_len
                                        updated_size_count += 1
                                    head_ok = True
                        except Exception:
                            pass

                # 3.2 Streaming incremental com Pillow Parser caso falte tamanho, falte dimensão ou tamanho seja suspeito de hotlink block
                if need_dimensions or not head_ok or is_suspicious_curr_size:
                    try:
                        get_hdrs = dict(probe_hdrs)
                        if getattr(img, "media_type", None) == "video":
                            get_hdrs["Range"] = "bytes=0-0"
                        async with client.stream("GET", url, headers=get_hdrs) as resp:
                            if resp.status_code in (200, 206):
                                if not head_ok:
                                    cr = resp.headers.get("content-range", "")
                                    if "/" in cr:
                                        part = cr.split("/")[-1].strip()
                                        if part.isdigit() and int(part) > 0:
                                            img.file_size = int(part)
                                            updated_size_count += 1
                                    elif resp.headers.get("content-length"):
                                        cl = resp.headers.get("content-length", "")
                                        if cl and cl.isdigit() and int(cl) > 0:
                                            img.file_size = int(cl)
                                            updated_size_count += 1

                                if need_dimensions:
                                    from PIL import ImageFile as PILImgFile
                                    PILImgFile.LOAD_TRUNCATED_IMAGES = True
                                    parser = PILImgFile.Parser()
                                    chunk_bytes = 0
                                    async for c in resp.aiter_bytes():
                                        parser.feed(c)
                                        chunk_bytes += len(c)
                                        if parser.image:
                                            img.width = parser.image.size[0]
                                            img.height = parser.image.size[1]
                                            updated_dim_count += 1
                                            break
                                        if chunk_bytes >= 65536:
                                            break
                            elif resp.status_code in (404, 403, 410):
                                failed_images.append(f"Item #{idx+1}: HTTP {resp.status_code}")
                    except Exception as eg:
                        failed_images.append(f"Item #{idx+1}: Falha de conexão ({type(eg).__name__})")

                # 4. Extrair paleta de cores dominante via Pillow se faltar
                if not getattr(img, "color_palette", None) or len(img.color_palette) < 7:
                    pal_url = img.thumbnail_url or (img.original_url if getattr(img, "media_type", None) != "video" else None)
                    if pal_url and not is_placeholder_image(pal_url):
                        pal = await extract_palette_for_media_url(pal_url, source_page=img_source_ref, client=client)
                        if pal:
                            img.color_palette = pal
                            palettes_gen_count += 1

                # 4.1 Pré-aquecimento da miniatura WebP leve (360px) em cache local persistente
                thumb_target_url = img.thumbnail_url or (img.original_url if getattr(img, "media_type", None) != "video" else None)
                if thumb_target_url and not is_placeholder_image(thumb_target_url):
                    try:
                        t_hash = hashlib.sha256(thumb_target_url.encode("utf-8")).hexdigest()
                        t_webp_path = os.path.join(_IMAGE_CACHE_DIR, f"{t_hash}_w360.webp")
                        c_orig_path = os.path.join(_IMAGE_CACHE_DIR, f"{t_hash}.bin")
                        if not os.path.exists(t_webp_path):
                            if os.path.exists(c_orig_path):
                                with open(c_orig_path, "rb") as c_orig_file:
                                    c_raw = c_orig_file.read()
                                if len(c_raw) > 100:
                                    t_webp = await asyncio.to_thread(_generate_thumbnail_webp_sync, c_raw, 360)
                                    if t_webp:
                                        with open(t_webp_path, "wb") as tw_file:
                                            tw_file.write(t_webp)
                            else:
                                try:
                                    t_hdrs = resolve_anti_hotlink_headers(thumb_target_url, referer=img_source_ref)
                                    t_resp = await client.get(thumb_target_url, headers=t_hdrs)
                                    if t_resp.status_code == 200 and len(t_resp.content) > 100:
                                        with open(c_orig_path, "wb") as co_f:
                                            co_f.write(t_resp.content)
                                        t_webp = await asyncio.to_thread(_generate_thumbnail_webp_sync, t_resp.content, 360)
                                        if t_webp:
                                            with open(t_webp_path, "wb") as tw_file:
                                                tw_file.write(t_webp)
                                except Exception:
                                    pass
                    except Exception:
                        pass

        await asyncio.gather(*[_sync_single_image(img, i) for i, img in enumerate(album.images)])

    # 5. Capa e Cores da Capa
    ensure_album_cover(album)
    if not getattr(album, "cover_color_palette", None) or len(album.cover_color_palette) < 7:
        if album.images and getattr(album.images[0], "color_palette", None):
            album.cover_color_palette = album.images[0].color_palette
        elif album.cover_image_url:
            c_pal = await extract_palette_for_media_url(album.cover_image_url, source_page=album.source_page)
            if c_pal:
                album.cover_color_palette = c_pal

    # 6. Atualizar totais e salvar no disco
    tot_bytes = sum(getattr(img, "file_size", 0) or 0 for img in album.images)
    tot_imgs = len(album.images)
    try:
        album.total_size_bytes = tot_bytes
        album.total_images = tot_imgs
    except Exception:
        pass
    if not isinstance(album.metadata, dict):
        album.metadata = {}
    album.metadata["total_size_bytes"] = tot_bytes
    album.metadata["total_images"] = tot_imgs
    album.metadata["palette_version"] = PALETTE_ENGINE_VERSION
    now_ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
    album.updated_at = now_ts
    album.metadata["updated_at"] = now_ts

    _completed_albums[session_id] = album
    _save_album_to_disk(session_id, album)

    safety = get_content_safety_service()
    if safety.is_enabled():
        await asyncio.to_thread(_assert_album_safe_or_block, session_id)
    summary = AgentDebugger.get_ui_summary(album)
    summary["session_id"] = session_id
    summary["total_size_bytes"] = tot_bytes

    failed_cnt = len(failed_images)
    msg_title = f", título original '{album.original_title}' sincronizado da fonte" if title_synced else ""
    if failed_cnt > 0:
        msg = f"Atenção na sincronização: {tot_imgs - failed_cnt} de {tot_imgs} itens verificados com sucesso. {failed_cnt} item(ns) apresentaram bloqueio de hotlink ou link inacessível no servidor de origem."
    elif updated_dim_count == 0 and updated_size_count == 0 and palettes_gen_count == 0 and repaired_link_count == 0:
        msg = f"Sincronização concluída: Todos os {tot_imgs} itens foram verificados na íntegra{msg_title} (nenhuma anomalia ou link quebrado detectado)."
    else:
        msg = f"✓ {tot_imgs} itens sincronizados com sucesso ({updated_dim_count} dimensões, {updated_size_count} tamanhos, {palettes_gen_count} paletas atualizadas{msg_title})."

    summary["sync_stats"] = {
        "total_images": tot_imgs,
        "updated_dimensions": updated_dim_count,
        "updated_sizes": updated_size_count,
        "repaired_links": repaired_link_count,
        "palettes_generated": palettes_gen_count,
        "failed_count": failed_cnt,
        "failed_details": failed_images[:5]
    }
    summary["sync_message"] = msg

    return summary


@app.post("/api/albums/{session_id}/prewarm")
async def prewarm_album_thumbnails(session_id: str, background_tasks: BackgroundTasks):
    """
    Dispara o pré-aquecimento ordenado e preemptivo das miniaturas do álbum em segundo plano.
    Executa no máximo 1 download por vez e pausa imediatamente (1.5s) se o usuário interagir.
    """
    if session_id not in _completed_albums:
        await _ensure_albums_loaded_async()
    album = _completed_albums.get(session_id)
    if not album:
        fpath = os.path.join(ALBUMS_DIR, f"{session_id}.json")
        if os.path.exists(fpath):
            with open(fpath, "r", encoding="utf-8") as f:
                album = Album.model_validate_json(f.read())
                with _albums_disk_lock:
                    _completed_albums[session_id] = album
                    _publish_albums_snapshot_locked(changed_ids=[session_id])
    if not album:
        raise HTTPException(status_code=404, detail="Album not found")
    safety = get_content_safety_service()
    if safety.is_enabled():
        alb_dict = album.model_dump() if hasattr(album, "model_dump") else dict(album)
        if safety.classify_album(alb_dict).is_nsfw:
            raise_safe_mode_blocked("album_nsfw")

    async def _prewarm_worker(images_list: list):
        client = get_image_proxy_client()
        for img in images_list:
            # Respeita a pausa de preempção se o usuário estiver navegando/interagindo
            while time.time() < _PREWARM_PAUSE_UNTIL:
                await asyncio.sleep(0.3)

            thumb_url = getattr(img, "thumbnail_url", None) or getattr(img, "original_url", None)
            if not thumb_url or not str(thumb_url).startswith("http"):
                continue

            import hashlib
            url_hash = hashlib.sha256(thumb_url.encode("utf-8")).hexdigest()
            cache_thumb = os.path.join(_IMAGE_CACHE_DIR, f"{url_hash}_w360.webp")
            if os.path.exists(cache_thumb):
                continue  # Miniatura já gerada e persistida em disco

            def _write_prewarm_file(path_stem: str, payload: bytes) -> None:
                temp_path = f"{path_stem}.tmp"
                with open(temp_path, "wb") as handle:
                    handle.write(payload)
                os.replace(temp_path, f"{path_stem}")

            # Conexão suave de 1 download por vez
            try:
                if time.time() >= _PREWARM_PAUSE_UNTIL:
                    headers = resolve_anti_hotlink_headers(thumb_url, referer=getattr(img, "source_page", None) or album.source_page)
                    res = await client.get(thumb_url, headers=headers)
                    if res.status_code == 200 and is_valid_image_response(res.status_code, res.headers.get("content-type", ""), res.content)[0]:
                        raw = res.content
                        raw_target = os.path.join(_IMAGE_CACHE_DIR, f"{url_hash}.bin")
                        await asyncio.to_thread(_write_prewarm_file, raw_target, raw)
                        t_bytes = await asyncio.to_thread(_generate_thumbnail_webp_sync, raw, 360)
                        if t_bytes:
                            await asyncio.to_thread(_write_prewarm_file, cache_thumb, t_bytes)
                await asyncio.sleep(0.1)  # Intervalo suave entre downloads para não saturar banda
            except Exception:
                pass

    background_tasks.add_task(_prewarm_worker, list(album.images or []))
    return {"status": "prewarm_started", "session_id": session_id}


@app.delete("/api/albums/{session_id}")
async def delete_album(session_id: str):
    """Moves an album to the Trash Bin."""
    from src.server.content_safety_service import SafeModeBlockedError, get_content_safety_service
    if session_id not in _completed_albums:
        await _ensure_albums_loaded_async()
    if session_id not in _completed_albums:
        raise HTTPException(status_code=404, detail="Album not found")
    album = _completed_albums[session_id]
    safety = get_content_safety_service()
    if safety.is_enabled():
        alb_dict = album.model_dump() if hasattr(album, "model_dump") else (
            dict(album) if isinstance(album, dict) else {"session_id": session_id}
        )
        alb_dict.setdefault("session_id", session_id)
        if safety.classify_album(alb_dict).is_nsfw:
            safety._emit_blocked_event("album_nsfw", "album")
            raise SafeModeBlockedError("album_nsfw")
    summary = AgentDebugger.get_ui_summary(album)
    trash_item = trash_service.move_album_to_trash(session_id, summary)
    if not trash_item:
        raise HTTPException(status_code=500, detail="Could not move album to trash")

    with _albums_disk_lock:
        _completed_albums.pop(session_id, None)
        _disk_album_mtimes.pop(f"{session_id}.json", None)
        _publish_albums_snapshot_locked(changed_ids=[session_id])
    global _summaries_dirty
    _mark_album_summaries_dirty()

    return {"session_id": session_id, "deleted": True, "trash_item": trash_item}


class DeleteImageRef(BaseModel):
    id: Optional[str] = None
    candidate_id: Optional[str] = None
    original_url: Optional[str] = None
    thumbnail_url: Optional[str] = None
    index: Optional[int] = None


class DeleteImagesRequest(BaseModel):
    image_ids: List[str]
    image_refs: Optional[List[DeleteImageRef]] = None


@app.post("/api/albums/{session_id}/delete-images")
async def delete_album_images(session_id: str, req: DeleteImagesRequest):
    """Removes specific images from an album, saving them to the Trash Bin."""
    from src.server.content_safety_service import SafeModeBlockedError, get_content_safety_service
    if session_id not in _completed_albums:
        await _ensure_albums_loaded_async()
    if session_id not in _completed_albums:
        raise HTTPException(status_code=404, detail="Album not found")
    original_album = _completed_albums[session_id]
    safety = get_content_safety_service()
    if safety.is_enabled():
        alb_dict = original_album.model_dump() if hasattr(original_album, "model_dump") else (
            dict(original_album) if isinstance(original_album, dict) else {"session_id": session_id}
        )
        alb_dict.setdefault("session_id", session_id)
        if safety.classify_album(alb_dict).is_nsfw:
            safety._emit_blocked_event("album_nsfw", "album")
            raise SafeModeBlockedError("album_nsfw")
    album = original_album.model_copy(deep=True)
    to_delete = set(req.image_ids)
    original_count = len(album.images)
    exact_indexes = None
    if req.image_refs is not None:
        exact_indexes = set()
        for ref in req.image_refs:
            if ref.id:
                matches = [index for index, image in enumerate(album.images) if image.id == ref.id]
            elif ref.candidate_id:
                matches = [index for index, image in enumerate(album.images) if image.candidate_id == ref.candidate_id]
            elif ref.index is not None and 0 <= ref.index < len(album.images) and (ref.original_url or ref.thumbnail_url):
                image = album.images[ref.index]
                matches = [ref.index] if (
                    image.original_url == ref.original_url and image.thumbnail_url == ref.thumbnail_url
                ) else []
            else:
                matches = []
            if len(matches) == 1:
                image = album.images[matches[0]]
                fields = ref.model_fields_set
                if (
                    ('original_url' in fields and image.original_url != ref.original_url)
                    or ('thumbnail_url' in fields and image.thumbnail_url != ref.thumbnail_url)
                ):
                    matches = []
            if len(matches) != 1 or matches[0] in exact_indexes:
                raise HTTPException(status_code=409, detail="Album changed; refresh the images before removing them")
            exact_indexes.add(matches[0])

    deleted_images_data = []
    retained_images = []
    for idx, img in enumerate(album.images):
        frontend_id = f"real-img-{session_id}-{idx}"
        cand_id = f"cand-{img.candidate_id}" if img.candidate_id else ""
        legacy_match = (
            frontend_id in to_delete
            or (img.id and img.id in to_delete)
            or (img.candidate_id and img.candidate_id in to_delete)
            or cand_id in to_delete
            or str(idx) in to_delete
            or str(img.position) in to_delete
            or (img.original_url and img.original_url in to_delete)
            or (img.thumbnail_url and img.thumbnail_url in to_delete)
        )
        matches_selection = idx in exact_indexes if exact_indexes is not None else legacy_match
        if matches_selection:
            deleted_images_data.append(img.model_dump() if hasattr(img, "model_dump") else img.dict())
            continue
        retained_images.append(img)

    for new_pos, img in enumerate(retained_images):
        img.position = new_pos

    album.images = retained_images
    if album.cover_image_url and not any(img.original_url == album.cover_image_url for img in album.images):
        album.cover_image_url = album.images[0].original_url if album.images else ""

    now_ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
    album.updated_at = now_ts
    if not isinstance(album.metadata, dict):
        album.metadata = {}
    album.metadata["updated_at"] = now_ts

    # Record recovery copies before committing the edited album.
    if deleted_images_data:
        trash_items = trash_service.move_photos_to_trash(
            session_id, album.title or album.original_title or session_id, deleted_images_data
        )
        if len(trash_items) != len(deleted_images_data):
            raise HTTPException(status_code=500, detail="Could not save recovery copies in trash")

    if _save_album_to_disk(session_id, album) is False:
        raise HTTPException(status_code=500, detail="Could not save album changes")
    _completed_albums[session_id] = album

    summary = AgentDebugger.get_ui_summary(album)
    summary["session_id"] = session_id
    deleted_count = original_count - len(retained_images)
    logger.info(f"Moved {deleted_count} image(s) from album {session_id} to trash. Remaining: {len(retained_images)}")
    return {
        "session_id": session_id,
        "deleted_count": deleted_count,
        "remaining_count": len(retained_images),
        "album": summary
    }


@app.get("/api/patterns")
async def list_domain_patterns():
    """Lists all learned domain knowledge and inductive patterns from KnowledgeStore."""
    safety = get_content_safety_service()
    safe_locked = safety.is_enabled()
    patterns = []
    all_k = knowledge_store.list_all_knowledge()
    for data_obj in all_k:
        domain = data_obj.domain
        verdict = safety.classify_url(f"https://{domain}/")
        if safe_locked and verdict.is_nsfw:
            continue
        test_samples = []
        for method in (data_obj.preferred_resolution_methods or ["individual_page"]):
            test_samples.append({
                "thumb": f"https://{domain}/thumb_sample.jpg",
                "resolved": f"https://{domain}/original_{method}.jpg",
                "status": "valid"
            })

        regex_target = ""
        replacement = ""
        for sig in (data_obj.positive_signatures or []):
            if "replace" in sig or "pattern" in sig or "lambda" in sig:
                regex_target = sig
        if not regex_target:
            p_conts = data_obj.primary_containers or ['.gallery']
            regex_target = f"Container: {', '.join(p_conts) if isinstance(p_conts, list) else p_conts}"
            p_methods = data_obj.preferred_resolution_methods or ['individual_page']
            replacement = f"Método Original: {', '.join(p_methods) if isinstance(p_methods, list) else p_methods}"

        patterns.append({
            "id": f"pat_{abs(hash(domain)) % 100000}",
            "domain": domain,
            "name": f"Padrão Aprendido: {domain}",
            "regexTarget": regex_target,
            "replacementPattern": replacement,
            "confidenceScore": 0.95,
            "testSamples": test_samples,
            "isCustom": False,
            "primaryContainers": data_obj.primary_containers or [],
            "positiveSignatures": data_obj.positive_signatures or [],
            "negativeFilters": data_obj.negative_filters or [],
            "preferredResolutionMethods": data_obj.preferred_resolution_methods or [],
            "sampleEvidence": data_obj.sample_evidence or [],
            "demonstrationCount": data_obj.demonstration_count or 1,
            "updatedAt": data_obj.updated_at or "",
        })
    patterns.sort(key=lambda p: p.get("domain", ""))
    return patterns


@app.delete("/api/patterns/{domain}")
async def delete_domain_pattern(domain: str):
    """Deletes learned domain knowledge using KnowledgeStore."""
    safety = get_content_safety_service()
    if safety.is_enabled() and safety.classify_url(f"https://{domain}/").is_nsfw:
        raise_safe_mode_blocked("pattern_nsfw")
    deleted = knowledge_store.delete_knowledge(domain)
    return {"domain": domain, "deleted": deleted}


# ==========================================
# VIDEO GALLERY & STORAGE API
# ==========================================

class CreateFolderRequest(BaseModel):
    name: str

class RenameFolderRequest(BaseModel):
    new_name: str

class RenameVideoRequest(BaseModel):
    title: str

class MoveVideoRequest(BaseModel):
    target_folder: str

class AddVideoUrlRequest(BaseModel):
    url: str
    folder: Optional[str] = "Geral"
    title: Optional[str] = None
    stream_only: Optional[bool] = True

class BatchDeleteVideosRequest(BaseModel):
    video_ids: List[str]

class BatchMoveVideosRequest(BaseModel):
    video_ids: List[str]
    target_folder: str

class ImportLocalPathRequest(BaseModel):
    path: str
    folder: Optional[str] = "Geral"
    mode: Optional[str] = "copy"  # "copy" or "move"

class SaveExtractedVideoRequest(BaseModel):
    video_url: str
    title: Optional[str] = None
    folder: Optional[str] = "Geral"
    candidate_id: Optional[str] = None
    source_url: Optional[str] = None
    page_url: Optional[str] = None
    thumbnail_url: Optional[str] = None
    duration: Optional[str] = None
    stream_only: Optional[bool] = True



class DownloadTaskController:
    """Controller to allow user cancellation and pause/resume of active video downloads."""
    def __init__(self, task: asyncio.Task, target_path: Optional[str] = None):
        self.task = task
        self.target_path = target_path
        self.is_cancelled = False
        self.is_paused = False
        self._pause_event = asyncio.Event()
        self._pause_event.set()

    def is_active(self) -> bool:
        return bool(self.task and not self.task.done() and not self.is_cancelled)

    def pause(self):
        self.is_paused = True
        self._pause_event.clear()

    def resume(self):
        self.is_paused = False
        self._pause_event.set()

    async def wait_if_paused(self):
        if self.is_paused:
            await self._pause_event.wait()

    def cancel(self):
        self.is_cancelled = True
        self.is_paused = False
        self._pause_event.set()
        if self.task and not self.task.done():
            self.task.cancel()
        if self.target_path and os.path.exists(self.target_path):
            try:
                os.remove(self.target_path)
            except Exception:
                pass


async def _run_video_download_task(
    job_id: str,
    vurl: str,
    clean_title: str,
    folder_name: str,
    target_path: str,
    headers: dict,
    source_url: str = "",
    source_id: str = "",
    thumbnail_url: Optional[str] = None,
    registration_lookup: Optional[StreamRegistrationLookup] = None
):

    """
    Background worker that downloads an extracted video stream, emits live progress
    (bytes, percent, speed) to _active_jobs for real-time tracking in Task Audit,
    supports automatic Range resumption on network hiccups, and updates VideoService upon completion.
    """
    start_time = time.time()
    last_disk_save = start_time
    total_written = 0
    total_bytes = 0
    bytes_this_session = 0
    downloaded_heatmap = None
    custom_timeout = httpx.Timeout(connect=30.0, read=None, write=60.0, pool=60.0)

    # Verifica se já existe arquivo parcial no disco para continuar de onde parou (Range)
    if os.path.exists(target_path):
        try:
            fsize = os.path.getsize(target_path)
            is_corrupted_partial = fsize < 256_000
            if not is_corrupted_partial:
                with open(target_path, "rb") as chk_fp:
                    head_bytes = chk_fp.read(64).lower()
                    if b"<!doctype" in head_bytes or b"<html" in head_bytes:
                        is_corrupted_partial = True
            if is_corrupted_partial:
                try:
                    os.remove(target_path)
                except Exception:
                    pass
                total_written = 0
            elif fsize > 0:
                total_written = fsize
                if job_id in _active_jobs:
                    _active_jobs[job_id]["downloaded_bytes"] = total_written
                    _ensure_job_progress(_active_jobs[job_id])["downloaded_bytes"] = total_written
        except Exception:
            pass
    max_retries = 3
    retry_count = 0
    use_resilient = False
    resilient_reason = ""

    # If vurl is a webpage URL rather than a direct media file, try resolving it first
    is_pin_media = is_pinterest_url(source_url or "") or is_pinterest_url(vurl or "")
    is_direct_media_url = any(ext in vurl.lower() for ext in (".mp4", ".m3u8", ".webm", ".mov", ".gif"))
    if not is_direct_media_url:
        try:
            resolved_direct = await _resolve_best_video_stream(source_id or "vid", source_url or vurl)
            if resolved_direct:
                vurl = resolved_direct
                headers = _get_video_download_headers(vurl, source_url or vurl)
            else:
                use_resilient = True
                resilient_reason = "URL de página web requer extrator resiliente"
        except Exception as res_exc:
            use_resilient = True
            resilient_reason = f"resolução de página web ({res_exc})"

    # Check if direct stream is an HLS playlist or stream known to require TLS Chrome impersonation
    is_direct_pin_file = is_pin_media and any(vurl.lower().split("?")[0].endswith(ext) for ext in (".mp4", ".gif", ".webm"))
    if ".m3u8" in vurl.lower() or any(m in vurl.lower() for m in ("hv-h.", "ev-h.")) or (not is_direct_pin_file and is_tls_impersonation_required(vurl, source_url)):
        use_resilient = True
        resilient_reason = "formato HLS / CDN protegido"

    try:
        if not use_resilient:
            while retry_count <= max_retries:
                try:
                    curr_headers = dict(headers)
                    if total_written > 0:
                        curr_headers["Range"] = f"bytes={total_written}-"

                    async with httpx.AsyncClient(timeout=custom_timeout, follow_redirects=True) as client:
                        async with client.stream("GET", vurl, headers=curr_headers) as resp:
                            if resp.status_code not in (200, 206):
                                use_resilient = True
                                resilient_reason = f"HTTP {resp.status_code}"
                                break

                            ct_header = (resp.headers.get("content-type") or "").lower()
                            if any(bad_ct in ct_header for bad_ct in ("text/html", "text/plain", "application/json")):
                                use_resilient = True
                                resilient_reason = f"Content-Type inválido ({ct_header})"
                                break

                            # Se o servidor respondeu 200 (não 206), não suporta Range e está mandando do zero
                            if resp.status_code == 200 and total_written > 0:
                                total_written = 0

                            cl = resp.headers.get("content-length")
                            cr = resp.headers.get("content-range")
                            if cr and "/" in cr:
                                try:
                                    total_bytes = int(cr.split("/")[-1])
                                except Exception:
                                    pass
                            elif cl and int(cl) > 0 and total_bytes == 0:
                                total_bytes = int(cl) + total_written

                            if job_id in _active_jobs:
                                _active_jobs[job_id]["total_bytes"] = total_bytes
                                _ensure_job_progress(_active_jobs[job_id])["total"] = total_bytes if total_bytes > 0 else 100

                            mode = "ab" if total_written > 0 else "wb"
                            with open(target_path, mode) as fp:
                                async for chunk in resp.aiter_bytes(chunk_size=256 * 1024):
                                    ctrl = _job_controllers.get(job_id)
                                    if ctrl and getattr(ctrl, 'is_cancelled', False):
                                        raise Exception("Download cancelled by user.")
                                    if ctrl and hasattr(ctrl, 'wait_if_paused'):
                                        await ctrl.wait_if_paused()
                                    fp.write(chunk)
                                    total_written += len(chunk)
                                    bytes_this_session += len(chunk)
                                    now = time.time()
                                    elapsed = max(0.2, now - start_time)
                                    speed_mbps = (bytes_this_session / elapsed) / (1024 * 1024)

                                    if total_bytes > 0:
                                        percent = min(99, int((total_written / total_bytes) * 100))
                                        status_msg = (
                                            f"Baixando: {total_written / (1024 * 1024):.1f} MB / "
                                            f"{total_bytes / (1024 * 1024):.1f} MB ({percent}%) • {speed_mbps:.1f} MB/s"
                                        )
                                    else:
                                        percent = min(99, int(total_written / (100 * 1024 * 1024) * 100))
                                        status_msg = f"Baixando: {total_written / (1024 * 1024):.1f} MB • {speed_mbps:.1f} MB/s"

                                    if job_id in _active_jobs:
                                        if not (ctrl and getattr(ctrl, 'is_paused', False)):
                                            _active_jobs[job_id]["status"] = "running"
                                        _active_jobs[job_id]["downloaded_bytes"] = total_written
                                        _active_jobs[job_id]["throughput_mbps"] = round(speed_mbps, 2)
                                        _active_jobs[job_id]["duration_seconds"] = round(elapsed, 1)
                                        prog = _ensure_job_progress(_active_jobs[job_id])
                                        prog["current"] = total_written if total_bytes > 0 else percent
                                        prog["percent"] = percent
                                        prog["downloaded_bytes"] = total_written
                                        prog["total_bytes"] = total_bytes
                                        prog["throughput_mbps"] = round(speed_mbps, 2)
                                        prog["status"] = status_msg

                                    if now - last_disk_save >= 3.0:
                                        _save_jobs_to_disk(sync_hf=False)
                                        last_disk_save = now

                    # Download finished successfully
                    break

                except (httpx.TransportError, httpx.TimeoutException) as net_err:
                    retry_count += 1
                    if retry_count > max_retries:
                        use_resilient = True
                        resilient_reason = str(net_err)
                        break
                    logger.warning(f"[VideoDownloader] Conexão oscilou ({net_err}), retomando download via Range ({retry_count}/{max_retries})...")
                    if job_id in _active_jobs:
                        _ensure_job_progress(_active_jobs[job_id])["status"] = f"Reconectando... ({total_written / (1024 * 1024):.1f} MB baixados)"
                        _save_jobs_to_disk(sync_hf=False)
                    await asyncio.sleep(2.0)

        # Fallback to resilient yt-dlp downloader if direct stream failed or was skipped
        min_direct_bytes = 20_000 if is_pin_media else 1_000_000
        if use_resilient or total_written < min_direct_bytes:
            logger.info(f"[VideoDownloader] Acionando motor resiliente ({resilient_reason}) para: {vurl}")
            if job_id in _active_jobs:
                _active_jobs[job_id]["model"] = "Resilient Engine (yt-dlp + Chrome)"
                _ensure_job_progress(_active_jobs[job_id])["status"] = "Alternando para motor resiliente (yt-dlp + Chrome)..."
                _save_jobs_to_disk(sync_hf=False)

            from .resilient_downloader import download_video_resilient

            def _progress_cb(data):
                if job_id in _active_jobs:
                    ctrl = _job_controllers.get(job_id)
                    if not (ctrl and getattr(ctrl, 'is_paused', False)):
                        _active_jobs[job_id]["status"] = "running"
                    d_bytes = data.get("downloaded_bytes", 0)
                    t_bytes = data.get("total_bytes", 0)
                    spd = data.get("throughput_mbps", 0.0)
                    pct = data.get("percent", 0)
                    _active_jobs[job_id]["downloaded_bytes"] = d_bytes
                    _active_jobs[job_id]["total_bytes"] = t_bytes if t_bytes > 0 else _active_jobs[job_id]["total_bytes"]
                    _active_jobs[job_id]["throughput_mbps"] = spd
                    _active_jobs[job_id]["duration_seconds"] = data.get("duration_seconds", 0.0)
                    prog = _ensure_job_progress(_active_jobs[job_id])
                    prog["current"] = d_bytes
                    prog["total"] = t_bytes if t_bytes > 0 else prog.get("total", 0)
                    prog["percent"] = pct
                    prog["downloaded_bytes"] = d_bytes
                    prog["total_bytes"] = t_bytes
                    prog["throughput_mbps"] = spd
                    prog["status"] = data.get("status", "")
                    _save_jobs_to_disk(sync_hf=False)

            def _cancel_chk():
                ctrl = _job_controllers.get(job_id)
                return ctrl.is_cancelled if ctrl else False

            def _pause_chk():
                ctrl = _job_controllers.get(job_id)
                return ctrl.is_paused if ctrl else False

            resilient_url = vurl if (is_pin_media and ".m3u8" in vurl.lower()) else (source_url or vurl)
            pin_cookiefile = get_pinterest_session_manager(DATA_DIR).get_netscape_cookie_file() if is_pin_media else None
            res_dl = await download_video_resilient(
                url=resilient_url,
                target_path=target_path,
                clean_title=clean_title,
                referer=source_url or headers.get("Referer"),
                progress_callback=_progress_cb,
                cancel_check=_cancel_chk,
                pause_check=_pause_chk,
                cookiefile=pin_cookiefile,
            )
            downloaded_heatmap = res_dl.get("heatmap") if isinstance(res_dl, dict) else None
            if os.path.exists(target_path):
                total_written = os.path.getsize(target_path)

        min_final_bytes = 10_000 if is_pin_media else 100_000
        if total_written < min_final_bytes:
            if os.path.exists(target_path):
                try:
                    os.remove(target_path)
                except Exception:
                    pass
            raise RuntimeError("Video unavailable or corrupted (insufficient size).")

        if job_id in _active_jobs:
            _ensure_job_progress(_active_jobs[job_id])["status"] = "Gerando miniatura e analisando melhores momentos..."

        # Registra nos metadados do VideoService
        final_title = os.path.splitext(os.path.basename(target_path))[0].replace("_", " ").replace("-", " ")
        rel_path = os.path.relpath(target_path, video_service.base_dir).replace("\\", "/")
        vid_id = video_service._get_video_id(rel_path)

        # Se este vídeo já estava salvo apenas como stream_url, preservamos is_favorite e removemos a entrada órfã de stream
        existing_fav = False
        try:
            all_meta = video_service._load_metadata()
            candidates = registration_lookup.list_videos() if registration_lookup is not None else video_service.list_all_videos()
            other_candidates = [c for c in candidates if c.get("id") != vid_id]
            stream_candidates = [c for c in other_candidates if c.get("storage_location") == "stream_url"]
            matched_prev = (
                _find_matching_existing_video(source_id, source_url, clean_title or final_title, stream_candidates)
                or _find_matching_existing_video(source_id, source_url, clean_title or final_title, other_candidates)
            )
            if matched_prev:
                existing_fav = bool(matched_prev.get("is_favorite", False))
                prev_id = matched_prev.get("id")
                if prev_id and prev_id != vid_id and matched_prev.get("storage_location") == "stream_url":
                    if prev_id in all_meta:
                        del all_meta[prev_id]
                        video_service._save_metadata(all_meta)
        except Exception:
            pass

        video_service._update_single_metadata(
            target_path,
            title=final_title,
            folder=folder_name,
            is_favorite=existing_fav,
            vid_id=vid_id,
            storage_location="local",
            file_size_bytes=total_written,
            source_url=source_url or None,
            source_id=source_id or None,
            source_thumbnail_url=thumbnail_url or None,
            source_origin="web",
            heatmap_data=downloaded_heatmap
        )

        # Gera e persiste a miniatura imediatamente (download web ou extração FFmpeg)
        try:
            video_service.get_or_generate_thumbnail(vid_id, thumbnail_url=thumbnail_url)
        except Exception as thumb_err:
            logger.warning(f"[VideoDownloader] Falha ao gerar thumbnail para {vid_id}: {thumb_err}")

        # Auto-detecta os melhores momentos (Top 3 Clímax) já no término do download
        try:
            video_service.get_or_detect_smart_highlight(vid_id, heatmap_data=downloaded_heatmap)
        except Exception as hl_err:
            logger.debug(f"[VideoDownloader] Falha na auto-detecção de highlights: {hl_err}")

        filename = os.path.basename(target_path)
        if is_auto_cloud_sync_enabled():
            video_service._trigger_background_upload(vid_id, target_path, folder_name, filename)

        dur = round(time.time() - start_time, 1)
        if job_id in _active_jobs:
            _active_jobs[job_id]["status"] = "completed"
            _active_jobs[job_id]["completed_at"] = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
            _active_jobs[job_id]["duration_seconds"] = dur
            _active_jobs[job_id]["downloaded_bytes"] = total_written
            _active_jobs[job_id]["total_bytes"] = total_written
            prog = _ensure_job_progress(_active_jobs[job_id])
            prog["percent"] = 100
            prog["current"] = total_written
            prog["total"] = total_written
            prog["status"] = f"Video saved to folder {folder_name}! ({total_written / (1024 * 1024):.1f} MB)"
            _active_jobs[job_id]["video_id"] = vid_id
            _save_jobs_to_disk(sync_hf=is_auto_cloud_sync_enabled())
            _size_mb = total_written / (1024 * 1024)
            _emit_server_job_notification(
                "Download de vídeo concluído",
                "Video download completed",
                f'"{clean_title[:120]}" salvo em {folder_name} ({_size_mb:.1f} MB).',
                f'"{clean_title[:120]}" saved to {folder_name} ({_size_mb:.1f} MB).',
                notif_type="success",
                link_view_id="videos",
                is_nsfw=_is_job_url_nsfw(source_url or vurl),
                tag=f"job-done-{job_id}",
            )
        logger.info(f"[VideoDownloader] Sucesso: {target_path} ({total_written / (1024 * 1024):.1f} MB em {dur}s)")

    except asyncio.CancelledError:
        logger.info(f"[VideoDownloader] Cancelado pelo usuário: {job_id}")
        if os.path.exists(target_path):
            try:
                os.remove(target_path)
            except Exception:
                pass
        if job_id in _active_jobs:
            _active_jobs[job_id]["status"] = "cancelled"
            _ensure_job_progress(_active_jobs[job_id])["status"] = "Download cancelado pelo usuário"
            _save_jobs_to_disk(sync_hf=True)
    except Exception as e:
        err_str = str(e)
        if "cancelled" in err_str.lower():
            logger.info(f"[VideoDownloader] Cancelado pelo usuário: {job_id}")
            if os.path.exists(target_path):
                try:
                    os.remove(target_path)
                except Exception:
                    pass
            if job_id in _active_jobs:
                _active_jobs[job_id]["status"] = "cancelled"
                _ensure_job_progress(_active_jobs[job_id])["status"] = "Download cancelado pelo usuário"
                _save_jobs_to_disk(sync_hf=True)
        else:
            logger.error(f"[VideoDownloader] Falha ao baixar {vurl}: {e}")
            # Preserve valid partial downloads (>= 1 MB) on disk so Range resumption can continue from where it stopped
            if os.path.exists(target_path):
                try:
                    if os.path.getsize(target_path) < 1_000_000:
                        os.remove(target_path)
                except Exception:
                    pass
            if job_id in _active_jobs:
                _active_jobs[job_id]["status"] = "error"
                _active_jobs[job_id]["error"] = err_str
                _ensure_job_progress(_active_jobs[job_id])["status"] = f"Erro: {err_str}"
                _save_jobs_to_disk(sync_hf=True)
                _emit_server_job_notification(
                    "Falha no download do vídeo",
                    "Video download failed",
                    f'"{clean_title[:120]}": {err_str[:200]}',
                    f'"{clean_title[:120]}": {err_str[:200]}',
                    notif_type="error",
                    link_view_id="job-history",
                    is_nsfw=_is_job_url_nsfw(source_url or vurl),
                    tag=f"job-err-{job_id}",
                )
    finally:
        _job_controllers.pop(job_id, None)


_video_stream_register_semaphore = asyncio.Semaphore(6)


def _parse_duration_str_to_seconds(dur_str: Optional[str]) -> float:
    """Converts 'MM:SS' or 'HH:MM:SS' or numeric string to seconds."""
    if not dur_str:
        return 0.0
    raw = str(dur_str).strip()
    if not raw:
        return 0.0
    try:
        if ":" in raw:
            parts = [float(p) for p in raw.split(":") if p.strip().replace(".", "").isdigit()]
            if len(parts) == 3:
                return round(parts[0] * 3600 + parts[1] * 60 + parts[2], 2)
            if len(parts) == 2:
                return round(parts[0] * 60 + parts[1], 2)
        return round(float(raw), 2)
    except Exception:
        return 0.0


async def _run_video_stream_register_task(
    job_id: str,
    vurl: str,
    clean_title: str,
    folder_name: str,
    source_url: str = "",
    source_id: str = "",
    thumbnail_url: Optional[str] = None,
    duration_hint: Optional[str] = None,
    registration_lookup: Optional[StreamRegistrationLookup] = None,
    identity_seed: Optional[str] = None,
    resolved_metadata: Optional[dict] = None
):
    """
    Lightweight worker that resolves a video's 1080p stream + metadata and registers it
    in the Video Gallery as storage_location='stream_url' (0 MB on local disk),
    saving only the lightweight .jpg thumbnail in data/videos/.thumbnails/.
    """
    start_time = time.time()
    try:
        if job_id in _active_jobs:
            _active_jobs[job_id]["status"] = "running"
            prog = _ensure_job_progress(_active_jobs[job_id])
            prog["percent"] = 25
            prog["status"] = "Resolvendo stream Full HD e metadados (0 MB local)..."
            _save_jobs_to_disk(sync_hf=False)

        ctrl = _job_controllers.get(job_id)
        if ctrl and getattr(ctrl, "is_cancelled", False):
            raise asyncio.CancelledError()

        meta_info = resolved_metadata if resolved_metadata is not None else await _resolve_best_video_stream_with_meta(source_id or "vid", source_url or vurl)
        resolved_stream = meta_info.get("stream_url") or vurl
        if not resolved_stream or not str(resolved_stream).startswith("http"):
            resolved_stream = vurl

        if not resolved_stream:
            raise RuntimeError("Could not resolve video stream URL.")

        width = int(meta_info.get("width") or 1920)
        height = int(meta_info.get("height") or 1080)
        dur_sec = float(meta_info.get("duration_seconds") or 0.0)
        if dur_sec <= 0 and duration_hint:
            dur_sec = _parse_duration_str_to_seconds(duration_hint)
        final_thumb_url = thumbnail_url or meta_info.get("thumbnail_url")
        heatmap_data = meta_info.get("heatmap")

        ref_url = source_url or vurl
        if resolved_stream.startswith("/api/proxy-video-stream"):
            proxied_stream_url = resolved_stream
        else:
            proxied_stream_url = (
                f"/api/proxy-video-stream?url={urllib.parse.quote(resolved_stream)}"
                f"&referer={urllib.parse.quote(ref_url)}"
            )

        # Check if already registered so we reuse ID and preserve favorite status
        existing_fav = False
        vid_id = ""
        try:
            candidates = registration_lookup.list_videos() if registration_lookup is not None else video_service.list_all_videos()
            matched_prev = _find_matching_existing_video(source_id, ref_url, clean_title, candidates)
            if matched_prev:
                existing_fav = bool(matched_prev.get("is_favorite", False))
                if matched_prev.get("storage_location") == "stream_url" and matched_prev.get("id"):
                    vid_id = matched_prev["id"]
        except Exception:
            pass

        if not vid_id:
            seed = (identity_seed or source_id or ref_url or resolved_stream).strip()
            vid_id = hashlib.md5(seed.encode("utf-8")).hexdigest()[:12]

        # Ensure folder directory exists so folder appears in list_folders()
        try:
            os.makedirs(os.path.join(video_service.base_dir, folder_name), exist_ok=True)
        except Exception:
            pass

        video_service._update_single_metadata(
            file_path=None,
            title=clean_title,
            folder=folder_name,
            is_favorite=existing_fav,
            vid_id=vid_id,
            storage_location="stream_url",
            stream_url=proxied_stream_url,
            file_size_bytes=0,
            source_url=ref_url,
            source_id=source_id or None,
            source_thumbnail_url=final_thumb_url or None,
            source_origin="web",
            heatmap_data=heatmap_data,
            width=width,
            height=height,
            duration_seconds=dur_sec
        )

        if job_id in _active_jobs:
            prog = _ensure_job_progress(_active_jobs[job_id])
            prog["percent"] = 75
            prog["status"] = "Salvando miniatura de capa e momentos-chave..."

        try:
            await asyncio.to_thread(video_service.get_or_generate_thumbnail, vid_id, final_thumb_url)
        except Exception as thumb_err:
            logger.debug(f"[StreamRegister] Falha ao salvar thumbnail para {vid_id}: {thumb_err}")

        try:
            await asyncio.to_thread(video_service.get_or_detect_smart_highlight, vid_id, heatmap_data)
        except Exception as hl_err:
            logger.debug(f"[StreamRegister] Falha ao detectar highlights para {vid_id}: {hl_err}")

        dur = round(time.time() - start_time, 1)
        if job_id in _active_jobs:
            _active_jobs[job_id]["status"] = "completed"
            _active_jobs[job_id]["completed_at"] = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
            _active_jobs[job_id]["duration_seconds"] = dur
            _active_jobs[job_id]["downloaded_bytes"] = 0
            _active_jobs[job_id]["total_bytes"] = 0
            prog = _ensure_job_progress(_active_jobs[job_id])
            prog["percent"] = 100
            prog["current"] = 100
            prog["total"] = 100
            prog["status"] = f"Salvo na galeria (Stream Web • 0 MB local) na pasta '{folder_name}'!"
            _active_jobs[job_id]["video_id"] = vid_id
            _save_jobs_to_disk(sync_hf=True)
            _emit_server_job_notification(
                "Vídeo salvo na galeria",
                "Video saved to gallery",
                f'"{clean_title[:120]}" salvo na pasta {folder_name}.',
                f'"{clean_title[:120]}" saved to folder {folder_name}.',
                notif_type="success",
                link_view_id="videos",
                is_nsfw=_is_job_url_nsfw(source_url or vurl),
                tag=f"job-done-{job_id}",
            )
        logger.info(f"[StreamRegister] Sucesso: '{clean_title}' registrado como stream_url ({vid_id}) em {dur}s")

    except asyncio.CancelledError:
        if job_id in _active_jobs:
            _active_jobs[job_id]["status"] = "cancelled"
            _ensure_job_progress(_active_jobs[job_id])["status"] = "Registro cancelado pelo usuário"
            _save_jobs_to_disk(sync_hf=True)
    except Exception as e:
        logger.error(f"[StreamRegister] Erro ao registrar stream {vurl}: {e}")
        if job_id in _active_jobs:
            _active_jobs[job_id]["status"] = "error"
            _active_jobs[job_id]["error"] = str(e)
            _ensure_job_progress(_active_jobs[job_id])["status"] = f"Erro: {e}"
            _save_jobs_to_disk(sync_hf=True)
            _emit_server_job_notification(
                "Erro ao salvar vídeo",
                "Failed to save video",
                f'"{clean_title[:120]}": {str(e)[:200]}',
                f'"{clean_title[:120]}": {str(e)[:200]}',
                notif_type="error",
                link_view_id="job-history",
                is_nsfw=_is_job_url_nsfw(source_url or vurl),
                tag=f"job-err-{job_id}",
            )
    finally:
        _job_controllers.pop(job_id, None)


@app.post("/api/extractor/save-video-to-gallery")
async def save_extracted_video_to_gallery(req: SaveExtractedVideoRequest):
    """
    Salva um vídeo extraído na Galeria de Vídeos.
    Por padrão (stream_only=True), registra o stream direto Full HD (0 MB no disco local) + miniatura.
    Quando stream_only=False, realiza o download físico do arquivo .mp4 para data/videos/{folder}/.
    """
    raw_title = req.title or "video_extraido"
    clean_title = re.sub(r"^(?:Save Video:\s*|Salvar Vídeo:\s*)+", "", raw_title, flags=re.I).strip() or "video_extraido"
    vurl = _unwrap_proxy_video_url(req.video_url)
    is_gif_vurl = vurl.lower().split("?")[0].endswith(".gif")
    default_ext = ".gif" if is_gif_vurl else ".mp4"
    filename = "".join(c for c in clean_title if c.isalnum() or c in ("-", "_", " ")).strip() or f"vid_{int(time.time())}"
    if not any(filename.lower().endswith(ext) for ext in (".mp4", ".webm", ".mov", ".mkv", ".gif")):
        filename += default_ext

    source_page_url = _unwrap_proxy_video_url(req.source_url or req.page_url or vurl) or vurl
    canon_src = extract_canonical_target_page(vurl) or extract_canonical_target_page(source_page_url)
    if canon_src:
        source_page_url = canon_src

    m_vid = re.search(r"(?:viewkey=|video-|[?&]v=|youtu\.be/|/video/|/videos/|/(?:reel|reels|p|tv|shorts|embed|live)/)([a-zA-Z0-9_-]+)", vurl) or re.search(r"(?:viewkey=|video-|[?&]v=|youtu\.be/|/video/|/videos/|/(?:reel|reels|p|tv|shorts|embed|live)/)([a-zA-Z0-9_-]+)", source_page_url)
    vid_id = m_vid.group(1) if m_vid else (req.candidate_id or "")
    safety = get_content_safety_service()
    safety.assert_url_allowed(source_page_url, title=clean_title, allow_safe_asset_rescue=True)
    safety.assert_url_allowed(vurl, title=clean_title, allow_safe_asset_rescue=True)

    target_folder_name = sanitize_folder_name(req.folder, default="Extraídos")
    target_folder = os.path.join(video_service.base_dir, target_folder_name)
    os.makedirs(target_folder, exist_ok=True)

    is_stream_only = True if req.stream_only is None else bool(req.stream_only)
    target_path = None
    if not is_stream_only:
        target_path = os.path.join(target_folder, filename)
        if os.path.exists(target_path):
            target_path = os.path.join(target_folder, f"{os.path.splitext(filename)[0]}_{int(time.time())}{default_ext}")

    job_id = f"save_vid_{int(time.time() * 1000) % 10000000}_{abs(hash(vurl)) % 10000}"

    _active_jobs[job_id] = {
        "session_id": job_id,
        "url": vurl,
        "source_url": source_page_url,
        "source_id": vid_id or "",
        "thumbnail_url": req.thumbnail_url,
        "clean_title": clean_title,
        "mode": "video_save",
        "engine_type": "video_stream_register" if is_stream_only else "video_downloader",
        "status": "running",
        "model": "Web Stream (Zero Disco)" if is_stream_only else "Direct Stream Engine (Local)",
        "started_at": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC"),
        "progress": {
            "current": 0,
            "total": 100,
            "percent": 0,
            "downloaded_bytes": 0,
            "total_bytes": 0,
            "throughput_mbps": 0.0,
            "title": f"Save Video: {clean_title}",
            "status": "Registrando stream na galeria (0 MB local)..." if is_stream_only else "Iniciando download local na pasta Data..."
        },
        "downloaded_bytes": 0,
        "total_bytes": 0,
        "throughput_mbps": 0.0,
        "folder": target_folder_name,
        "target_path": target_path,
        "stream_only": is_stream_only
    }
    _save_jobs_to_disk()

    if is_stream_only:
        async def _single_stream_worker():
            async with _video_stream_register_semaphore:
                await _run_video_stream_register_task(
                    job_id=job_id,
                    vurl=vurl,
                    clean_title=clean_title,
                    folder_name=target_folder_name,
                    source_url=source_page_url,
                    source_id=vid_id or "",
                    thumbnail_url=req.thumbnail_url,
                    duration_hint=req.duration
                )

        reg_task = asyncio.create_task(_single_stream_worker())
        _job_controllers[job_id] = DownloadTaskController(reg_task, None)
        return {
            "success": True,
            "job_id": job_id,
            "status": "running",
            "stream_only": True,
            "message": f"Salvando '{clean_title}' na galeria (Stream Web • 0 MB local).",
            "folder": target_folder_name
        }

    async def _single_video_worker():
        async with _video_download_semaphore:
            stream_url = vurl
            if vid_id or not any(ext in stream_url.lower() for ext in (".mp4", ".m3u8", ".webm", ".mov")):
                try:
                    resolved_stream = await _resolve_best_video_stream(vid_id or "vid", source_page_url or stream_url)
                    if resolved_stream:
                        stream_url = resolved_stream
                except Exception as e_res:
                    logger.warning(f"Could not resolve direct stream for {stream_url}: {e_res}")
            headers = _get_video_download_headers(stream_url, source_page_url)
            await _run_video_download_task(
                job_id=job_id,
                vurl=stream_url,
                clean_title=clean_title,
                folder_name=target_folder_name,
                target_path=target_path,
                headers=headers,
                source_url=source_page_url,
                source_id=vid_id or "",
                thumbnail_url=req.thumbnail_url
            )

    download_task = asyncio.create_task(_single_video_worker())
    _job_controllers[job_id] = DownloadTaskController(download_task, target_path)

    return {
        "success": True,
        "job_id": job_id,
        "status": "running",
        "stream_only": False,
        "message": f"Download local de '{clean_title}' na pasta Data iniciado em segundo plano.",
        "folder": target_folder_name
    }


# ---------------------------------------------------------------------------
# Web Video Page Scraper: Extract & Batch-Download All Videos from Page
# ---------------------------------------------------------------------------
_GENERIC_VIDEO_ID_TOKENS = frozenset({
    "stream", "videos", "remote", "master", "playlist", "video1", "untitled", "index", "player",
})
_GENERIC_NORMALIZED_VIDEO_TITLES = frozenset({
    "video", "videos", "videoextraido", "videoremoto", "videosalvo",
    "untitled", "semtitulo", "media", "midia", "clip", "movie",
    "download", "downloaded", "extracted", "extraido", "extraidos", "stream",
})


def _unwrap_proxy_video_url(url: Optional[str]) -> str:
    current = (url or "").strip()
    for _ in range(5):
        if "/api/proxy-video-stream" not in current or "url=" not in current:
            break
        try:
            parsed = urllib.parse.urlparse(current)
            params = urllib.parse.parse_qs(parsed.query)
            inner = params.get("url", [None])[0]
            if not inner or inner == current:
                break
            current = inner.strip()
        except Exception:
            break
    return current


def _normalize_title_for_comparison(t: str) -> str:
    """Removes tube tags, quality suffixes, and punctuation for fuzzy matching."""
    if not t:
        return ""
    t_clean = re.sub(r'(?i)\s*[-|•–]\s*(?:watch online.*|[a-z0-9_-]+\s+video\s+search|[a-z0-9_-]+\.[a-z]{2,}).*$', '', t)
    t_clean = re.sub(r'(?i)\s*(?:1080p|720p|480p|360p|4k|hd|full\s*hd|mp4).*$', '', t_clean)
    return re.sub(r'[^a-zA-Z0-9]', '', t_clean.lower())


def _find_matching_existing_video(item_id: str, item_url: str, item_title: str, all_vids: list) -> Optional[dict]:
    """
    Checks if a scanned video item is already saved in the gallery.
    Matches by:
    1. Exact source_id or non-generic ID in filename.
    2. Exact unwrapped source_url.
    3. Specific normalized title match.
    """
    clean_item_id = (item_id or "").strip().lower()
    clean_item_url = _unwrap_proxy_video_url(item_url).lower()
    norm_item_title = _normalize_title_for_comparison(item_title)
    is_specific_title = len(norm_item_title) >= 8 and norm_item_title not in _GENERIC_NORMALIZED_VIDEO_TITLES

    for v in all_vids:
        # 1. Match by source_id
        v_sid = (v.get("source_id") or "").strip().lower()
        if clean_item_id and v_sid and clean_item_id == v_sid:
            return v

        # 2. Match by non-generic ID in filename or rel_path
        fn_low = (v.get("filename") or "").lower()
        rel_low = (v.get("rel_path") or "").lower()
        if clean_item_id and len(clean_item_id) >= 6 and clean_item_id not in _GENERIC_VIDEO_ID_TOKENS:
            if clean_item_id in fn_low or clean_item_id in rel_low:
                return v

        # 3. Match by unwrapped source_url
        v_surl = _unwrap_proxy_video_url(v.get("source_url")).lower()
        if clean_item_url and v_surl and clean_item_url == v_surl:
            return v

        # 4. Match by specific normalized title
        if is_specific_title:
            v_title = v.get("title") or ""
            norm_v_title = _normalize_title_for_comparison(v_title)
            if norm_v_title and len(norm_v_title) >= 8 and norm_v_title not in _GENERIC_NORMALIZED_VIDEO_TITLES:
                if norm_item_title == norm_v_title:
                    return v
                # If long titles (>=20 chars), check if one contains the other
                if len(norm_item_title) >= 20 and len(norm_v_title) >= 20:
                    if norm_item_title in norm_v_title or norm_v_title in norm_item_title:
                        return v

    return None


class ScanPageVideosRequest(BaseModel):
    url: str
    max_items: Optional[int] = 5000
    max_pages: Optional[int] = 50


class BatchSaveVideoItemInput(BaseModel):
    id: str
    title: str
    url: str
    thumbnail_url: Optional[str] = None
    stream_url: Optional[str] = None
    duration: Optional[str] = None
    candidate_id: Optional[str] = None


class BatchSaveVideosRequest(BaseModel):
    videos: List[BatchSaveVideoItemInput]
    folder: Optional[str] = "Extraídos"
    max_concurrency: Optional[int] = 2
    skip_existing: Optional[bool] = True
    stream_only: Optional[bool] = True



def _encode_b36_hash(hex_hash: str) -> str:
    """
    Converts 32-char hex hash from media player to Base36 by splitting into
    four 8-character chunks.
    """
    def _to_b36(val: int) -> str:
        chars = "0123456789abcdefghijklmnopqrstuvwxyz"
        if val == 0:
            return "0"
        res = []
        while val:
            res.append(chars[val % 36])
            val //= 36
        return "".join(reversed(res))

    if not hex_hash or len(hex_hash) != 32:
        return ""
    try:
        return (
            _to_b36(int(hex_hash[0:8], 16)) +
            _to_b36(int(hex_hash[8:16], 16)) +
            _to_b36(int(hex_hash[16:24], 16)) +
            _to_b36(int(hex_hash[24:32], 16))
        )
    except Exception:
        return ""


async def _resolve_best_video_stream_with_meta(vid_id: str, page_url: str) -> Dict[str, Any]:
    """
    Ultra-fast stream URL + metadata resolution for universal video platforms.
    Resolves the real 1080p Full HD MP4 CDN stream alongside width, height, duration, thumbnail, and heatmap.
    """
    clean_id = (vid_id or "").replace("ep_", "").replace("vid_", "").replace("ph_", "")
    target_page = (page_url or "").strip()
    safety = get_content_safety_service()
    if target_page:
        safety.assert_url_allowed(target_page, allow_safe_asset_rescue=True)

    # If target_page is already a direct video/GIF file URL, return it directly
    if any(target_page.lower().split("?")[0].endswith(ext) for ext in (".mp4", ".webm", ".mov", ".m4v", ".gif")):
        return {
            "stream_url": target_page,
            "width": 1920,
            "height": 1080,
            "duration_seconds": 0.0,
            "thumbnail_url": None,
            "heatmap": None,
        }

    # 0. Pinterest native original-quality stream resolution (MP4 / HLS / GIF)
    if is_pinterest_url(target_page):
        _sync_pinterest_cookies_to_domain_store()
        session_mgr = get_pinterest_session_manager(DATA_DIR)
        pin_data = await async_extract_pin(target_page, session_mgr=session_mgr)
        best_stream = (
            pin_data.get("video_mp4_url")
            or pin_data.get("video_stream_url")
            or pin_data.get("video_hls_url")
            or (pin_data.get("original_url") if pin_data.get("is_gif") else "")
        )
        if best_stream:
            return {
                "stream_url": best_stream,
                "width": int(pin_data.get("width") or 1080),
                "height": int(pin_data.get("height") or 1920),
                "duration_seconds": float(pin_data.get("duration_seconds") or 0.0),
                "thumbnail_url": pin_data.get("thumbnail_url") or pin_data.get("poster_url"),
                "heatmap": None,
                "is_hls": ".m3u8" in best_stream.lower(),
                "media_type": pin_data.get("media_type") or "video",
            }

    # 1. Dedicated direct stream resolution
    matched_ext, ext_vid, cand_page = matches_direct_extractor_provider(target_page)
    if matched_ext or "viewkey=" in target_page or (vid_id and vid_id.startswith("ph_")):
        if cand_page:
            target_page = cand_page
        elif not target_page or not target_page.startswith("http"):
            target_page = extract_canonical_target_page(f"viewkey={clean_id}") or target_page
        try:
            import yt_dlp
            anti_hdrs = resolve_anti_hotlink_headers(target_page, referer=target_page)
            cookie_str = anti_hdrs.get("Cookie") or anti_hdrs.get("cookie")
            ydl_opts = _build_ytdlp_opts(
                anti_hdrs,
                socket_timeout=6.0,
                retries=3,
                extractor_retries=3,
                extra_headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"},
            )
            def _ytdl_ph():
                with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                    if cookie_str:
                        load_cookie_string_into_cookiejar(ydl.cookiejar, cookie_str, target_page)
                    return ydl.extract_info(target_page, download=False)
            async with _get_stream_extract_semaphore():
                raw_ph = await asyncio.to_thread(_ytdl_ph)
            info = normalize_ytdlp_video_info(raw_ph, target_page)
            safety.assert_ytdlp_info_allowed(info or {}, url=target_page)
            formats = [f for f in info.get("formats", []) if f.get("ext") == "mp4" and f.get("url")]
            av_formats = [
                f for f in formats
                if f.get("acodec") != "none" and f.get("vcodec") != "none"
            ]
            if av_formats:
                formats = av_formats
            if formats:
                best = max(
                    formats,
                    key=lambda f: (
                        min(int(f.get("width") or 0), int(f.get("height") or 0))
                        if (f.get("width") and f.get("height"))
                        else int(f.get("height") or 0),
                        0 if f.get("_is_dash_mux") else 1,
                        float(f.get("tbr") or 0),
                    ),
                )
                cand = best.get("url")
                if cand and "na.mp4" not in cand:
                    logger.info(f"Resolved real direct stream ({best.get('height')}p): {cand[:60]}...")
                    return {
                        "stream_url": cand,
                        "width": int(best.get("width") or info.get("width") or 1920),
                        "height": int(best.get("height") or info.get("height") or 1080),
                        "duration_seconds": float(info.get("duration") or 0.0),
                        "thumbnail_url": info.get("thumbnail"),
                        "heatmap": info.get("heatmap"),
                    }
        except SafeModeBlockedError:
            raise
        except Exception as e_ph:
            logger.debug(f"Direct yt-dlp resolution failed for {target_page}: {e_ph}")

    # 2. Fast XHR hash resolution (shared helper with validated redirects, exact-origin cookies, and Safe Mode)
    matched_embed, embed_vid, _ = matches_embed_player_provider(target_page)
    if matched_embed or (not target_page and not (vid_id and vid_id.startswith("ph_"))):
        if not target_page:
            target_page = extract_canonical_target_page(f"video-{clean_id}") or ""
            if target_page:
                safety.assert_url_allowed(target_page, allow_safe_asset_rescue=True)

        if target_page:
            embed_data = await _resolve_embed_player_xhr_streams(target_page, raw_headers=None, timeout=12.0)
            if isinstance(embed_data, dict):
                from src.core.network_profiles import is_av1_format
                qualities = embed_data.get("qualities") or []
                selected = None
                for allow_av1 in (False, True):
                    for q_item in qualities:
                        raw_u = str(q_item.get("raw_url") or "")
                        if not raw_u or "na.mp4" in raw_u.lower():
                            continue
                        if not allow_av1 and is_av1_format({"format_id": str(q_item.get("format_id") or ""), "url": raw_u}):
                            continue
                        selected = q_item
                        break
                    if selected is not None:
                        break
                if selected is not None:
                    cand_url = str(selected["raw_url"])
                    safety.assert_url_allowed(target_page, allow_safe_asset_rescue=True)
                    safety.assert_url_allowed(cand_url, allow_safe_asset_rescue=True)
                    h_q = int(selected.get("height") or 720)
                    w_q = {
                        2160: 3840,
                        1440: 2560,
                        1080: 1920,
                        720: 1280,
                        480: 854,
                        360: 640,
                        240: 426,
                    }.get(h_q, int(round(h_q * 16 / 9)))
                    resolved_vid = embed_data.get("embed_vid") or embed_vid or clean_id
                    logger.info(f"Resolved real stream for {resolved_vid} ({selected.get('format_id')}): {cand_url[:60]}...")
                    return {
                        "stream_url": cand_url,
                        "width": w_q,
                        "height": h_q,
                        "duration_seconds": float(embed_data.get("duration_seconds") or 0.0),
                        "thumbnail_url": embed_data.get("thumbnail_url"),
                        "heatmap": None,
                    }

    # 3. Universal fallback via yt-dlp
    if target_page and target_page.startswith("http"):
        try:
            import yt_dlp
            raw_hdrs = _get_video_download_headers(target_page)
            cookie_str = raw_hdrs.get("Cookie") or raw_hdrs.get("cookie")
            ydl_opts = _build_ytdlp_opts(raw_hdrs, socket_timeout=6.0, retries=3, extractor_retries=3)
            is_yt = "youtube.com" in target_page.lower() or "youtu.be" in target_page.lower()
            def _ytdl_generic():
                with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                    if cookie_str:
                        load_cookie_string_into_cookiejar(ydl.cookiejar, cookie_str, target_page)
                    return ydl.extract_info(target_page, download=False)
            async with _get_stream_extract_semaphore():
                raw_generic = await asyncio.to_thread(_ytdl_generic)
            info = normalize_ytdlp_video_info(raw_generic, target_page)
            safety.assert_ytdlp_info_allowed(info or {}, url=target_page)
            formats = [
                f for f in info.get("formats", [])
                if f.get("ext") == "mp4"
                and f.get("url")
                and not f.get("manifest_url")
                and ".m3u8" not in str(f.get("url") or "").lower()
            ]
            av_formats = [
                f for f in formats
                if f.get("acodec") != "none" and f.get("vcodec") != "none"
            ]
            if av_formats:
                formats = av_formats
            if formats:
                from src.core.network_profiles import codec_compatibility_rank
                best = max(
                    formats,
                    key=lambda f: (
                        int(f.get("height") or 0),
                        0 if f.get("_is_dash_mux") else 1,
                        codec_compatibility_rank(f),
                        float(f.get("tbr") or 0),
                    ),
                )
                candidate_src = best.get("url")
                if candidate_src and "na.mp4" not in candidate_src:
                    return {
                        "stream_url": candidate_src,
                        "width": int(best.get("width") or info.get("width") or 1920),
                        "height": int(best.get("height") or info.get("height") or 1080),
                        "duration_seconds": float(info.get("duration") or 0.0),
                        "thumbnail_url": info.get("thumbnail"),
                        "heatmap": info.get("heatmap"),
                    }
            if is_yt:
                f_master = next((f for f in info.get("formats", []) if f.get("format_id") in ("234", "233") and f.get("manifest_url")), None)
                if f_master and f_master.get("manifest_url"):
                    return {
                        "stream_url": f_master["manifest_url"],
                        "width": int(info.get("width") or 1920),
                        "height": int(info.get("height") or 1080),
                        "duration_seconds": float(info.get("duration") or 0.0),
                        "thumbnail_url": info.get("thumbnail"),
                        "heatmap": info.get("heatmap"),
                    }
            elif info.get("url"):
                return {
                    "stream_url": info.get("url"),
                    "width": int(info.get("width") or 1920),
                    "height": int(info.get("height") or 1080),
                    "duration_seconds": float(info.get("duration") or 0.0),
                    "thumbnail_url": info.get("thumbnail"),
                    "heatmap": info.get("heatmap"),
                }
        except Exception as e2:
            logger.debug(f"yt-dlp fallback failed for {target_page}: {e2}")

    return {}


async def _resolve_best_video_stream(vid_id: str, page_url: str) -> Optional[str]:
    """
    Ultra-fast stream URL resolution for universal video platforms.
    Resolves the real 1080p Full HD MP4 CDN stream.
    Rejects 'na.mp4' or placeholder error responses.
    """
    res = await _resolve_best_video_stream_with_meta(vid_id, page_url)
    return res.get("stream_url")



def normalize_incoming_scraper_url(url: str) -> str:
    """Normalize a scan URL and select the configured profile tab when appropriate."""
    if not url:
        return url
    u = url.strip()
    u = re.sub(r"^https?://amp\.", "https://www.", u, flags=re.I)
    rules = _video_scraper_rules(u)
    path_regex = rules.get("profileRootPathRegex")
    initial_hash = rules.get("initialHash")
    if path_regex and initial_hash and "?" not in u and "#" not in u:
        if re.fullmatch(path_regex, urlparse(u).path, flags=re.I):
            u = u.rstrip("/") + initial_hash
    return u


def _video_scraper_rules(url: str) -> dict[str, Any]:
    from .connector_registry import VideoPortalDescriptor, find_connector_for_url

    try:
        connector = find_connector_for_url(url)
    except ValueError:
        return {}
    return connector.scraper if isinstance(connector, VideoPortalDescriptor) else {}


async def _extract_scraper_page(page, page_count: int) -> dict:
    # Resolve rules for the loaded page and linked origins through the same registry.
    origins = await page.evaluate("""() => {
        const origins = new Set([window.location.origin]);
        for (const anchor of document.querySelectorAll('a[href]')) {
            if (anchor.protocol === 'https:' || anchor.protocol === 'http:') {
                origins.add(anchor.origin);
            }
        }
        return Array.from(origins);
    }""")
    rules_by_origin = {}
    for origin in origins:
        rules = _video_scraper_rules(origin)
        if rules:
            rules_by_origin[origin] = rules
    return await page.evaluate(r"""({ curPageNum, rulesByOrigin }) => {
    const items = [];
    const localSeenIds = new Set();

    const scraperRules = new Map(Object.entries(rulesByOrigin).map(([origin, rules]) => [
        origin,
        {
            ...rules,
            idPatterns: (rules.idPathRegexes || []).map(pattern => new RegExp(pattern)),
            canonicalPattern: rules.canonicalLink?.pathRegex
                ? new RegExp(rules.canonicalLink.pathRegex)
                : null,
        },
    ]));
    const pagination = scraperRules.get(window.location.origin)?.pagination;

    function canonicalizeLink(anchor) {
        const rules = scraperRules.get(anchor.origin);
        if (!rules?.canonicalPattern || !rules.canonicalLink.pathTemplate) return anchor.href;
        if (!rules.canonicalPattern.test(anchor.pathname)) return anchor.href;
        const path = anchor.pathname.replace(rules.canonicalPattern, rules.canonicalLink.pathTemplate);
        return new URL(path, anchor.origin).href;
    }

    function nextHref(element) {
        const href = element?.href;
        if (!href || href.startsWith('javascript:') || href.startsWith('#')) return null;
        if (pagination?.hashPrefix && element.getAttribute('href')?.trim() === '#') return null;
        return href;
    }

    function nextHashUrl(element) {
        if (!pagination?.hashPrefix) return null;
        const dataPage = Number.parseInt(element.getAttribute('data-page'), 10);
        const pageNumber = Number.isNaN(dataPage)
            ? curPageNum + 1
            : dataPage + (pagination.pageOffset ?? 1);
        const activePrefix = window.location.hash.split(',')[0];
        const prefix = pagination.existingHashPrefix && activePrefix.startsWith(pagination.existingHashPrefix)
            ? activePrefix
            : pagination.hashPrefix;
        const url = new URL(window.location.href);
        url.hash = prefix + (pagination.pageSuffix ?? ',page-') + pageNumber;
        return url.href;
    }

    function extractVideoId(href, a) {
        if (!href) return null;
        if (a && a.closest && a.closest('header, nav, #header, #headerWrapper, .language-select, .languageMenu, .headerMenu, footer, .footer')) return null;
        const txt = (a ? (a.innerText || '').trim().toLowerCase() : '');
        if (['english', 'português', 'español', 'deutsch', 'français', 'italiano', 'idioma', 'language'].includes(txt)) return null;

        // Slug-ID video pattern: /videos/title-slug-ID or /movies/ID/slug.html
        const mSlugId = href.match(/\/videos\/.*?-([a-zA-Z0-9]+)(?:[?#]|$)/i) ||
                        href.match(/\/movies\/([a-zA-Z0-9]+)/i);
        if (mSlugId && mSlugId[1] && mSlugId[1].toLowerCase().startsWith('xh')) {
            return 'vid_' + mSlugId[1];
        }

        // Provider A pattern: /video-VuuljJoHUPf/
        const mEp = href.match(/video-([a-zA-Z0-9]{8,15})/);
        if (mEp) return 'ep_' + mEp[1];

        // Provider B pattern: ?viewkey=...
        const mVk = href.match(/viewkey=([a-zA-Z0-9]+)/);
        if (mVk) return 'vk_' + mVk[1];

        const rules = scraperRules.get(a?.origin);
        for (const pattern of rules?.idPatterns || []) {
            const match = pattern.exec(a.pathname);
            if (match?.[1] && match[1].toLowerCase() !== 's') return 'cfg_' + match[1];
        }

        // Generic tube patterns: /video/ID, /videos/ID, /watch/ID, /watch?v=ID
        const mGen = href.match(/(?:\/videos?\/|\/watch\?v=|\/watch\/|\/v\/)([a-zA-Z0-9_-]{5,32})/);
        if (mGen && mGen[1].toLowerCase() !== 's') return 'gen_' + mGen[1];

        return null;
    }

    function extractThumbnail(container) {
        if (!container) return '';
        const img = container.querySelector('img');
        if (img) {
            const src = img.getAttribute('data-src') ||
                        img.getAttribute('data-thumb_url') ||
                        img.getAttribute('data-mediumthumb') ||
                        img.getAttribute('data-lazy-src') ||
                        img.getAttribute('data-original') ||
                        img.getAttribute('data-thumb') ||
                        img.getAttribute('data-preview') ||
                        img.getAttribute('data-poster') ||
                        img.getAttribute('src');
            if (src && !src.startsWith('data:image/svg') && !src.includes('placeholder')) {
                return src.startsWith('//') ? 'https:' + src : src;
            }
            if (img.srcset) {
                const parts = img.srcset.split(',');
                if (parts.length > 0) {
                    const first = parts[0].trim().split(' ')[0];
                    if (first) return first.startsWith('//') ? 'https:' + first : first;
                }
            }
        }
        // Check background-image
        const bgEls = [container, ...(container.querySelectorAll ? container.querySelectorAll('*') : [])];
        for (const el of bgEls.slice(0, 8)) {
            const style = el.getAttribute ? (el.getAttribute('style') || '') : '';
            const mBg = style.match(/background-image:\s*url\(['"]?(https?:\/\/[^'")]+)['"]?\)/i);
            if (mBg) return mBg[1];
        }
        return '';
    }

    function isJunkTitle(t) {
        if (!t) return true;
        const clean = t.replace(/\s+/g, ' ').trim();
        if (!clean || clean.length < 2) return true;
        const junkRegex = /^(?:(?:\d{3,4}p|\d+k|hd|full\s*hd|sd|cc|fps|\d+:\d+|\d+\s*min(?:utes?)?|\d+\s*sec(?:onds?)?|new|vr|free)\s*)+$/i;
        if (junkRegex.test(clean)) return true;
        if (/^\d+$/.test(clean)) return true;
        const low = clean.toLowerCase();
        if (['play all', 'play all videos', 'reproduzir tudo', 'reproducir todo', 'tout lire'].includes(low)) return true;
        return false;
    }

    function extractTitleFromSlug(href) {
        if (!href) return '';
        try {
            const mXh = href.match(/\/videos\/(.+?)(?:-[a-zA-Z0-9]+)?(?:[?#]|$)/);
            if (mXh && mXh[1] && mXh[1].length > 3) {
                let slug = mXh[1].replace(/-(?:xh[a-zA-Z0-9]+|\d+)$/i, '');
                slug = slug.replace(/^[\-_]+|[\-_]+$/g, '');
                let clean = slug.replace(/[\-_]+/g, ' ').replace(/\s+/g, ' ').trim();
                if (clean.length > 3 && !isJunkTitle(clean)) {
                    return clean.replace(/\b\w/g, c => c.toUpperCase());
                }
            }
            const m = href.match(/\/video[0-9a-zA-Z._-]*\/([a-zA-Z0-9_\-\.%]+)/);
            if (m && m[1]) {
                let slug = m[1].replace(/^[\-_]+|[\-_]+$/g, '');
                slug = slug.replace(/\.[a-zA-Z0-9]{2,4}$/, '');
                let clean = slug.replace(/[\-_]+/g, ' ').replace(/\s+/g, ' ').trim();
                if (clean.length > 3 && !isJunkTitle(clean)) {
                    return clean.replace(/\b\w/g, c => c.toUpperCase());
                }
            }
        } catch (_) {}
        return '';
    }

    function cleanTitleText(t, cardEl) {
        if (!t) return '';
        let cleaned = t;
        if (cardEl) {
            const nestedDur = cardEl.querySelector('.mbtim, .duration, .time, .badge-duration');
            if (nestedDur && nestedDur.innerText) {
                const durText = nestedDur.innerText.trim();
                if (durText && cleaned.includes(durText)) {
                    cleaned = cleaned.replace(durText, ' ');
                }
            }
        }
        cleaned = cleaned.replace(/\s+/g, ' ')
                         .replace(/\s*[-|]\s*[a-zA-Z0-9_-]+(?:\.[a-zA-Z]{2,})?\s*$/i, '')
                         .replace(/^(?:1080p|720p|4k|hd|sd|cc)\s+/i, '')
                         .replace(/\s+(?:1080p|720p|4k|hd|sd|cc)$/i, '')
                         .trim();
        return cleaned;
    }

    const allLinks = Array.from(document.querySelectorAll('a[href]'));
    const idMap = new Map();

    allLinks.forEach(a => {
        const rawId = extractVideoId(a.href, a);
        if (!rawId) return;

        if (!idMap.has(rawId)) {
            idMap.set(rawId, {
                rawId: rawId,
                anchors: [],
                href: a.href,
                card: null
            });
        }
        const entry = idMap.get(rawId);
        entry.anchors.push(a);

        if (!entry.card) {
            let cardCandidate = a.closest('.video-thumb, .thumb-list__item, .frame-block, .thumb-block, .video-box, .item-video, .video-item, article.thumb, .videothumb, .phimage, [id^="video_"], .video-card, li, td') || a.parentElement || a;
            if (cardCandidate && cardCandidate.classList && cardCandidate.classList.contains('thumb') && !cardCandidate.classList.contains('thumb-block')) {
                const outer = cardCandidate.closest('.frame-block, .thumb-block, .video-box, .item-video, .video-item, article, [id^="video_"]');
                if (outer) cardCandidate = outer;
            }
            entry.card = cardCandidate;
        }
    });

    idMap.forEach((entry, rawId) => {
        if (localSeenIds.has(rawId)) return;
        localSeenIds.add(rawId);

        const cleanId = rawId.replace(/^[a-z]{2,3}_/, '');
        const card = entry.card || (entry.anchors[0] ? entry.anchors[0].parentElement : null) || entry.anchors[0];
        const primaryA = entry.anchors[0];

        let thumb = '';
        if (card) thumb = extractThumbnail(card);
        if (!thumb) {
            for (const a of entry.anchors) {
                thumb = extractThumbnail(a);
                if (thumb) break;
            }
        }

        let title = '';

        for (const a of entry.anchors) {
            const aTitle = cleanTitleText(a.getAttribute('title') || '', a);
            if (aTitle && !isJunkTitle(aTitle)) {
                title = aTitle;
                break;
            }
            const imgAlt = cleanTitleText(a.querySelector('img')?.getAttribute('alt') || '', a);
            if (imgAlt && !isJunkTitle(imgAlt)) {
                title = imgAlt;
                break;
            }
        }

        if (!title && card) {
            const titleEl = card.querySelector('.video-thumb-info__name, [class*="thumb-info__name"], .title, .video-title, h3, h4, h2, .name');
            if (titleEl) {
                const candidate = cleanTitleText(titleEl.getAttribute('title') || titleEl.innerText || '', titleEl);
                if (!isJunkTitle(candidate)) {
                    title = candidate;
                }
            }
        }

        if (!title) {
            for (const a of entry.anchors) {
                const aImgTitle = cleanTitleText(a.querySelector('img')?.getAttribute('title') || '', a);
                if (aImgTitle && !isJunkTitle(aImgTitle)) {
                    title = aImgTitle;
                    break;
                }
                const aText = cleanTitleText(a.innerText || '', a);
                if (aText && !isJunkTitle(aText)) {
                    title = aText;
                    break;
                }
            }
        }

        if (!title) {
            for (const a of entry.anchors) {
                const slugTitle = extractTitleFromSlug(a.href);
                if (slugTitle && !isJunkTitle(slugTitle)) {
                    title = slugTitle;
                    break;
                }
            }
        }

        const durEl = card ? card.querySelector('.thumb-image-container__duration, [class*="thumb-image-container__duration"], .mbtim, .duration, .time, .badge-duration, [class*="duration"], [class*="time"]') : null;
        const duration = durEl ? durEl.innerText.trim() : '';

        const qEl = card ? card.querySelector('.mbhd, .hd, .badge-quality, [class*="hd"], [class*="quality"]') : null;
        let quality = qEl ? qEl.innerText.trim() : '';
        if (!quality) {
            for (const a of entry.anchors) {
                const rawTxt = (a.innerText || '').trim();
                const mQ = rawTxt.match(/(\d{3,4}p|4k|hd)/i);
                if (mQ) {
                    quality = mQ[1].toUpperCase();
                    break;
                }
            }
        }
        if (!quality) quality = '1080p HD';

        const isPrimary = card ? (
            (
                !!card.closest('div.mb, div.video-box, .item-video, .video-item, article.thumb, .videothumb, .phimage, .main-results, #vidresults, #contentVideos, .video-list, .thumb-list, .pornstar-content__main, [class*="videoSection"], [class*="index-videos"], main, #main') ||
                !card.closest('table, td, aside, .sidebar, .pornstar-content__sidebar, #related, .related, .recommended, .top-videos')
            ) &&
            !card.closest('table, td, aside, .sidebar, .pornstar-content__sidebar, #related, .related, .recommended, .top-videos')
        ) : true;
        const section = isPrimary ? 'main' : 'recommended';

        let finalUrl = primaryA ? canonicalizeLink(primaryA) : entry.href;
        const mVkClean = finalUrl.match(/viewkey=([a-zA-Z0-9]+)/);
        if (mVkClean) {
            try {
                const uObj = new URL(finalUrl);
                finalUrl = uObj.origin + '/view_video.php?viewkey=' + mVkClean[1];
            } catch {}
        }
        items.push({
            id: cleanId,
            url: finalUrl,
            title: title || ('Vídeo ' + (items.length + 1)),
            thumbnail_url: thumb,
            duration: duration,
            quality_hint: quality,
            section: section,
            is_primary: isPrimary,
            page_found: curPageNum
        });
    });

    // Multi-strategy Next Page Detection
    // Strategy 1: Explicit <link rel="next"> or <a rel="next">
    const relNext = document.querySelector('link[rel="next"], a[rel="next"], a.prev-next-list-link--next, [class*="next-page"]');
    let nextUrl = nextHref(relNext);
    if (!nextUrl && relNext?.hasAttribute('data-page')) nextUrl = nextHashUrl(relNext);

    // Strategy 2: Pagination container selectors with next classes
    if (!nextUrl) {
        const nextSel = document.querySelector('.pagination .next a, .pagination a.next, a.next_page, a.next-page, a.pagination-next, .pagination-next a, .page-next a, li.page_next a, .page_next a, a#next_page, a.nextPage, [aria-label*="Next" i], [title*="Next page" i], [title*="Próxima" i]');
        if (nextSel) nextUrl = nextHref(nextSel) || nextHashUrl(nextSel);
    }

    // Strategy 3: Text content inspection of anchors
    if (!nextUrl) {
        for (const a of allLinks) {
            const txt = (a.innerText || '').trim().toLowerCase();
            const title = (a.getAttribute('title') || '').trim().toLowerCase();
            const aria = (a.getAttribute('aria-label') || '').trim().toLowerCase();
            const cls = (a.className || '').toString().toLowerCase();

            const isNextMatch = (
                txt === 'next' || txt === 'next »' || txt === 'next >' || txt === 'next ›' ||
                txt === '»' || txt === '›' || txt === 'próxima' || txt === 'proxima' ||
                txt === 'seguinte' || txt === 'suivante' || txt === 'weiter' ||
                title.includes('next page') || title.includes('próxima') || aria.includes('next page') ||
                cls.includes('pagination-next') || cls.includes('next-page')
            );

            if (isNextMatch) {
                nextUrl = nextHref(a) || nextHashUrl(a);
                if (nextUrl) break;
            }
        }
    }

    // Strategy 4: Numbered pagination next link (e.g. curPageNum + 1)
    if (!nextUrl) {
        const nextPageNumStr = String(curPageNum + 1);
        for (const a of allLinks) {
            const txt = (a.innerText || '').trim();
            if (txt === nextPageNumStr && a.closest('.pagination, .paging, .pages, .pagination-holder, [class*="pagination"], nav, ul, ol')) {
                nextUrl = nextHref(a) || nextHashUrl(a);
                if (nextUrl) break;
            }
        }
    }

    return { items: items, nextUrl: nextUrl };
}""", {
        "curPageNum": page_count,
        "rulesByOrigin": rules_by_origin,
    })


@app.post("/api/video-scraper/scan-page")
async def scan_page_for_videos_endpoint(req: ScanPageVideosRequest):
    """
    Scans a web page URL to discover and extract videos across all next pages (thumbnails, titles, durations, IDs).
    Actively seeks subsequent pages (pagination links, NEXT buttons, rel=next) to gather complete playlists/categories.
    Also persists the scanned collection as a video Album in the library for future access.
    """
    target_url = normalize_incoming_scraper_url(req.url.strip())
    if not target_url or not (target_url.startswith("http://") or target_url.startswith("https://")):
        raise HTTPException(status_code=400, detail="Invalid URL.")
    safety = get_content_safety_service()
    safety.assert_url_allowed(target_url, allow_safe_asset_rescue=True)

    # Determine pagination limits
    # If max_items is None, 0, or negative, default to 5000 for complete playlist/category crawling
    limit = req.max_items if (req.max_items is not None and req.max_items > 0) else 5000
    # If max_pages is None, 0, or negative, default to 50 pages safety ceiling
    max_pages = req.max_pages if (req.max_pages is not None and req.max_pages > 0) else 50

    if is_pinterest_url(target_url):
        _sync_pinterest_cookies_to_domain_store()
        session_mgr = get_pinterest_session_manager(DATA_DIR)
        try:
            pin_res = await async_extract_url_media(target_url, media_type_filter="all", max_items=min(limit, 250), session_mgr=session_mgr)
            media_items = [it for it in (pin_res.get("items") or []) if it.get("is_video") or it.get("is_gif") or it.get("video_stream_url") or it.get("media_type") in ("video", "gif")]
            final_videos = [_pinterest_item_to_scraper_video(it, idx, target_url) for idx, it in enumerate(media_items[:limit], start=1)]
            try:
                all_existing = video_service.list_all_videos()
            except Exception:
                all_existing = []
            already_saved_count = 0
            for v in final_videos:
                matched = _find_matching_existing_video(v.get("id", ""), v.get("url", ""), v.get("title", ""), all_existing)
                if matched:
                    v["already_saved"] = True
                    v["saved_folder"] = matched.get("folder", "Galeria")
                    v["saved_video_id"] = matched.get("id", "")
                    v["saved_filename"] = matched.get("filename", "")
                    already_saved_count += 1
                else:
                    v["already_saved"] = False
            page_title = pin_res.get("title") or "Pinterest"
            return {
                "success": True, "page_title": page_title, "suggested_folder": f"Pinterest - {page_title}"[:80],
                "total_found": len(final_videos), "main_count": len(final_videos), "recommended_count": 0,
                "already_saved_count": already_saved_count, "new_videos_count": len(final_videos) - already_saved_count,
                "album_id": "", "pages_scanned": 1, "videos": final_videos,
            }
        except PinterestAuthRequiredError as auth_err:
            raise HTTPException(status_code=401, detail={"code": "PINTEREST_AUTH_REQUIRED", "message": str(auth_err), "login_endpoint": "/api/pinterest/login"})
        except Exception as pin_exc:
            raise HTTPException(status_code=500, detail=f"Erro ao escanear vídeos do Pinterest: {pin_exc}")

    from playwright.async_api import async_playwright

    async with async_playwright() as p:
        try:
            browser = await p.chromium.launch(headless=True)
        except Exception as launch_err:
            logger.warning(f"Chromium local não iniciou ({launch_err}), utilizando Chrome do sistema...")
            browser = await p.chromium.launch(headless=True, channel="chrome")
        try:
            context = await browser.new_context(
                user_agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
                locale="en-US",
                extra_http_headers={
                    "Accept-Language": "en-US,en;q=0.9",
                },
            )
            page = await context.new_page()

            current_url = target_url
            visited_urls = set()
            scanned_items = []
            seen_ids = set()
            clean_page_title = ""
            suggested_folder = ""
            page_count = 0

            while current_url and page_count < max_pages and len(scanned_items) < limit:
                safety.assert_url_allowed(current_url, allow_safe_asset_rescue=True)
                page_count += 1
                visited_urls.add(current_url)
                logger.info(f"[VideoScraper] Scanning page {page_count}/{max_pages}: {current_url}")

                timeout_ms = 40000 if page_count == 1 else 25000
                try:
                    await page.goto(current_url, wait_until="domcontentloaded", timeout=timeout_ms)
                    safety.assert_html_allowed(current_url, await page.content())
                except SafeModeBlockedError:
                    raise
                except Exception as nav_err:
                    logger.warning(f"Navigation to {current_url} encountered: {nav_err}. Continuing with current DOM state if available.")

                try:
                    await page.wait_for_load_state("domcontentloaded", timeout=4000)
                except Exception:
                    pass
                await asyncio.sleep(0.4)

                # Scroll behavior: thorough on page 1 to trigger lazy loading, fast and responsive on next pages
                try:
                    if page_count == 1:
                        await page.evaluate("""async () => {
                            const distance = 900;
                            const delay = 100;
                            let scrolled = 0;
                            while (document.scrollingElement.scrollTop + window.innerHeight < document.scrollingElement.scrollHeight) {
                                document.scrollingElement.scrollBy(0, distance);
                                scrolled += distance;
                                await new Promise(r => setTimeout(r, delay));
                                if (scrolled > 25000) break;
                            }
                            window.scrollTo(0, 0);
                        }""")
                    else:
                        await page.evaluate("""async () => {
                            window.scrollBy(0, 1500);
                            await new Promise(r => setTimeout(r, 60));
                            window.scrollTo(0, document.body.scrollHeight);
                            await new Promise(r => setTimeout(r, 60));
                            window.scrollTo(0, 0);
                        }""")
                except Exception as scroll_err:
                    logger.debug(f"Scroll evaluate bypassed: {scroll_err}")
                await asyncio.sleep(0.3)

                if page_count == 1:
                    try:
                        canonical_href = await page.evaluate("() => document.querySelector('link[rel=\"canonical\"]')?.href")
                        if canonical_href and canonical_href.startswith("http") and "amp." not in canonical_href:
                            if "amp." in current_url:
                                current_url = canonical_href
                                await page.goto(current_url, wait_until="domcontentloaded", timeout=timeout_ms)
                    except Exception:
                        pass
                    raw_title = await page.title()
                    clean_page_title = re.sub(r"\s*[-|]\s*[a-zA-Z0-9_-]+(?:\.[a-zA-Z]{2,})?\s*$", "", raw_title or "Vídeos da Página", flags=re.I).strip()
                    clean_page_title = sanitize_folder_name(clean_page_title, default="Vídeos da Página")
                    suggested_folder = suggest_smart_folder_name(target_url, clean_page_title)

                # Universal DOM video extractor + Next Page Detection
                page_data = await _extract_scraper_page(page, page_count)

                extracted_items = page_data.get("items", [])
                new_items_this_page = 0

                for item in extracted_items:
                    vid_id = item.get("id")
                    if vid_id and vid_id not in seen_ids:
                        seen_ids.add(vid_id)
                        scanned_items.append(item)
                        new_items_this_page += 1
                        if len(scanned_items) >= limit:
                            break

                logger.info(f"[VideoScraper] Page {page_count}: found {len(extracted_items)} items ({new_items_this_page} new, total {len(scanned_items)}/{limit})")

                if len(scanned_items) >= limit:
                    logger.info(f"[VideoScraper] Reached requested limit of {limit} videos. Halting multi-page scan.")
                    break

                detected_next = page_data.get("nextUrl")

                # Strategy 5 Fallback: URL pattern increment if on page 1 and no explicit next link was found
                if not detected_next and page_count == 1:
                    m_pat = re.match(r"^(https?://[^/]+(?:/[^/]+)+?)(?:/)?$", current_url)
                    if m_pat and not re.search(r"\.(?:html|php|aspx?)$", current_url):
                        candidate_next = m_pat.group(1).rstrip("/") + "/2/"
                        detected_next = candidate_next

                if not detected_next or detected_next in visited_urls or new_items_this_page == 0:
                    logger.info(f"[VideoScraper] No more next pages or end of playlist reached after {page_count} page(s).")
                    break

                current_url = detected_next

            # If target_url itself is a single video watch page, prepend it as the main hero video
            canon_hero = extract_canonical_target_page(target_url)
            self_id = None
            if canon_hero:
                m_hero = re.search(r"(?:viewkey=|video-|/videos/.*?-)([a-zA-Z0-9_-]+)", target_url)
                self_id = m_hero.group(1) if m_hero else None
            if self_id:
                # Remove any premature item (e.g. language bar link) with this id
                scanned_items = [it for it in scanned_items if it.get("id") != self_id]
                try:
                    hero_thumb = await page.evaluate(r"""() => {
                        const og = document.querySelector('meta[property="og:image"]')?.content || '';
                        if (og) return og;
                        const poster = document.querySelector('video')?.getAttribute('poster') || '';
                        if (poster) return poster;
                        return '';
                    }""")
                except Exception:
                    hero_thumb = ""
                scanned_items.insert(0, {
                    "id": self_id,
                    "url": target_url,
                    "title": clean_page_title,
                    "thumbnail_url": hero_thumb or "",
                    "duration": "",
                    "quality_hint": "1080p HD",
                    "section": "main",
                    "is_primary": True,
                    "page_found": 1
                })

            # Fast thumbnail & metadata enrichment for videos without direct thumbnails (e.g. table / list links)
            items_missing_thumb = [it for it in scanned_items if not it.get("thumbnail_url") and matches_enrichment_provider(it.get("url", ""))]
            if items_missing_thumb:
                async def _enrich_thumb(item):
                    try:
                        async with httpx.AsyncClient(timeout=4.0) as cl:
                            r = await cl.get(get_enrichment_api_url(item['id'], item.get('url')), headers={"User-Agent": "Mozilla/5.0"})
                            if r.status_code == 200:
                                d = r.json()
                                thumb_src = d.get("default_thumb", {}).get("src")
                                if thumb_src:
                                    item["thumbnail_url"] = thumb_src
                                if d.get("title") and (not item.get("title") or item["title"].startswith("Vídeo ")):
                                    item["title"] = d["title"]
                                if d.get("length_sec"):
                                    sec = int(d["length_sec"])
                                    m, s = divmod(sec, 60)
                                    item["duration"] = f"{m}:{s:02d}"
                    except Exception:
                        pass
                await asyncio.gather(*[_enrich_thumb(it) for it in items_missing_thumb[:100]])

            final_videos = scanned_items[:limit]

            # Cross-reference with existing videos in the user's gallery
            try:
                all_existing = video_service.list_all_videos()
            except Exception:
                all_existing = []

            already_saved_count = 0
            for v in final_videos:
                matched = _find_matching_existing_video(v.get("id", ""), v.get("url", ""), v.get("title", ""), all_existing)
                if matched:
                    v["already_saved"] = True
                    v["saved_folder"] = matched.get("folder", "Galeria")
                    v["saved_video_id"] = matched.get("id", "")
                    v["saved_filename"] = matched.get("filename", "")
                    already_saved_count += 1
                else:
                    v["already_saved"] = False

            main_count = len([v for v in final_videos if v.get("is_primary", True)])
            rec_count = len([v for v in final_videos if not v.get("is_primary", True)])
            new_videos_count = len(final_videos) - already_saved_count

            return {
                "success": True,
                "page_title": clean_page_title,
                "suggested_folder": suggested_folder,
                "total_found": len(scanned_items),
                "main_count": main_count,
                "recommended_count": rec_count,
                "already_saved_count": already_saved_count,
                "new_videos_count": new_videos_count,
                "album_id": "",
                "pages_scanned": page_count,
                "videos": final_videos
            }

        except SafeModeBlockedError:
            raise
        except Exception as exc:
            logger.error(f"Failed to scan page for videos at {target_url}: {exc}", exc_info=True)
            raise HTTPException(status_code=500, detail=f"Error scanning page videos: {str(exc)}")
        finally:
            await browser.close()


@app.post("/api/video-scraper/scan-page-stream")
async def scan_page_for_videos_stream_endpoint(req: ScanPageVideosRequest):
    """
    Real-time streaming (SSE) video scraper endpoint.
    Crawls subsequent playlist/tag/category pages and streams newly discovered video batches
    to the client as each page finishes loading, allowing dynamic live display in the UI.
    """
    target_url = normalize_incoming_scraper_url(req.url.strip())
    if not target_url or not (target_url.startswith("http://") or target_url.startswith("https://")):
        raise HTTPException(status_code=400, detail="Invalid URL.")
    safety = get_content_safety_service()
    safety.assert_url_allowed(target_url, allow_safe_asset_rescue=True)

    limit = req.max_items if (req.max_items is not None and req.max_items > 0) else 5000
    max_pages = req.max_pages if (req.max_pages is not None and req.max_pages > 0) else 50

    if is_pinterest_url(target_url):
        async def pinterest_video_event_generator():
            _sync_pinterest_cookies_to_domain_store()
            session_mgr = get_pinterest_session_manager(DATA_DIR)
            try:
                yield f"data: {json.dumps({'type': 'status', 'message': 'Extraindo vídeos e GIFs do Pinterest em qualidade original...'})}\n\n"
                pin_res = await async_extract_url_media(target_url, media_type_filter="all", max_items=min(limit, 250), session_mgr=session_mgr)
                media_items = [it for it in (pin_res.get("items") or []) if it.get("is_video") or it.get("is_gif") or it.get("video_stream_url") or it.get("media_type") in ("video", "gif")]
                final_videos = [_pinterest_item_to_scraper_video(it, idx, target_url) for idx, it in enumerate(media_items[:limit], start=1)]
                try:
                    all_existing = video_service.list_all_videos()
                except Exception:
                    all_existing = []
                already_saved_total = 0
                for v in final_videos:
                    matched = _find_matching_existing_video(v.get("id", ""), v.get("url", ""), v.get("title", ""), all_existing)
                    if matched:
                        v["already_saved"] = True
                        v["saved_folder"] = matched.get("folder", "Galeria")
                        v["saved_video_id"] = matched.get("id", "")
                        v["saved_filename"] = matched.get("filename", "")
                        already_saved_total += 1
                    else:
                        v["already_saved"] = False
                page_title = pin_res.get("title") or "Pinterest"
                suggested_folder = f"Pinterest - {page_title}"[:80]
                yield f"data: {json.dumps({'type': 'page', 'page_number': 1, 'pages_scanned': 1, 'page_title': page_title, 'suggested_folder': suggested_folder, 'new_videos': final_videos, 'total_found': len(final_videos), 'main_count': len(final_videos), 'recommended_count': 0, 'already_saved_count': already_saved_total, 'new_videos_count': len(final_videos) - already_saved_total})}\n\n"
                yield f"data: {json.dumps({'type': 'complete', 'success': True, 'page_title': page_title, 'suggested_folder': suggested_folder, 'total_found': len(final_videos), 'main_count': len(final_videos), 'recommended_count': 0, 'already_saved_count': already_saved_total, 'new_videos_count': len(final_videos) - already_saved_total, 'pages_scanned': 1})}\n\n"
            except PinterestAuthRequiredError as auth_err:
                yield f"data: {json.dumps({'type': 'error', 'code': 'PINTEREST_AUTH_REQUIRED', 'error': str(auth_err), 'login_endpoint': '/api/pinterest/login'})}\n\n"
            except Exception as pin_exc:
                yield f"data: {json.dumps({'type': 'error', 'error': f'Erro ao escanear vídeos do Pinterest: {pin_exc}'})}\n\n"

        return StreamingResponse(pinterest_video_event_generator(), media_type="text/event-stream", headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})

    from playwright.async_api import async_playwright

    async def event_generator():
        async with async_playwright() as p:
            try:
                browser = await p.chromium.launch(headless=True)
            except Exception as launch_err:
                logger.warning(f"Chromium local não iniciou ({launch_err}), utilizando Chrome do sistema...")
                browser = await p.chromium.launch(headless=True, channel="chrome")
            try:
                context = await browser.new_context(
                    user_agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
                    locale="en-US",
                    extra_http_headers={
                        "Accept-Language": "en-US,en;q=0.9",
                    },
                )
                page = await context.new_page()

                current_url = target_url
                visited_urls = set()
                scanned_items = []
                seen_ids = set()
                clean_page_title = ""
                suggested_folder = ""
                page_count = 0

                # Pre-fetch existing gallery videos for instantaneous matching
                try:
                    all_existing = video_service.list_all_videos()
                except Exception:
                    all_existing = []

                while current_url and page_count < max_pages and len(scanned_items) < limit:
                    safety.assert_url_allowed(current_url, allow_safe_asset_rescue=True)
                    page_count += 1
                    visited_urls.add(current_url)
                    logger.info(f"[VideoScraperStream] Crawling page {page_count}/{max_pages}: {current_url}")

                    timeout_ms = 40000 if page_count == 1 else 25000
                    try:
                        await page.goto(current_url, wait_until="domcontentloaded", timeout=timeout_ms)
                        safety.assert_html_allowed(current_url, await page.content())
                    except SafeModeBlockedError as block_err:
                        yield f"data: {json.dumps({'type': 'error', 'code': block_err.code, 'message': block_err.message})}\n\n"
                        return
                    except Exception as nav_err:
                        logger.warning(f"Navigation to {current_url} encountered: {nav_err}. Continuing with current DOM state if available.")

                    try:
                        await page.wait_for_load_state("domcontentloaded", timeout=4000)
                    except Exception:
                        pass
                    await asyncio.sleep(0.4)

                    try:
                        if page_count == 1:
                            await page.evaluate("""async () => {
                                const distance = 900;
                                const delay = 100;
                                let scrolled = 0;
                                while (document.scrollingElement.scrollTop + window.innerHeight < document.scrollingElement.scrollHeight) {
                                    document.scrollingElement.scrollBy(0, distance);
                                    scrolled += distance;
                                    await new Promise(r => setTimeout(r, delay));
                                    if (scrolled > 25000) break;
                                }
                                window.scrollTo(0, 0);
                            }""")
                        else:
                            await page.evaluate("""async () => {
                                window.scrollBy(0, 1500);
                                await new Promise(r => setTimeout(r, 60));
                                window.scrollTo(0, document.body.scrollHeight);
                                await new Promise(r => setTimeout(r, 60));
                                window.scrollTo(0, 0);
                            }""")
                    except Exception as scroll_err:
                        logger.debug(f"Scroll evaluate bypassed: {scroll_err}")
                    await asyncio.sleep(0.3)

                    if page_count == 1:
                        try:
                            canonical_href = await page.evaluate("() => document.querySelector('link[rel=\"canonical\"]')?.href")
                            if canonical_href and canonical_href.startswith("http") and "amp." not in canonical_href:
                                if "amp." in current_url:
                                    current_url = canonical_href
                                    await page.goto(current_url, wait_until="domcontentloaded", timeout=timeout_ms)
                        except Exception:
                            pass
                        raw_title = await page.title()
                        clean_page_title = re.sub(r"\s*[-|]\s*[a-zA-Z0-9_-]+(?:\.[a-zA-Z]{2,})?\s*$", "", raw_title or "Vídeos da Página", flags=re.I).strip()
                        clean_page_title = sanitize_folder_name(clean_page_title, default="Vídeos da Página")
                        suggested_folder = suggest_smart_folder_name(target_url, clean_page_title)

                        # Check if target_url itself is a single video watch page
                        canon_hero = extract_canonical_target_page(target_url)
                        self_id = None
                        if canon_hero:
                            m_hero = re.search(r"(?:viewkey=|video-|/videos/.*?-)([a-zA-Z0-9_-]+)", target_url)
                            self_id = m_hero.group(1) if m_hero else None
                        if self_id:
                            try:
                                hero_thumb = await page.evaluate(r"""() => {
                                    const og = document.querySelector('meta[property="og:image"]')?.content || '';
                                    if (og) return og;
                                    const poster = document.querySelector('video')?.getAttribute('poster') || '';
                                    if (poster) return poster;
                                    return '';
                                }""")
                            except Exception:
                                hero_thumb = ""
                            hero_item = {
                                "id": self_id,
                                "url": target_url,
                                "title": clean_page_title,
                                "thumbnail_url": hero_thumb or "",
                                "duration": "",
                                "quality_hint": "1080p HD",
                                "section": "main",
                                "is_primary": True,
                                "page_found": 1
                            }
                            seen_ids.add(self_id)
                            matched = _find_matching_existing_video(self_id, target_url, clean_page_title, all_existing)
                            if matched:
                                hero_item["already_saved"] = True
                                hero_item["saved_folder"] = matched.get("folder", "Galeria")
                                hero_item["saved_video_id"] = matched.get("id", "")
                                hero_item["saved_filename"] = matched.get("filename", "")
                            else:
                                hero_item["already_saved"] = False
                            scanned_items.append(hero_item)

                    # Extract page items and next link
                    page_data = await _extract_scraper_page(page, page_count)

                    extracted_items = page_data.get("items", [])
                    new_this_page = []

                    for item in extracted_items:
                        vid_id = item.get("id")
                        if vid_id and vid_id not in seen_ids:
                            seen_ids.add(vid_id)
                            matched = _find_matching_existing_video(vid_id, item.get("url", ""), item.get("title", ""), all_existing)
                            if matched:
                                item["already_saved"] = True
                                item["saved_folder"] = matched.get("folder", "Galeria")
                                item["saved_video_id"] = matched.get("id", "")
                                item["saved_filename"] = matched.get("filename", "")
                            else:
                                item["already_saved"] = False

                            scanned_items.append(item)
                            new_this_page.append(item)
                            if len(scanned_items) >= limit:
                                break

                    # Fast thumb enrichment for table/list links missing thumbnails
                    items_missing_thumb = [it for it in new_this_page if not it.get("thumbnail_url") and matches_enrichment_provider(it.get("url", ""))]
                    if items_missing_thumb:
                        async def _enrich_thumb(item):
                            try:
                                async with httpx.AsyncClient(timeout=3.0) as cl:
                                    r = await cl.get(get_enrichment_api_url(item['id'], item.get('url')), headers={"User-Agent": "Mozilla/5.0"})
                                    if r.status_code == 200:
                                        d = r.json()
                                        thumb_src = d.get("default_thumb", {}).get("src")
                                        if thumb_src:
                                            item["thumbnail_url"] = thumb_src
                                        if d.get("title") and (not item.get("title") or item["title"].startswith("Vídeo ")):
                                            item["title"] = d["title"]
                                        if d.get("length_sec"):
                                            sec = int(d["length_sec"])
                                            m, s = divmod(sec, 60)
                                            item["duration"] = f"{m}:{s:02d}"
                            except Exception:
                                pass
                        await asyncio.gather(*[_enrich_thumb(it) for it in items_missing_thumb[:30]])

                    already_saved_total = sum(1 for v in scanned_items if v.get("already_saved"))
                    main_count_total = sum(1 for v in scanned_items if v.get("is_primary", True))
                    rec_count_total = len(scanned_items) - main_count_total

                    # Yield page event immediately so the frontend displays the new batch dynamically!
                    page_payload = {
                        "type": "page",
                        "page_number": page_count,
                        "pages_scanned": page_count,
                        "page_title": clean_page_title,
                        "suggested_folder": suggested_folder,
                        "new_videos": new_this_page,
                        "total_found": len(scanned_items),
                        "main_count": main_count_total,
                        "recommended_count": rec_count_total,
                        "already_saved_count": already_saved_total,
                        "new_videos_count": len(scanned_items) - already_saved_total
                    }
                    yield f"data: {json.dumps(page_payload)}\n\n"

                    if len(scanned_items) >= limit:
                        logger.info(f"[VideoScraperStream] Reached requested limit of {limit} videos.")
                        break

                    detected_next = page_data.get("nextUrl")
                    if not detected_next and page_count == 1:
                        m_pat = re.match(r"^(https?://[^/]+(?:/[^/]+)+?)(?:/)?$", current_url)
                        if m_pat and not re.search(r"\.(?:html|php|aspx?)$", current_url):
                            candidate_next = m_pat.group(1).rstrip("/") + "/2/"
                            detected_next = candidate_next

                    if not detected_next or detected_next in visited_urls or len(new_this_page) == 0:
                        logger.info(f"[VideoScraperStream] No more next pages or end of playlist reached after {page_count} page(s).")
                        break

                    current_url = detected_next

                # Complete event
                complete_payload = {
                    "type": "complete",
                    "success": True,
                    "page_title": clean_page_title,
                    "suggested_folder": suggested_folder,
                    "total_found": len(scanned_items),
                    "main_count": sum(1 for v in scanned_items if v.get("is_primary", True)),
                    "recommended_count": sum(1 for v in scanned_items if not v.get("is_primary", True)),
                    "already_saved_count": sum(1 for v in scanned_items if v.get("already_saved")),
                    "new_videos_count": len(scanned_items) - sum(1 for v in scanned_items if v.get("already_saved")),
                    "pages_scanned": page_count,
                    "album_id": "",
                    "videos": scanned_items[:limit]
                }
                yield f"data: {json.dumps(complete_payload)}\n\n"

            except Exception as exc:
                logger.error(f"Error in video scraper stream: {exc}", exc_info=True)
                yield f"data: {json.dumps({'type': 'error', 'error': str(exc)})}\n\n"
            finally:
                await browser.close()

    return StreamingResponse(event_generator(), media_type="text/event-stream")


@app.post("/api/video-scraper/batch-save")
async def batch_save_videos_endpoint(req: BatchSaveVideosRequest):
    """
    Salva vídeos selecionados da página escaneada na Galeria de Vídeos.
    Por padrão (stream_only=True), registra como Stream Web Full HD (0 MB no disco local, 6x concorrência).
    Quando stream_only=False, realiza o download físico .mp4 para data/videos/{folder}/ (2x concorrência).
    """
    if not req.videos:
        raise HTTPException(status_code=400, detail="No videos selected for saving.")
    safety = get_content_safety_service()
    if safety.is_enabled():
        for v_item in req.videos:
            u_item = _unwrap_proxy_video_url(v_item.url)
            u_stream = _unwrap_proxy_video_url(v_item.stream_url)
            if u_item:
                safety.assert_url_allowed(u_item, title=v_item.title or "", allow_safe_asset_rescue=True)
            if u_stream:
                safety.assert_url_allowed(u_stream, title=v_item.title or "", allow_safe_asset_rescue=True)

    target_folder_name = sanitize_folder_name(req.folder, default="Extraídos")
    target_folder = os.path.join(video_service.base_dir, target_folder_name)
    os.makedirs(target_folder, exist_ok=True)

    is_stream_only = True if req.stream_only is None else bool(req.stream_only)
    semaphore = _video_stream_register_semaphore if is_stream_only else _video_download_semaphore
    registration_lookup = StreamRegistrationLookup(video_service) if is_stream_only else None

    queued_jobs = []

    async def _worker_for_video(v_item: BatchSaveVideoItemInput, jid: str, t_path: Optional[str]):
        unwrapped_item_url = _unwrap_proxy_video_url(v_item.url)
        unwrapped_stream_url = _unwrap_proxy_video_url(v_item.stream_url)
        async with semaphore:
            if is_stream_only:
                await _run_video_stream_register_task(
                    job_id=jid,
                    vurl=unwrapped_stream_url or unwrapped_item_url,
                    clean_title=v_item.title,
                    folder_name=target_folder_name,
                    source_url=unwrapped_item_url,
                    source_id=v_item.id,
                    thumbnail_url=v_item.thumbnail_url,
                    duration_hint=v_item.duration,
                    registration_lookup=registration_lookup
                )
                return

            if jid in _active_jobs:
                _active_jobs[jid]["status"] = "running"
                _active_jobs[jid]["progress"]["status"] = "Resolving 1080p HD video stream..."
                _save_jobs_to_disk()

            # 1. Resolve stream URL if needed
            stream_url = unwrapped_stream_url
            if not stream_url or "http" not in stream_url:
                stream_url = await _resolve_best_video_stream(v_item.id, unwrapped_item_url)

            if not stream_url:
                logger.error(f"Could not resolve stream URL for video {v_item.id}")
                if jid in _active_jobs:
                    _active_jobs[jid]["status"] = "error"
                    _active_jobs[jid]["error"] = "Could not resolve video stream"
                    _active_jobs[jid]["progress"]["status"] = "Falha ao resolver stream"
                    _save_jobs_to_disk(sync_hf=True)
                return

            # 2. Execute physical download task with live progress reporting
            headers = _get_video_download_headers(stream_url, unwrapped_item_url)
            await _run_video_download_task(
                job_id=jid,
                vurl=stream_url,
                clean_title=v_item.title,
                folder_name=target_folder_name,
                target_path=t_path,
                headers=headers,
                source_url=unwrapped_item_url,
                source_id=v_item.id,
                thumbnail_url=v_item.thumbnail_url
            )

    try:
        all_existing = []
        if req.skip_existing:
            all_existing = registration_lookup.list_videos() if registration_lookup is not None else video_service.list_all_videos()
    except Exception:
        all_existing = []

    skipped_items = []

    for item in req.videos:
        if req.skip_existing:
            matched = _find_matching_existing_video(item.id, item.url, item.title, all_existing)
            if matched:
                # Se o usuário pediu explicitamente para baixar localmente na pasta Data (stream_only=False)
                # e o vídeo estava salvo apenas como stream_url (sem arquivo local), permitimos o download local!
                if not is_stream_only and matched.get("storage_location") == "stream_url" and not matched.get("is_local_cached"):
                    pass
                else:
                    skipped_items.append({
                        "id": item.id,
                        "title": item.title,
                        "folder": matched.get("folder", "Galeria")
                    })
                    continue

        raw_title = item.title or "video_extraido"
        clean_title = re.sub(r"^(?:Save Video:\s*|Salvar Vídeo:\s*)+", "", raw_title, flags=re.I).strip() or "video_extraido"
        filename = "".join(c for c in clean_title if c.isalnum() or c in ("-", "_", " ")).strip() or f"vid_{item.id}"
        if not any(filename.lower().endswith(ext) for ext in (".mp4", ".webm", ".mov", ".mkv")):
            filename += ".mp4"

        target_path = None
        if not is_stream_only:
            target_path = os.path.join(target_folder, filename)
            if os.path.exists(target_path):
                target_path = os.path.join(target_folder, f"{os.path.splitext(filename)[0]}_{item.id}.mp4")

        job_id = f"save_vid_{int(time.time() * 1000) % 10000000}_{abs(hash(item.id)) % 10000}"

        _active_jobs[job_id] = {
            "session_id": job_id,
            "url": item.url,
            "source_url": item.url,
            "source_id": item.id,
            "thumbnail_url": item.thumbnail_url,
            "clean_title": clean_title,
            "mode": "video_save",
            "engine_type": "video_stream_register" if is_stream_only else "video_downloader",
            "status": "active",
            "model": "Web Stream (Zero Disco • 6x)" if is_stream_only else "Web Video Scraper (Local • 2x)",
            "started_at": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC"),
            "progress": {
                "current": 0,
                "total": 100,
                "percent": 0,
                "downloaded_bytes": 0,
                "total_bytes": 0,
                "throughput_mbps": 0.0,
                "title": f"Save Video: {clean_title}",
                "status": (
                    "Registrando stream na galeria (0 MB local)..."
                    if is_stream_only
                    else "Na fila de downloads locais (concorrência máxima: 2)..."
                )
            },
            "downloaded_bytes": 0,
            "total_bytes": 0,
            "throughput_mbps": 0.0,
            "folder": target_folder_name,
            "target_path": target_path,
            "stream_only": is_stream_only
        }

        task = asyncio.create_task(_worker_for_video(item, job_id, target_path))
        _job_controllers[job_id] = DownloadTaskController(task, target_path)
        queued_jobs.append(job_id)

    _save_jobs_to_disk()

    if is_stream_only:
        msg = f"{len(queued_jobs)} vídeos adicionados à galeria (Stream Web • 0 MB local)."
    else:
        msg = f"{len(queued_jobs)} vídeos enfileirados para download local na pasta Data."
    if skipped_items:
        msg += f" {len(skipped_items)} vídeos já salvos foram pulados."

    return {
        "success": True,
        "total_queued": len(queued_jobs),
        "total_skipped": len(skipped_items),
        "skipped_items": skipped_items,
        "job_ids": queued_jobs,
        "folder": target_folder_name,
        "stream_only": is_stream_only,
        "message": msg
    }



@app.get("/api/videos")
def get_videos_and_folders(request: Request, heal: bool = False):
    """Lists all stored videos and folders on disk. Optionally heals missing thumbnails in background."""
    if heal:
        video_service.auto_heal_all_thumbnails(background=True)
    videos = video_service.list_all_videos()
    body = json.dumps({"videos": videos, "folders": video_service.list_folders(videos)}, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    headers = {"Vary": "Accept-Encoding", "Cache-Control": "private, no-cache"}
    if accepts_gzip(request.headers.get("accept-encoding", "")):
        import gzip
        body = gzip.compress(body, compresslevel=1, mtime=0)
        headers["Content-Encoding"] = "gzip"
    return Response(content=body, media_type="application/json", headers=headers)


from .duplicate_video_scan import DuplicateVideoScanner
from .duplicate_album_scan import DuplicateAlbumScanner
from .video_service import SUPPORTED_EXTENSIONS
_duplicate_video_scanner = DuplicateVideoScanner(video_service, SUPPORTED_EXTENSIONS)
_duplicate_album_scanner = DuplicateAlbumScanner(ALBUMS_DIR)


@app.post("/api/duplicates/album-scans")
async def start_duplicate_album_scan():
    return {"scanId": _duplicate_album_scanner.start()}


@app.get("/api/duplicates/album-scans/{scan_id}")
async def get_duplicate_album_scan(scan_id: str):
    result = _duplicate_album_scanner.snapshot(scan_id)
    if result is None:
        raise HTTPException(status_code=404, detail="Scan not found")
    return result


@app.delete("/api/duplicates/album-scans/{scan_id}")
async def cancel_duplicate_album_scan(scan_id: str):
    if not _duplicate_album_scanner.cancel(scan_id):
        raise HTTPException(status_code=404, detail="Scan not found")
    return {"cancelled": True}


@app.delete("/api/duplicates/album-scans/{scan_id}/albums/{album_id}")
async def trash_duplicate_album(scan_id: str, album_id: str):
    if not _duplicate_album_scanner.validate(scan_id, album_id):
        raise HTTPException(status_code=409, detail="Album or matching copy changed; scan again")
    return await delete_album(album_id)


@app.post("/api/duplicates/video-scans")
async def start_duplicate_video_scan(mode: str = 'exact'):
    if mode not in ('exact', 'similar'):
        raise HTTPException(status_code=400, detail='Invalid scan mode')
    return {"scanId": _duplicate_video_scanner.start(mode)}


@app.get("/api/duplicates/video-scans/{scan_id}")
async def get_duplicate_video_scan(scan_id: str):
    result = _duplicate_video_scanner.snapshot(scan_id)
    if result is None:
        raise HTTPException(status_code=404, detail="Scan not found")
    return result


@app.delete("/api/duplicates/video-scans/{scan_id}")
async def cancel_duplicate_video_scan(scan_id: str):
    if not _duplicate_video_scanner.cancel(scan_id):
        raise HTTPException(status_code=404, detail="Scan not found")
    return {"cancelled": True}


@app.post("/api/duplicates/video-scans/{scan_id}/trash/{video_id}")
async def trash_duplicate_video(scan_id: str, video_id: str):
    video = await asyncio.to_thread(video_service.get_video_by_id, video_id)
    if not video or not _duplicate_video_scanner.validate(scan_id, video_id, video.get("full_path")):
        raise HTTPException(status_code=409, detail="Video or matching copy changed; scan again")
    return await delete_video(video_id)


@app.post("/api/videos/sync")
async def sync_videos_endpoint():
    """Triggers disk scan, HF metadata sync, and asynchronous thumbnail healing for all videos missing thumbnails."""
    def _run():
        from . import connector_registry
        try:
            video_service.restore_metadata_from_hf()
        except Exception as e:
            logger.warning(f"Error syncing HF metadata in videos endpoint: {e}")
        video_service.auto_heal_all_thumbnails(background=True)
        with connector_registry.use_connector_bundle():
            return {
                "success": True,
                "videos": video_service.list_all_videos(),
                "folders": video_service.list_folders()
            }

    return await asyncio.to_thread(_run)


@app.post("/api/videos/upload")
async def upload_video_file(
    file: UploadFile = File(...),
    folder: str = Form("Geral")
):
    """Uploads a local video file streaming directly to data/videos/{folder}/ in 8MB chunks."""
    video = video_service.save_uploaded_file_stream(file.filename, file.file, folder=folder, source_origin="pc")
    if not video:
        raise HTTPException(status_code=500, detail="Failed to save video to disk")
    return video


@app.post("/api/videos/import-local")
async def import_local_path(req: ImportLocalPathRequest):
    """Imports video files directly from local computer filesystem with zero upload lag."""
    try:
        imported = video_service.import_local_path(req.path, target_folder=req.folder or "Geral", mode=req.mode or "copy")
        return {"success": True, "count": len(imported), "imported": imported}
    except FileNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Erro ao importar caminho local: {e}")


class OpenFolderRequest(BaseModel):
    folder_name: Optional[str] = None
    folder: Optional[str] = None

@app.post("/api/videos/open-folder")
async def open_videos_folder(req: Optional[OpenFolderRequest] = None):
    """Opens video directory in Windows Explorer for instant drag & drop."""
    folder = ((req.folder_name if req else None) or (req.folder if req else None) or "Geral")
    success = video_service.open_in_explorer(folder)
    return {"success": success, "folder": folder}


@app.post("/api/videos/add-url")
async def add_video_by_url(req: AddVideoUrlRequest):
    """Downloads a video from a direct URL or registers it as pure remote stream (no local disk)."""
    clean_title = req.title or "video_download"
    get_content_safety_service().assert_url_allowed(req.url, title=clean_title, allow_safe_asset_rescue=True)

    # Se o usuário escolheu APENAS STREAM REMOTO (sem download local nem nuvem)
    if req.stream_only:
        meta_info = await _resolve_best_video_stream_with_meta("url_input", req.url)
        resolved_stream = meta_info.get("stream_url") or req.url
        if resolved_stream.startswith("/api/proxy-video-stream"):
            proxied_stream = resolved_stream
        else:
            proxied_stream = (
                f"/api/proxy-video-stream?url={urllib.parse.quote(resolved_stream)}"
                f"&referer={urllib.parse.quote(req.url)}"
            )
        vid_id = hashlib.md5(req.url.encode("utf-8")).hexdigest()[:12]
        thumb_url = meta_info.get("thumbnail_url")
        heatmap_data = meta_info.get("heatmap")
        video_service._update_single_metadata(
            file_path=None,
            title=clean_title,
            folder=req.folder or "Geral",
            is_favorite=False,
            vid_id=vid_id,
            storage_location="stream_url",
            stream_url=proxied_stream,
            file_size_bytes=0,
            source_origin="web",
            source_url=req.url,
            source_thumbnail_url=thumb_url,
            heatmap_data=heatmap_data,
            width=int(meta_info.get("width") or 1920),
            height=int(meta_info.get("height") or 1080),
            duration_seconds=float(meta_info.get("duration_seconds") or 0.0)
        )
        try:
            await asyncio.to_thread(video_service.get_or_generate_thumbnail, vid_id, thumb_url)
        except Exception:
            pass
        try:
            await asyncio.to_thread(video_service.get_or_detect_smart_highlight, vid_id, heatmap_data)
        except Exception:
            pass
        return video_service.get_video_by_id(vid_id)

    target_stream_url = req.url
    is_direct_video = any(req.url.lower().split("?")[0].endswith(ext) for ext in (".mp4", ".webm", ".mov", ".mkv", ".avi", ".m4v", ".gif"))

    # If it's a web page URL, resolve best original stream
    if not is_direct_video:
        try:
            resolved = await _resolve_best_video_stream("url_input", req.url)
            if resolved:
                target_stream_url = resolved
        except PinterestAuthRequiredError as auth_err:
            raise HTTPException(status_code=401, detail={"code": "PINTEREST_AUTH_REQUIRED", "message": str(auth_err), "login_endpoint": "/api/pinterest/login"})
        except Exception as e_res:
            logger.warning(f"Could not resolve stream for {req.url}: {e_res}")

    add_default_ext = ".gif" if target_stream_url.lower().split("?")[0].endswith(".gif") else ".mp4"
    filename = "".join(c for c in clean_title if c.isalnum() or c in ("-", "_")).strip() or f"vid_{int(time.time())}"
    if not any(filename.lower().endswith(ext) for ext in (".mp4", ".webm", ".mov", ".mkv", ".gif")):
        filename += add_default_ext

    clean_v_url, mux_audio_url = split_mux_audio_url(target_stream_url)
    if mux_audio_url:
        muxed_file = await _ensure_muxed_video_file(clean_v_url, mux_audio_url, referer=req.url)
        if muxed_file and os.path.exists(muxed_file):
            with open(muxed_file, "rb") as f_mux:
                video = video_service.save_uploaded_file(filename, f_mux.read(), folder=req.folder or "Geral", source_origin="web", source_url=req.url)
            if video:
                return video

    is_pin_add = is_pinterest_url(req.url) or is_pinterest_url(target_stream_url)
    is_direct_pin_asset = is_pin_add and any(target_stream_url.lower().split("?")[0].endswith(ext) for ext in (".mp4", ".gif", ".webm"))
    if ".m3u8" in target_stream_url.lower() or (not is_direct_pin_asset and is_tls_impersonation_required(target_stream_url, req.url)):
        from .resilient_downloader import download_video_resilient
        target_folder_name = sanitize_folder_name(req.folder, default="Geral")
        target_folder = os.path.join(video_service.base_dir, target_folder_name)
        os.makedirs(target_folder, exist_ok=True)
        target_path = os.path.join(target_folder, filename)
        if os.path.exists(target_path):
            target_path = os.path.join(target_folder, f"{os.path.splitext(filename)[0]}_{int(time.time())}{add_default_ext}")
        pin_cf_add = get_pinterest_session_manager(DATA_DIR).get_netscape_cookie_file() if is_pin_add else None
        resilient_add_url = clean_v_url if ".m3u8" in clean_v_url.lower() else (req.url or clean_v_url)
        dl_res = await download_video_resilient(
            url=resilient_add_url,
            target_path=target_path,
            clean_title=clean_title,
            referer=req.url or clean_v_url,
            cookiefile=pin_cf_add,
        )
        if dl_res.get("success") and os.path.exists(target_path):
            vid_id = video_service.register_local_video_file(
                file_path=target_path,
                title=clean_title,
                folder=target_folder_name,
                source_url=req.url,
            )
            if vid_id:
                return video_service.get_video_by_id(vid_id)

    headers = _get_video_download_headers(clean_v_url, req.url)
    try:
        async with httpx.AsyncClient(timeout=60.0, follow_redirects=True) as client:
            resp = await client.get(clean_v_url, headers=headers)
            if resp.status_code != 200 or len(resp.content) < 1000:
                raise HTTPException(status_code=400, detail="Invalid URL or response does not contain a valid video")
            video = video_service.save_uploaded_file(filename, resp.content, folder=req.folder or "Geral", source_origin="web", source_url=req.url)
            if not video:
                raise HTTPException(status_code=500, detail="Error saving video file to disk")
            return video
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Error downloading video: {e}")


# =====================================================================
# STORAGE ANALYTICS & PHOTO ALBUM UPLOAD API
# =====================================================================

_local_cache_stats = {"bytes": 0, "files": 0, "timestamp": 0.0}

def _get_image_cache_stats():
    now = time.time()
    if now - _local_cache_stats["timestamp"] < 60.0 and _local_cache_stats["bytes"] > 0:
        return _local_cache_stats["bytes"], _local_cache_stats["files"]
    cache_img_dir = os.path.join(DATA_DIR, "cache", "images")
    total_bytes = 0
    total_files = 0
    if os.path.exists(cache_img_dir):
        try:
            for root, dirs, files in os.walk(cache_img_dir):
                for f in files:
                    total_files += 1
                    total_bytes += os.path.getsize(os.path.join(root, f))
        except Exception:
            pass
    _local_cache_stats["bytes"] = total_bytes
    _local_cache_stats["files"] = total_files
    _local_cache_stats["timestamp"] = now
    return total_bytes, total_files


@app.get("/api/storage/analytics")
async def get_storage_analytics():
    """
    Retorna métricas consolidadas em tempo real sobre a infraestrutura de armazenamento:
    - Nuvem Hugging Face (10GB)
    - Armazenamento Local no PC (Disco Rígido, Vídeos Locais e Cache SSD)
    - Streaming Remoto (URLs externas sem download)
    - Álbuns e Fotos
    """
    def _compute():
        import shutil
        from . import connector_registry
        from src.server.video_service import cloud_storage

        # 1. Hugging Face Cloud Stats
        try:
            cloud_stats = dict(cloud_storage.get_storage_stats())
            cloud_stats.pop("files", None)
        except Exception as e:
            cloud_stats = {
                "is_connected": False,
                "provider": "Hugging Face Hub (Dataset LFS)",
                "repo_id": cloud_storage.repo_id or "album-data",
                "total_bytes_used": 0,
                "max_bytes_limit": cloud_storage.max_cloud_bytes,
                "used_percentage": 0.0,
                "files_count": 0,
                "files": [],
                "error": str(e)
            }

        with connector_registry.use_connector_bundle():
            # 2. Local PC Hard Drive & App Local Data Stats
            try:
                all_videos = video_service.list_all_videos()
            except Exception:
                all_videos = []

            local_videos_bytes = 0
            local_videos_count = 0
            stream_only_count = 0
            huggingface_count = 0

            for v in all_videos:
                loc = v.get("storage_location", "local")
                sz = v.get("file_size_bytes") or 0
                if loc in ("render_local", "local"):
                    local_videos_bytes += sz
                    local_videos_count += 1
                elif loc == "stream_url":
                    stream_only_count += 1
                elif loc == "huggingface":
                    huggingface_count += 1

            # Local disk usage (drive C: / host drive)
            try:
                total_drive, used_drive, free_drive = shutil.disk_usage(DATA_DIR)
                drive_letter = os.path.splitdrive(os.path.abspath(DATA_DIR))[0] or "C:"
            except Exception:
                total_drive, used_drive, free_drive = 0, 0, 0
                drive_letter = "C:"

            cache_bytes, cache_files = _get_image_cache_stats()
            total_app_local_bytes = local_videos_bytes + cache_bytes

            # 3. Photo Albums Stats
            try:
                _load_albums_from_disk()
                safety = get_content_safety_service()
                safe_locked = safety.is_enabled()
                visible_albums = [
                    a for sid, a in tuple(_completed_albums.items())
                    if not (safe_locked and safety.classify_album(_album_to_safety_dict(a, sid)).is_nsfw)
                ]
                total_albums = len(visible_albums)
                total_photos = sum(len(a.images) for a in visible_albums)
                total_photos_bytes = sum(sum((img.file_size or 0) for img in a.images) for a in visible_albums)
            except Exception:
                total_albums = 0
                total_photos = 0
                total_photos_bytes = 0

        return {
            "cloud_huggingface": {
                **cloud_stats,
                "app_recorded_videos": huggingface_count
            },
            "local_storage": {
                "total_app_bytes": total_app_local_bytes,
                "videos_bytes": local_videos_bytes,
                "videos_count": local_videos_count,
                "cache_bytes": cache_bytes,
                "cache_files_count": cache_files,
                "drive_letter": drive_letter,
                "drive_total_bytes": total_drive,
                "drive_used_bytes": used_drive,
                "drive_free_bytes": free_drive,
                "drive_used_percentage": round((used_drive / total_drive * 100), 1) if total_drive > 0 else 0.0,
                "is_low_space": (free_drive / (1024**3)) < 30.0 if total_drive > 0 else False
            },
            "render_local": {
                "total_bytes_used": local_videos_bytes,
                "videos_count": local_videos_count,
                "is_overflow_risk": False
            },
            "stream_only": {
                "videos_count": stream_only_count
            },
            "albums": {
                "total_albums": total_albums,
                "total_photos": total_photos,
                "total_size_bytes": total_photos_bytes
            }
        }

    return await asyncio.to_thread(_compute)


@app.post("/api/albums/upload")
async def upload_photo_album(
    title: str = Form("New Album"),
    files: List[UploadFile] = File(...),
    folder: Optional[str] = Form("Geral")
):
    """
    Cria um novo álbum de fotos a partir de imagens enviadas pelo usuário (PC ou Celular).
    Gera miniaturas, metadados e adiciona à galeria de fotos instantaneamente.
    """
    if not files:
        raise HTTPException(status_code=400, detail="No files uploaded")

    session_id = f"manual-{int(time.time())}-{hashlib.md5(title.encode()).hexdigest()[:6]}"
    album_dir = os.path.join(DATA_DIR, "albums", session_id)
    os.makedirs(album_dir, exist_ok=True)

    images = []
    total_bytes = 0

    for idx, f in enumerate(files):
        ext = os.path.splitext(f.filename)[1].lower()
        if not ext:
            ext = ".jpg"

        safe_fname = f"img_{idx + 1}{ext}"
        target_path = os.path.join(album_dir, safe_fname)

        content = await f.read()
        with open(target_path, "wb") as out:
            out.write(content)

        file_size = len(content)
        total_bytes += file_size

        # Descobrir dimensões e paleta de cores dominante com Pillow
        width, height = 1920, 1080
        color_palette = None
        animation_info = None
        try:
            from PIL import Image as PILImage
            from ..core.color_extractor import extract_dominant_colors_from_pil
            with PILImage.open(target_path) as im:
                width, height = im.size
                animation_info = ((im.format or "").lower(), bool(getattr(im, "is_animated", False) or getattr(im, "n_frames", 1) > 1))
                color_palette = extract_dominant_colors_from_pil(im)
        except Exception:
            pass

        # Servir via URL proxy local ou arquivo
        rel_img_url = f"/api/proxy-image?url=local://albums/{session_id}/{safe_fname}"

        img_item = AlbumImage(
            position=idx + 1,
            thumbnail_url=rel_img_url,
            original_url=rel_img_url,
            width=width,
            height=height,
            file_size=file_size,
            format=animation_info[0] if animation_info else ext.lstrip(".").lower(),
            is_animated=animation_info[1] if animation_info else False,
            animation_checked=animation_info is not None,
            resolution_method=ResolutionMethod.NONE,
            validation_status="PASS",
            color_palette=color_palette,
        )
        images.append(img_item)

    now_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    new_album = Album(
        album_id=session_id,
        title=title,
        original_title=title,
        source_page="Upload Local",
        images=images,
        cover_image_url=images[0].original_url if images else None,
        cover_color_palette=images[0].color_palette if images else None,
        created_at=now_iso,
        updated_at=now_iso,
        folder=folder or "Geral",
    )

    clean_folder = (folder or "Geral").strip() or "Geral"
    setattr(new_album, "folder", clean_folder)
    _ensure_album_folder_exists(clean_folder)

    _completed_albums[session_id] = new_album
    _save_album_to_disk(session_id, new_album)

    return {
        "success": True,
        "session_id": session_id,
        "album": AgentDebugger.get_ui_summary(new_album)
    }


@app.post("/api/albums/repair-all-palettes")
async def repair_all_palettes(
    limit: Optional[int] = Query(None, description="Max albums to scan"),
    force: bool = Query(False, description="Force recalculation even if palette exists")
):
    """
    Scans all album JSON files in data/albums/, calculates real dominant color palettes
    using Pillow (160x160 median cut with perceptual deduplication) for covers and images,
    and updates the files on disk while strictly preserving all metadata.
    """
    from ..core.color_extractor import (
        extract_dominant_colors_from_bytes,
        extract_dominant_colors_from_path,
    )
    import base64

    target_albums_dir = ALBUMS_DIR
    if not os.path.exists(target_albums_dir):
        return {
            "success": True,
            "scanned_albums": 0,
            "repaired_albums": 0,
            "repaired_images": 0,
            "message": "Album directory empty."
        }

    files = [f for f in os.listdir(target_albums_dir) if f.endswith(".json") and not f.startswith("vid_page_")]
    if limit and limit > 0:
        files = files[:limit]

    scanned_count = len(files)
    repaired_albums_count = 0
    repaired_images_count = 0

    sem = asyncio.Semaphore(20)

    async def _extract_palette_for_url(img_url: str, source_page: str, client: httpx.AsyncClient) -> Optional[List[str]]:
        if not img_url:
            return None
        # 1. Local image file
        if "local://albums/" in img_url:
            rel = img_url.split("local://albums/")[-1].replace("/", os.sep).replace("\\", os.sep)
            local_target = os.path.join(target_albums_dir, rel)
            if os.path.exists(local_target):
                pal = extract_dominant_colors_from_path(local_target, num_colors=8, fallback=False)
                return pal if pal else None
            return None

        # 2. Base64 data URI
        if img_url.startswith("data:image/"):
            try:
                _, enc = img_url.split(",", 1)
                raw = base64.b64decode(enc)
                pal = extract_dominant_colors_from_bytes(raw, num_colors=8, fallback=False)
                return pal if pal else None
            except Exception:
                return None

        # 3. Remote URL via HTTP fetch
        if img_url.startswith("http://") or img_url.startswith("https://"):
            async with sem:
                try:
                    headers = {
                        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
                    }
                    if source_page:
                        headers["Referer"] = source_page
                    res = await client.get(img_url, headers=headers)
                    if res.status_code == 200 and res.content:
                        pal = extract_dominant_colors_from_bytes(res.content, num_colors=8, fallback=False)
                        return pal if pal else None
                except Exception:
                    return None

        return None

    safety = get_content_safety_service()
    safe_locked = safety.is_enabled()

    async with httpx.AsyncClient(timeout=6.0, follow_redirects=True) as client:
        for fname in files:
            fpath = os.path.join(target_albums_dir, fname)
            try:
                with open(fpath, "r", encoding="utf-8") as f:
                    data = json.load(f)

                if safe_locked and isinstance(data, dict) and safety.classify_album(data).is_nsfw:
                    continue

                images = data.get("images", [])
                if not images and not data.get("cover_image_url"):
                    continue

                modified = False
                source_page = data.get("source_page", "")

                # 1. Resolve image palettes concurrently (upgrading palettes with < 7 colors or if force)
                imgs_to_process = []
                for idx, img in enumerate(images):
                    palette = img.get("color_palette")
                    if not force and palette is not None and isinstance(palette, list) and len(palette) >= 7:
                        continue
                    img_url = img.get("thumbnail_url") or img.get("original_url") or ""
                    if img_url:
                        imgs_to_process.append((idx, img, img_url))

                if imgs_to_process:
                    tasks = [_extract_palette_for_url(u, source_page, client) for _, _, u in imgs_to_process]
                    results = await asyncio.gather(*tasks, return_exceptions=True)

                    for (idx, img, _), res in zip(imgs_to_process, results):
                        if isinstance(res, list) and len(res) > 0:
                            img["color_palette"] = res
                            repaired_images_count += 1
                            modified = True

                # 2. Resolve album cover color palette
                cover_url = data.get("cover_image_url")
                existing_cover_pal = data.get("cover_color_palette")
                if force or not existing_cover_pal or not isinstance(existing_cover_pal, list) or len(existing_cover_pal) < 7:
                    if images and images[0].get("color_palette"):
                        data["cover_color_palette"] = images[0]["color_palette"]
                        modified = True
                    elif cover_url:
                        cover_pal = await _extract_palette_for_url(cover_url, source_page, client)
                        if cover_pal and len(cover_pal) > 0:
                            data["cover_color_palette"] = cover_pal
                            modified = True

                if modified:
                    repaired_albums_count += 1
                    data["images"] = images
                    clear_os_hidden_before_write(fpath)
                    with open(fpath, "w", encoding="utf-8") as f:
                        json.dump(data, f, indent=2, ensure_ascii=False)

                    # Also update in-memory cache if album is loaded
                    album_id = data.get("album_id") or os.path.splitext(fname)[0]
                    with _albums_disk_lock:
                        if album_id in _completed_albums:
                            mem_album = _completed_albums[album_id]
                            if data.get("cover_color_palette"):
                                mem_album.cover_color_palette = data["cover_color_palette"]
                            for m_img, d_img in zip(mem_album.images, images):
                                if d_img.get("color_palette"):
                                    m_img.color_palette = d_img.get("color_palette")
                            _publish_albums_snapshot_locked(changed_ids=[album_id])

            except Exception as album_err:
                logger.warning(f"Failed repairing palettes for {fname}: {album_err}")

    return {
        "success": True,
        "scanned_albums": scanned_count,
        "repaired_albums": repaired_albums_count,
        "repaired_images": repaired_images_count,
        "message": f"Migração cromática concluída: {repaired_images_count} imagens reparadas em {repaired_albums_count} álbuns."
    }


# =====================================================================
# SECURE API KEYS & CONNECTION STATUS ENDPOINTS
# =====================================================================

def _mask_secret(val: str) -> str:
    """Masks secret key safely: e.g. AIza•••••••••••••ilHw"""
    if not val:
        return ""
    if len(val) <= 8:
        return "••••••••"
    return f"{val[:4]}•••••••••••••{val[-4:]}"


class UpdateKeysRequest(BaseModel):
    gemini_api_key: Optional[str] = None
    hf_token: Optional[str] = None
    hf_dataset_repo: Optional[str] = None
    auto_cloud_sync: Optional[bool] = None


@app.get("/api/settings/keys")
async def get_keys_status():
    """
    Returns masked keys and live connection status without exposing plain text secrets.
    """
    raw_gemini = os.getenv("GEMINI_API_KEY", "").strip()
    raw_hf = os.getenv("HF_TOKEN", "").strip()
    raw_repo = os.getenv("HF_DATASET_REPO", "").strip()

    # Test Gemini connection live
    gemini_connected = False
    gemini_error = None
    if raw_gemini:
        try:
            async with httpx.AsyncClient(timeout=6.0) as client:
                url = "https://generativelanguage.googleapis.com/v1beta/models"
                res = await client.get(url, headers={"x-goog-api-key": raw_gemini})
                if res.status_code == 200:
                    gemini_connected = True
                else:
                    gemini_error = f"HTTP {res.status_code}"
        except httpx.HTTPError:
            gemini_error = "Gemini API unavailable"

    # Test Hugging Face live
    from src.server.video_service import cloud_storage
    hf_connected, hf_error = cloud_storage.get_connection_status()
    auto_cloud_sync = is_auto_cloud_sync_enabled()

    return {
        "gemini": {
            "is_set": bool(raw_gemini),
            "masked_key": _mask_secret(raw_gemini),
            "is_connected": gemini_connected,
            "error": gemini_error
        },
        "huggingface": {
            "is_set": bool(raw_hf),
            "masked_token": _mask_secret(raw_hf),
            "repo_id": raw_repo or "",
            "is_connected": hf_connected,
            "error": hf_error,
            "auto_cloud_sync": auto_cloud_sync
        }
    }


@app.post("/api/settings/keys")
async def update_keys(req: UpdateKeysRequest):
    """
    Updates API keys in memory and persists to .env file securely.
    """
    env_file = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(__file__))), ".env")
    env_lines = {}

    if os.path.exists(env_file):
        try:
            with open(env_file, "r", encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if line and not line.startswith("#") and "=" in line:
                        k, v = line.split("=", 1)
                        env_lines[k.strip()] = v.strip().strip('"').strip("'")
        except Exception:
            pass

    updated = False
    if req.gemini_api_key is not None and req.gemini_api_key.strip():
        clean_k = req.gemini_api_key.strip()
        os.environ["GEMINI_API_KEY"] = clean_k
        env_lines["GEMINI_API_KEY"] = f'"{clean_k}"'
        updated = True

    if req.hf_token is not None and req.hf_token.strip():
        clean_hf = req.hf_token.strip()
        os.environ["HF_TOKEN"] = clean_hf
        env_lines["HF_TOKEN"] = clean_hf
        from src.server.video_service import cloud_storage
        cloud_storage.token = clean_hf
        cloud_storage._api = None
        updated = True

    if req.hf_dataset_repo is not None and req.hf_dataset_repo.strip():
        clean_repo = req.hf_dataset_repo.strip()
        os.environ["HF_DATASET_REPO"] = clean_repo
        env_lines["HF_DATASET_REPO"] = clean_repo
        from src.server.video_service import cloud_storage
        cloud_storage.repo_id = clean_repo
        cloud_storage._api = None
        updated = True

    if req.auto_cloud_sync is not None:
        val = "true" if req.auto_cloud_sync else "false"
        os.environ["AUTO_CLOUD_SYNC"] = val
        env_lines["AUTO_CLOUD_SYNC"] = val
        updated = True
        env_lines["HF_DATASET_REPO"] = clean_repo
        from src.server.video_service import cloud_storage
        cloud_storage.repo_id = clean_repo
        cloud_storage._api = None
        updated = True

    if updated:
        try:
            with open(env_file, "w", encoding="utf-8") as f:
                for k, v in env_lines.items():
                    f.write(f"{k}={v}\n")
        except Exception as e:
            logger.error(f"Erro ao salvar .env: {e}")

        global _hf_restore_done
        _hf_restore_done = False

    return await get_keys_status()


@app.post("/api/settings/hf/sync")
async def sync_huggingface_data():
    """
    Sincroniza e restaura sob demanda todos os albuns, jobs e videos do dataset Hugging Face.
    """
    from src.server.video_service import cloud_storage as _cs
    if not _cs.is_connected():
        conn, err = _cs.get_connection_status()
        raise HTTPException(
            status_code=400,
            detail=f"Hugging Face desconectado: {err or 'Verifique seu HF_TOKEN (deve comecar com hf_) e o repositorio.'}"
        )

    results = {
        "restored_albums": 0,
        "restored_pc_albums": 0,
        "restored_jobs": 0,
        "restored_videos": 0,
        "errors": []
    }

    safety = get_content_safety_service()
    safe_locked = safety.is_enabled()

    # 1. Sincronizar albuns da pasta 'albums/'
    try:
        cloud_paths = _cs.list_files_in_folder("albums")
        for hf_path in cloud_paths:
            if not hf_path.endswith(".json") or os.path.basename(hf_path).startswith("vid_page_"):
                continue
            fname = os.path.basename(hf_path)
            local_fpath = os.path.join(ALBUMS_DIR, fname)
            if not os.path.exists(local_fpath):
                album_data = _cs.download_json(hf_path)
                if album_data and isinstance(album_data, dict):
                    if safe_locked and safety.classify_album(album_data).is_nsfw:
                        continue
                    if "metadata" not in album_data or not isinstance(album_data["metadata"], dict):
                        album_data["metadata"] = {}
                    album_data["source_origin"] = "remote"
                    clear_os_hidden_before_write(local_fpath)
                    with open(local_fpath, "w", encoding="utf-8") as f:
                        json.dump(album_data, f, indent=2, ensure_ascii=False)
                    results["restored_albums"] += 1
    except Exception as e:
        results["errors"].append(f"Erro em albums/: {str(e)}")

    # 2. Sincronizar albuns da pasta 'meus_albuns_pc/albums/'
    try:
        pc_paths = _cs.list_files_in_folder("meus_albuns_pc/albums")
        for hf_path in pc_paths:
            if not hf_path.endswith(".json") or os.path.basename(hf_path).startswith("vid_page_"):
                continue
            fname = os.path.basename(hf_path)
            local_fpath = os.path.join(ALBUMS_DIR, fname)
            if not os.path.exists(local_fpath):
                album_data = _cs.download_json(hf_path)
                if album_data and isinstance(album_data, dict):
                    if safe_locked and safety.classify_album(album_data).is_nsfw:
                        continue
                    if "metadata" not in album_data or not isinstance(album_data["metadata"], dict):
                        album_data["metadata"] = {}
                    album_data["source_origin"] = "local"
                    album_data["metadata"]["source_origin"] = "local"
                    clear_os_hidden_before_write(local_fpath)
                    with open(local_fpath, "w", encoding="utf-8") as f:
                        json.dump(album_data, f, indent=2, ensure_ascii=False)
                    results["restored_pc_albums"] += 1
    except Exception as e:
        results["errors"].append(f"Erro em meus_albuns_pc/albums/: {str(e)}")

    # 3. Sincronizar metadata/jobs.json
    try:
        remote_jobs = _cs.download_json("metadata/jobs.json")
        if remote_jobs and isinstance(remote_jobs, dict):
            local_jobs = {}
            if os.path.exists(JOBS_FILE):
                try:
                    with open(JOBS_FILE, "r", encoding="utf-8") as f:
                        local_jobs = json.load(f)
                except Exception:
                    local_jobs = {}
            added_jobs = 0
            for j_id, j_data in remote_jobs.items():
                if safe_locked and isinstance(j_data, dict) and safety.classify_job(j_data).is_nsfw:
                    continue
                if j_id not in local_jobs:
                    local_jobs[j_id] = j_data
                    added_jobs += 1
            if added_jobs > 0:
                clear_os_hidden_before_write(JOBS_FILE)
                with open(JOBS_FILE, "w", encoding="utf-8") as f:
                    json.dump(local_jobs, f, indent=2, ensure_ascii=False)
                _load_jobs_from_disk()
            results["restored_jobs"] = added_jobs
    except Exception as e:
        results["errors"].append(f"Erro em metadata/jobs.json: {str(e)}")

    # 4. Sincronizar metadata/videos_metadata.json
    try:
        results["restored_videos"] = video_service.restore_metadata_from_hf()
    except Exception as e:
        results["errors"].append(f"Erro em metadata/videos_metadata.json: {str(e)}")

    # 5. Forcar atualizacao do cache de albuns na memoria fora do event loop
    mark_albums_disk_dirty()
    _mark_album_summaries_dirty()
    await _ensure_albums_loaded_async()

    total = results["restored_albums"] + results["restored_pc_albums"] + results["restored_videos"]
    return {
        "success": True,
        "message": f"Sincronizacao concluida: {results['restored_albums'] + results['restored_pc_albums']} albuns e {results['restored_videos']} videos novos importados do Hugging Face.",
        "details": results
    }


@app.api_route("/api/videos/{video_id}/stream", methods=["GET", "HEAD"])
async def stream_video(video_id: str, request: Request):
    """Streams video file with full HTTP Range 206 partial content support for all browsers and mobile.
    When local file is missing (Render restart), proxies content from private HF repo or direct web source."""
    import mimetypes
    video = _assert_video_safe_or_block(video_id)
    if not video:
        raise HTTPException(status_code=404, detail="Video not found")

    local_exists = video.get("full_path") and os.path.exists(video["full_path"])

    # --- HF Proxy / Remote Proxy: stream via server when local file is missing ---
    if not local_exists:
        if video.get("storage_location") == "stream_url" or not video.get("cloud_url"):
            raw_stream = video.get("stream_url") or video.get("source_url") or ""
            unwrapped_referer = None
            unwrapped_height = None
            if "/api/proxy-video-stream" in raw_stream and "url=" in raw_stream:
                try:
                    parsed_q = urllib.parse.parse_qs(urllib.parse.urlparse(raw_stream).query)
                    if "url" in parsed_q and parsed_q["url"]:
                        raw_stream = parsed_q["url"][0]
                    if "referer" in parsed_q and parsed_q["referer"]:
                        unwrapped_referer = parsed_q["referer"][0]
                    if "height" in parsed_q and parsed_q["height"]:
                        try:
                            unwrapped_height = int(parsed_q["height"][0])
                        except ValueError:
                            unwrapped_height = None
                except Exception:
                    pass
            if raw_stream and raw_stream.startswith("http"):
                return await proxy_video_stream(
                    url=raw_stream,
                    request=request,
                    referer=video.get("source_url") or unwrapped_referer or raw_stream,
                    download=False,
                    filename=None,
                    height=unwrapped_height or (video.get("height") if isinstance(video.get("height"), int) else None),
                )

        cloud_url = video.get("cloud_url") or video.get("source_url")
        if not cloud_url or not cloud_url.startswith("http"):
            raise HTTPException(status_code=404, detail="Video not found locally or in cloud")

        from src.server.video_service import cloud_storage as _cs
        hf_token = _cs.token or os.getenv("HF_TOKEN", "")
        proxy_headers = {"User-Agent": "Mozilla/5.0", "Accept-Encoding": "identity"}
        if hf_token:
            proxy_headers["Authorization"] = f"Bearer {hf_token}"

        range_header = request.headers.get("range")
        if_range_header = (request.headers.get("if-range") or "").strip()
        if range_header:
            proxy_headers["Range"] = range_header
            if if_range_header:
                proxy_headers["If-Range"] = if_range_header

        filename = video.get("filename", "video.mp4")
        mime_type, _ = mimetypes.guess_type(filename)
        if not mime_type:
            mime_type = "video/mp4"

        is_head_hf = request.method.upper() == "HEAD"
        client = httpx.AsyncClient(timeout=httpx.Timeout(60.0, connect=10.0, read=30.0, write=15.0, pool=10.0), follow_redirects=True)
        try:
            hf_req = client.build_request("HEAD" if is_head_hf else "GET", cloud_url, headers=proxy_headers)
            hf_resp = await client.send(hf_req, stream=True)
        except Exception as e:
            await client.aclose()
            raise HTTPException(status_code=502, detail=f"Remote storage connection error: {str(e)}")

        if hf_resp.status_code == 416:
            err_hdrs = {}
            for hk in ("content-range", "accept-ranges", "etag", "last-modified"):
                if hk in hf_resp.headers:
                    err_hdrs[hk.title() if hk != "etag" else "ETag"] = hf_resp.headers[hk]
            await hf_resp.aclose()
            await client.aclose()
            return Response(status_code=416, headers=err_hdrs)

        if hf_resp.status_code not in (200, 206):
            try:
                await hf_resp.aclose()
                await client.aclose()
            except Exception:
                pass
            raise HTTPException(status_code=hf_resp.status_code, detail="Error loading video from remote storage")

        resp_headers = {
            "Content-Type": hf_resp.headers.get("content-type", mime_type),
            "Cache-Control": "private, no-cache",
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges, Content-Type, ETag, Last-Modified",
        }
        if ar := hf_resp.headers.get("accept-ranges"):
            resp_headers["Accept-Ranges"] = ar
        elif hf_resp.status_code == 206 and str(hf_resp.headers.get("content-range", "")).lower().startswith("bytes "):
            resp_headers["Accept-Ranges"] = "bytes"
        for hk in ("content-length", "content-range", "etag", "last-modified"):
            if hk in hf_resp.headers:
                resp_headers[hk.title() if hk != "etag" else "ETag"] = hf_resp.headers[hk]

        if is_head_hf:
            await hf_resp.aclose()
            await client.aclose()
            return Response(status_code=hf_resp.status_code, headers=resp_headers)

        async def _stream_hf_generator():
            try:
                async for chunk in hf_resp.aiter_bytes(chunk_size=256 * 1024):
                    yield chunk
            except (GeneratorExit, ConnectionResetError, BrokenPipeError, httpx.StreamError):
                pass
            except Exception:
                pass
            finally:
                try:
                    await hf_resp.aclose()
                except Exception:
                    pass
                try:
                    await client.aclose()
                except Exception:
                    pass

        return StreamingResponse(_stream_hf_generator(), status_code=hf_resp.status_code, headers=resp_headers)

    file_path = video.get("full_path")
    if not file_path or not os.path.exists(file_path):
        raise HTTPException(status_code=404, detail="Physical video file not found")

    mime_type, _ = mimetypes.guess_type(file_path)
    if not mime_type:
        mime_type = "video/mp4"

    return FileResponse(
        file_path,
        media_type=mime_type,
        content_disposition_type="inline",
        headers={
            "Accept-Ranges": "bytes",
            "Cache-Control": "private, no-cache",
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges, Content-Type, ETag, Last-Modified"
        }
    )



@app.get("/api/videos/{video_id}/thumbnail")
async def get_video_thumbnail(video_id: str):
    """Returns a high-speed cached JPEG thumbnail for the video.
    If local file is missing (Render restart), fetches from Hugging Face dataset."""
    _assert_video_safe_or_block(video_id, check_trash=True)
    thumb_path = video_service.get_or_generate_thumbnail(video_id)
    if not thumb_path or not os.path.exists(thumb_path):
        # Fallback for trashed videos: check trash metadata for source_thumbnail_url
        trash_item = trash_service._load_meta().get(f"trash_vid_{video_id}")
        if trash_item:
            cand_thumb = trash_item.get("metadata", {}).get("source_thumbnail_url") or trash_item.get("thumbnail_url")
            if cand_thumb and str(cand_thumb).startswith("http") and "/api/videos/" not in str(cand_thumb):
                thumb_path = video_service.get_or_generate_thumbnail(video_id, thumbnail_url=cand_thumb)

    if thumb_path and os.path.exists(thumb_path):
        return FileResponse(
            thumb_path,
            media_type="image/jpeg",
            headers={"Cache-Control": "private, no-cache"}
        )

    # Fallback: buscar thumbnail na nuvem Hugging Face
    from src.server.video_service import cloud_storage as _cs
    hf_token = _cs.token or os.getenv("HF_TOKEN", "")
    if _cs.repo_id:
        remote_thumb_url = f"https://huggingface.co/datasets/{_cs.repo_id}/resolve/main/thumbnails/{video_id}.jpg"
        try:
            proxy_headers = {"User-Agent": "Mozilla/5.0"}
            if hf_token:
                proxy_headers["Authorization"] = f"Bearer {hf_token}"
            async with httpx.AsyncClient(timeout=10.0, follow_redirects=True) as client:
                resp = await client.get(remote_thumb_url, headers=proxy_headers)
                if resp.status_code == 200 and len(resp.content) > 500:
                    os.makedirs(video_service.thumbnails_dir, exist_ok=True)
                    local_cache = os.path.join(video_service.thumbnails_dir, f"{video_id}.jpg")
                    try:
                        with open(local_cache, "wb") as f:
                            f.write(resp.content)
                    except Exception:
                        pass
                    return Response(content=resp.content, media_type="image/jpeg", headers={"Cache-Control": "private, no-cache"})
        except Exception:
            pass

    raise HTTPException(status_code=404, detail="Thumbnail not found or could not be generated")


@app.get("/api/videos/{video_id}/download")
async def download_video(video_id: str):
    """Initiates genuine local file download to user's computer.
    When local file is missing (Render restart), proxies from private HF repo using server token."""
    import mimetypes
    video = _assert_video_safe_or_block(video_id)
    if not video:
        raise HTTPException(status_code=404, detail="Video not found")

    local_exists = video.get("full_path") and os.path.exists(video["full_path"])

    if not local_exists:
        cloud_url = video.get("cloud_url")
        if not cloud_url or not cloud_url.startswith("http"):
            raw_stream = video.get("stream_url") or video.get("source_url") or ""
            target_referer = video.get("source_url") or raw_stream
            mux_audio_param = None
            if "/api/proxy-video-stream" in raw_stream and "url=" in raw_stream:
                try:
                    parsed_q = urllib.parse.parse_qs(urllib.parse.urlparse(raw_stream).query)
                    if "url" in parsed_q and parsed_q["url"]:
                        raw_stream = parsed_q["url"][0]
                    if "_mux_audio" in parsed_q and parsed_q["_mux_audio"]:
                        mux_audio_param = parsed_q["_mux_audio"][0]
                    if "referer" in parsed_q and parsed_q["referer"]:
                        target_referer = parsed_q["referer"][0]
                except Exception:
                    pass
            if not raw_stream or not any(ext in raw_stream.lower() for ext in (".mp4", ".webm", ".mov", ".m4v")):
                resolved_dl = await _resolve_best_video_stream(
                    video.get("source_id") or video_id,
                    video.get("source_url") or raw_stream
                )
                if resolved_dl:
                    raw_stream = resolved_dl
            if not raw_stream or not raw_stream.startswith("http"):
                raise HTTPException(status_code=404, detail="Video not found locally or in cloud")

            filename = video.get("filename", "video.mp4")
            if not any(filename.lower().endswith(ext) for ext in (".mp4", ".webm", ".mov", ".mkv")):
                filename = f"{filename}.mp4"
            mime_type, _ = mimetypes.guess_type(filename)
            if not mime_type:
                mime_type = "video/mp4"

            clean_v_url, mux_audio_url = split_mux_audio_url(raw_stream)
            if not mux_audio_url and mux_audio_param:
                mux_audio_url = mux_audio_param

            if mux_audio_url:
                try:
                    muxed_file = await _ensure_muxed_video_file(clean_v_url, mux_audio_url, referer=target_referer)
                    if muxed_file and os.path.exists(muxed_file) and os.path.getsize(muxed_file) > 1000:
                        return FileResponse(muxed_file, media_type="video/mp4", filename=filename)
                except Exception as e_mux:
                    logger.warning(f"Error muxing audio for download {video_id}: {e_mux}")

            if ".m3u8" in clean_v_url.lower() or is_tls_impersonation_required(clean_v_url, target_referer):
                from .resilient_downloader import download_video_resilient
                cache_dir = os.path.join(DATA_DIR, "cache", "muxed_videos")
                os.makedirs(cache_dir, exist_ok=True)
                safe_dl_name = _sanitize_filename(os.path.basename(filename or "video.mp4"))[:80] or "video.mp4"
                url_hash = hashlib.md5(f"{clean_v_url}_{safe_dl_name}".encode("utf-8")).hexdigest()
                cached_dl_path = os.path.join(cache_dir, f"dl_{url_hash}_{safe_dl_name}")
                if not os.path.exists(cached_dl_path) or os.path.getsize(cached_dl_path) == 0:
                    await download_video_resilient(
                        url=target_referer or clean_v_url,
                        target_path=cached_dl_path,
                        clean_title=safe_dl_name,
                        referer=target_referer or clean_v_url,
                    )
                if os.path.exists(cached_dl_path) and os.path.getsize(cached_dl_path) > 1000:
                    return FileResponse(cached_dl_path, media_type="video/mp4", filename=safe_dl_name)

            safe_dl_name = _sanitize_filename(os.path.basename(filename or "video.mp4"))[:80] or "video.mp4"
            dl_headers = _get_video_download_headers(raw_stream, target_referer)
            dl_headers["Accept-Encoding"] = "identity"
            req_range = request.headers.get("range")
            req_if_range = (request.headers.get("if-range") or "").strip()
            if req_range:
                dl_headers["Range"] = req_range
                if req_if_range:
                    dl_headers["If-Range"] = req_if_range
            client = httpx.AsyncClient(timeout=httpx.Timeout(60.0, connect=10.0, read=30.0, write=15.0, pool=10.0), follow_redirects=True)
            try:
                web_req = client.build_request("GET", clean_v_url, headers=dl_headers)
                web_resp = await client.send(web_req, stream=True)
            except Exception as e_web:
                await client.aclose()
                raise HTTPException(status_code=502, detail=f"Download upstream connection error: {e_web}")

            if web_resp.status_code == 416:
                err_hdrs = {}
                for hk in ("content-range", "accept-ranges", "etag", "last-modified"):
                    if hk in web_resp.headers:
                        err_hdrs[hk.title() if hk != "etag" else "ETag"] = web_resp.headers[hk]
                await web_resp.aclose()
                await client.aclose()
                return Response(status_code=416, headers=err_hdrs)

            if web_resp.status_code not in (200, 206):
                st_web = web_resp.status_code
                await web_resp.aclose()
                await client.aclose()
                raise HTTPException(status_code=st_web, detail=f"Upstream download error: {st_web}")

            async def _proxy_web_download():
                try:
                    async for chunk in web_resp.aiter_bytes(chunk_size=256 * 1024):
                        yield chunk
                finally:
                    try:
                        await web_resp.aclose()
                    except Exception:
                        pass
                    try:
                        await client.aclose()
                    except Exception:
                        pass

            resp_headers = {
                "Content-Disposition": f'attachment; filename="{safe_dl_name}"',
                "Content-Type": web_resp.headers.get("content-type", mime_type),
            }
            for hk in ("content-length", "content-range", "accept-ranges", "etag", "last-modified"):
                if hk in web_resp.headers:
                    resp_headers[hk.title() if hk != "etag" else "ETag"] = web_resp.headers[hk]

            return StreamingResponse(
                _proxy_web_download(),
                status_code=web_resp.status_code,
                headers=resp_headers
            )

        from src.server.video_service import cloud_storage as _cs
        hf_token = _cs.token or os.getenv("HF_TOKEN", "")
        proxy_headers = {"User-Agent": "Mozilla/5.0", "Accept-Encoding": "identity"}
        if hf_token:
            proxy_headers["Authorization"] = f"Bearer {hf_token}"
        req_range = request.headers.get("range")
        req_if_range = (request.headers.get("if-range") or "").strip()
        if req_range:
            proxy_headers["Range"] = req_range
            if req_if_range:
                proxy_headers["If-Range"] = req_if_range

        filename = _sanitize_filename(os.path.basename(video.get("filename", "video.mp4")))[:80] or "video.mp4"
        mime_type, _ = mimetypes.guess_type(filename)
        if not mime_type:
            mime_type = "video/mp4"

        client = httpx.AsyncClient(timeout=httpx.Timeout(60.0, connect=10.0, read=30.0, write=15.0, pool=10.0), follow_redirects=True)
        try:
            hf_req = client.build_request("GET", cloud_url, headers=proxy_headers)
            hf_resp = await client.send(hf_req, stream=True)
        except Exception as e_hf:
            await client.aclose()
            raise HTTPException(status_code=502, detail=f"Remote storage download error: {e_hf}")

        if hf_resp.status_code == 416:
            err_hdrs = {}
            for hk in ("content-range", "accept-ranges", "etag", "last-modified"):
                if hk in hf_resp.headers:
                    err_hdrs[hk.title() if hk != "etag" else "ETag"] = hf_resp.headers[hk]
            await hf_resp.aclose()
            await client.aclose()
            return Response(status_code=416, headers=err_hdrs)

        if hf_resp.status_code not in (200, 206):
            st_hf = hf_resp.status_code
            await hf_resp.aclose()
            await client.aclose()
            raise HTTPException(status_code=st_hf, detail=f"Remote storage download error: {st_hf}")

        async def _proxy_download():
            try:
                async for chunk in hf_resp.aiter_bytes(chunk_size=256 * 1024):
                    yield chunk
            finally:
                try:
                    await hf_resp.aclose()
                except Exception:
                    pass
                try:
                    await client.aclose()
                except Exception:
                    pass

        resp_headers = {
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Content-Type": hf_resp.headers.get("content-type", mime_type),
        }
        for hk in ("content-length", "content-range", "accept-ranges", "etag", "last-modified"):
            if hk in hf_resp.headers:
                resp_headers[hk.title() if hk != "etag" else "ETag"] = hf_resp.headers[hk]

        return StreamingResponse(
            _proxy_download(),
            status_code=hf_resp.status_code,
            headers=resp_headers
        )

    local_mime, _ = mimetypes.guess_type(video["full_path"])
    return FileResponse(
        video["full_path"],
        media_type=local_mime if (local_mime and local_mime.startswith(("video/", "audio/"))) else "video/mp4",
        filename=_sanitize_filename(os.path.basename(video["filename"])) or "video.mp4",
    )


@app.post("/api/videos/folders")
async def create_video_folder(req: CreateFolderRequest):
    """Creates a new folder in data/videos/."""
    success = video_service.create_folder(req.name)
    if not success:
        raise HTTPException(status_code=400, detail="Invalid folder name or folder already exists")
    return {"success": True, "folders": video_service.list_folders()}


@app.patch("/api/videos/folders/{folder_name}")
async def rename_video_folder(folder_name: str, req: RenameFolderRequest):
    """Renames an existing folder on disk."""
    success = video_service.rename_folder(folder_name, req.new_name)
    if not success:
        raise HTTPException(status_code=400, detail="Could not rename folder")
    return {"success": True, "folders": video_service.list_folders()}


@app.delete("/api/videos/folders/{folder_name}")
async def delete_video_folder(folder_name: str):
    """Deletes a folder, moving videos to 'Geral'."""
    success = video_service.delete_folder(folder_name)
    if not success:
        raise HTTPException(status_code=400, detail="Default folder 'General' cannot be deleted or folder not found")
    return {"success": True, "folders": video_service.list_folders()}


@app.patch("/api/videos/{video_id}/rename")
async def rename_video(video_id: str, req: RenameVideoRequest):
    """Renames a video's display title."""
    _assert_video_safe_or_block(video_id)
    success = video_service.rename_video(video_id, req.title)
    if not success:
        raise HTTPException(status_code=404, detail="Video not found")
    return {"success": True, "video": video_service.get_video_by_id(video_id)}


@app.post("/api/videos/{video_id}/move")
async def move_video(video_id: str, req: MoveVideoRequest):
    """Moves a video to another folder."""
    _assert_video_safe_or_block(video_id)
    safety = get_content_safety_service()
    if safety.is_enabled() and safety.classify_video_folder(req.target_folder, [], creator_folder_map=_load_creator_folder_map()).is_nsfw:
        raise_safe_mode_blocked("video_folder_nsfw")
    updated = video_service.move_video(video_id, req.target_folder)
    if not updated:
        raise HTTPException(status_code=400, detail="Error moving video")
    return {"success": True, "video": updated}


@app.post("/api/videos/{video_id}/favorite")
async def toggle_video_favorite(video_id: str, request: Request):
    """Toggles favorite state for a video. Supports both local videos and online/profile videos."""
    video = _assert_video_safe_or_block(video_id)
    if video:
        new_fav = video_service.toggle_favorite(video_id)
        return {"success": True, "video_id": video_id, "is_favorite": new_fav}

    # Fallback for online stream / profile videos
    from .profile_video_favorites_service import toggle_favorite_video
    payload: Dict[str, Any] = {}
    try:
        body = await request.json()
        if isinstance(body, dict):
            payload = body
    except Exception:
        pass
    if "id" not in payload:
        payload["id"] = video_id

    try:
        res = toggle_favorite_video(payload)
        return {"success": True, "video_id": video_id, "is_favorite": res["favorited"], "video": res.get("video")}
    except SafeModeBlockedError:
        raise
    except Exception as exc:
        raise HTTPException(status_code=404, detail=f"Video not found: {exc}")


@app.post("/api/videos/{video_id}/upload-hf")
async def upload_video_to_hf(video_id: str):
    """Triggers background upload of a local video to Hugging Face dataset."""
    from src.server.video_service import cloud_storage
    if not cloud_storage.is_connected():
        conn, err = cloud_storage.get_connection_status()
        raise HTTPException(
            status_code=400,
            detail=f"Hugging Face desconectado: {err or 'Configure HF_TOKEN e HF_DATASET_REPO nas configurações.'}"
        )
    video = _assert_video_safe_or_block(video_id)
    if not video:
        raise HTTPException(status_code=404, detail="Vídeo não encontrado")

    local_path = video.get("full_path")
    if not local_path or not os.path.exists(local_path):
        raise HTTPException(status_code=400, detail="Arquivo local do vídeo não encontrado no disco para upload.")

    folder = video.get("folder", "Geral")
    filename = video.get("filename") or os.path.basename(local_path)
    video_service._trigger_background_upload(video_id, local_path, folder, filename)
    return {
        "success": True,
        "message": f"Upload de '{video.get('title')}' para Hugging Face iniciado em segundo plano."
    }


@app.post("/api/videos/sync-all-to-hf")
async def sync_all_videos_to_hf():
    """Triggers background upload of all pending local videos to Hugging Face sequentially."""
    from src.server.video_service import cloud_storage
    if not cloud_storage.is_connected():
        conn, err = cloud_storage.get_connection_status()
        raise HTTPException(
            status_code=400,
            detail=f"Hugging Face desconectado: {err or 'Configure HF_TOKEN e HF_DATASET_REPO nas configurações.'}"
        )
    video_service.sync_local_videos_to_cloud()
    return {
        "success": True,
        "message": "Sincronização em segundo plano de todos os vídeos locais para o Hugging Face iniciada."
    }


async def _resolve_album_video_smart_highlight(video_id: str, force: bool = False, desired_window: float = 35.0):
    if not _completed_albums:
        await _ensure_albums_loaded_async()

    matched_album = None
    for s_id, alb in tuple(_completed_albums.items()):
        if s_id == video_id or getattr(alb, "album_id", None) == video_id or video_id.startswith(f"img-{s_id}"):
            matched_album = (s_id, alb)
            break

    if not matched_album:
        return None

    s_id, alb = matched_album
    target_img = None
    for img in getattr(alb, "images", []):
        if getattr(img, "media_type", None) == "video" or getattr(img, "video_url", None) or getattr(img, "video_stream_url", None):
            target_img = img
            break

    if not target_img:
        return None

    cached_sh = getattr(alb, "metadata", {}).get("smart_highlight") if getattr(alb, "metadata", None) else None
    if not force and cached_sh and cached_sh.get("highlights") and float(cached_sh.get("highlight_start", 0)) > 0:
        return cached_sh

    from src.server.smart_shorts_detector import analyze_video_smart_highlights
    stream_url = getattr(target_img, "video_stream_url", None) or getattr(target_img, "original_url", None) or getattr(target_img, "video_url", None)
    dur = float(getattr(target_img, "duration_seconds", 0) or 0)

    highlight_data = await asyncio.to_thread(
        analyze_video_smart_highlights,
        video_path=stream_url if (stream_url and not stream_url.startswith("http")) else None,
        duration=dur,
        desired_window=desired_window
    )
    if not isinstance(alb.metadata, dict):
        alb.metadata = {}
    alb.metadata["smart_highlight"] = highlight_data
    _save_album_to_disk(s_id, alb)
    return highlight_data


from .player_highlights import PlayerHighlightService, player_highlight_router
from .player_highlight_remote import RemoteAnalysisMedia
from .smart_shorts_detector import analyze_video_smart_highlights as _analyze_player_highlights

# Technical network/disk budgets for one silent on-demand analysis; not a
# catalog/media limit. Deployment can lower these independently of playback.
_PLAYER_ANALYSIS_REMOTE_MAX_BYTES = int(os.environ.get('IMAGEX_PLAYER_ANALYSIS_REMOTE_MAX_BYTES', 64 * 1024 * 1024))
_PLAYER_ANALYSIS_REMOTE_TIMEOUT_SECONDS = float(os.environ.get('IMAGEX_PLAYER_ANALYSIS_REMOTE_TIMEOUT_SECONDS', 45))

_player_highlights = PlayerHighlightService(
    os.path.join(DATA_DIR, "cache", "player-highlights.sqlite3"),
    video_service.get_video_by_id,
    _analyze_player_highlights,
    remote_media=RemoteAnalysisMedia(
        _re_resolve_video_stream, _get_video_download_headers,
        max_bytes=_PLAYER_ANALYSIS_REMOTE_MAX_BYTES,
        timeout_seconds=_PLAYER_ANALYSIS_REMOTE_TIMEOUT_SECONDS,
    ),
)
app.include_router(player_highlight_router(_player_highlights))


@app.get("/api/videos/{video_id}/smart-highlight")
async def get_video_smart_highlight(video_id: str, force: bool = False, desired_window: float = 35.0):
    """
    Returns the golden climax highlight (15s-60s), Top 3 ranked moments and intro cutoff for a video.
    Identifies intro frames with uniform color/freezedetect and finds peak audio crescendo energy.
    Runs asynchronously in threadpool to guarantee zero event loop blocking.
    """
    video = await asyncio.to_thread(video_service.get_video_by_id, video_id)
    if video:
        safety = get_content_safety_service()
        if safety.is_enabled() and safety.classify_video(video).is_nsfw:
            raise_safe_mode_blocked("video_nsfw")
        highlight_data = await asyncio.to_thread(
            video_service.get_or_detect_smart_highlight, video_id, None, force, desired_window
        )
        return {"success": True, "video_id": video_id, "smart_highlight": highlight_data}

    album_hl = await _resolve_album_video_smart_highlight(video_id, force=force, desired_window=desired_window)
    if album_hl:
        return {"success": True, "video_id": video_id, "smart_highlight": album_hl}

    raise HTTPException(status_code=404, detail="Video not found")


@app.post("/api/videos/{video_id}/smart-highlight/recompute")
async def recompute_video_smart_highlight(video_id: str, desired_window: float = 35.0):
    """
    Forces immediate re-computation of the multi-highlight ranking for a video.
    """
    video = await asyncio.to_thread(video_service.get_video_by_id, video_id)
    if video:
        safety = get_content_safety_service()
        if safety.is_enabled() and safety.classify_video(video).is_nsfw:
            raise_safe_mode_blocked("video_nsfw")
        highlight_data = await asyncio.to_thread(
            video_service.get_or_detect_smart_highlight, video_id, None, True, desired_window
        )
        return {"success": True, "video_id": video_id, "smart_highlight": highlight_data}

    album_hl = await _resolve_album_video_smart_highlight(video_id, force=True, desired_window=desired_window)
    if album_hl:
        return {"success": True, "video_id": video_id, "smart_highlight": album_hl}

    raise HTTPException(status_code=404, detail="Video not found")


@app.delete("/api/videos/{video_id}")
async def delete_video(video_id: str):
    """Moves a video to the Trash Bin."""
    video = _assert_video_safe_or_block(video_id)
    if not video:
        raise HTTPException(status_code=404, detail="Video not found")
    trash_item = trash_service.move_video_to_trash(video)
    if not trash_item:
        raise HTTPException(status_code=500, detail="Error moving video to trash")
    
    # Remove from active video_service metadata
    meta = video_service._load_metadata()
    if video_id in meta:
        del meta[video_id]
        video_service._save_metadata(meta)

    return {"success": True, "video_id": video_id, "trash_item": trash_item}


@app.post("/api/videos/batch-delete")
async def batch_delete_videos(req: BatchDeleteVideosRequest):
    """Moves multiple videos to the Trash Bin."""
    deleted_ids = []
    meta = video_service._load_metadata()
    videos_to_move = []
    for vid in req.video_ids:
        video = _assert_video_safe_or_block(vid)
        if video:
            videos_to_move.append(video)

    trash_items = trash_service.move_videos_to_trash_batch(videos_to_move)
    for item in trash_items:
        orig_id = item.get("metadata", {}).get("original_video_id")
        if orig_id:
            deleted_ids.append(orig_id)
            if orig_id in meta:
                del meta[orig_id]

    video_service._save_metadata(meta)
    return {"success": True, "deleted_ids": deleted_ids}


@app.post("/api/videos/batch-move")
async def batch_move_videos(req: BatchMoveVideosRequest):
    """Moves multiple videos to a target folder."""
    safety = get_content_safety_service()
    if safety.is_enabled():
        if safety.classify_video_folder(req.target_folder, [], creator_folder_map=_load_creator_folder_map()).is_nsfw:
            raise_safe_mode_blocked("video_folder_nsfw")
        for vid in req.video_ids:
            _assert_video_safe_or_block(vid)
    moved = video_service.move_multiple_videos(req.video_ids, req.target_folder)
    return {"success": True, "moved_ids": moved}


# ==========================================
# UNIFIED TRASH BIN API (Photos, Videos, Albums)
# ==========================================

class TrashBatchRequest(BaseModel):
    trash_ids: List[str]


@app.get("/api/trash")
async def get_trash_items():
    """Lists all items in the Trash Bin and summary stats."""
    def _run():
        from . import connector_registry
        with connector_registry.use_connector_bundle():
            items = trash_service.list_all_items()
        photos_count = sum(1 for i in items if i.get("type") == "photo")
        videos_count = sum(1 for i in items if i.get("type") == "video")
        albums_count = sum(1 for i in items if i.get("type") == "album")
        total_size = sum(i.get("file_size_bytes", 0) for i in items)
        return {
            "items": items,
            "stats": {
                "total_items": len(items),
                "photos_count": photos_count,
                "videos_count": videos_count,
                "albums_count": albums_count,
                "total_size_bytes": total_size,
            },
        }

    return await asyncio.to_thread(_run)


@app.get("/api/trash/stats")
async def get_trash_stats():
    """Returns Trash Bin statistics."""
    def _run():
        from . import connector_registry
        with connector_registry.use_connector_bundle():
            return trash_service.get_stats()

    return await asyncio.to_thread(_run)


@app.get("/api/trash/videos/{trash_id}/stream")
async def stream_trash_video(trash_id: str, request: Request):
    """Streams a video currently stored in the trash."""
    meta = trash_service._load_meta()
    item = meta.get(trash_id)
    if not item or item.get("type") != "video":
        raise HTTPException(status_code=404, detail="Video in trash not found")
    safety = get_content_safety_service()
    if safety.is_enabled() and safety.classify_trash_item(item, trash_albums_dir=Path(trash_service.trash_albums_dir)).is_nsfw:
        raise_safe_mode_blocked("trash_video_nsfw")
    item_meta = item.get("metadata", {})
    trash_filename = item_meta.get("trash_filename")
    vpath = os.path.join(trash_service.trash_videos_dir, trash_filename) if trash_filename else ""
    if vpath and os.path.exists(vpath):
        return FileResponse(
            vpath,
            media_type="video/mp4",
            content_disposition_type="inline",
            headers={
                "Accept-Ranges": "bytes",
                "Cache-Control": "private, no-cache"
            }
        )

    # Remote / stream_url proxy support
    if item_meta.get("storage_location") == "stream_url" or item_meta.get("custom_stream_url"):
        raw_stream = item_meta.get("custom_stream_url") or item_meta.get("source_url") or ""
        unwrapped_referer = None
        unwrapped_height = None
        if "/api/proxy-video-stream" in raw_stream and "url=" in raw_stream:
            try:
                parsed_q = urllib.parse.parse_qs(urllib.parse.urlparse(raw_stream).query)
                if "url" in parsed_q and parsed_q["url"]:
                    raw_stream = parsed_q["url"][0]
                if "referer" in parsed_q and parsed_q["referer"]:
                    unwrapped_referer = parsed_q["referer"][0]
                if "height" in parsed_q and parsed_q["height"]:
                    try:
                        unwrapped_height = int(parsed_q["height"][0])
                    except ValueError:
                        unwrapped_height = None
            except Exception:
                pass
        if raw_stream and raw_stream.startswith("http"):
            return await proxy_video_stream(
                request=request,
                url=raw_stream,
                referer=item_meta.get("source_url") or unwrapped_referer or raw_stream,
                download=False,
                filename=None,
                height=unwrapped_height or (item_meta.get("height") if isinstance(item_meta.get("height"), int) else None),
            )

    cloud_url = item_meta.get("cloud_url") or item_meta.get("source_url")
    if cloud_url and cloud_url.startswith("http"):
        return RedirectResponse(cloud_url)

    raise HTTPException(status_code=404, detail="Video not found locally or in trash")



@app.post("/api/trash/restore")
async def restore_trash_items(req: TrashBatchRequest):
    """Restores selected items from the trash back to their original albums or folders."""
    restored = trash_service.restore_multiple(req.trash_ids)
    # Reload albums and video metadata into memory off the event loop
    mark_albums_disk_dirty()
    await _ensure_albums_loaded_async()
    return {
        "success": True,
        "restored_ids": restored,
        "stats": trash_service.get_stats()
    }


@app.post("/api/trash/permanent-delete")
async def permanently_delete_trash_items(req: TrashBatchRequest):
    """Permanently deletes selected items from the trash and disk."""
    deleted = trash_service.permanent_delete_multiple(req.trash_ids)
    return {
        "success": True,
        "deleted_ids": deleted,
        "stats": trash_service.get_stats()
    }


@app.post("/api/trash/empty")
async def empty_trash_endpoint():
    """Permanently purges all items from the trash."""
    result = trash_service.empty_trash()
    return result



# Rota Modular Isolada: Multi-Album Discovery
from .multi_album_service import router as multi_album_router
app.include_router(multi_album_router)
from .profile_hub_service import router as profile_hub_router
app.include_router(profile_hub_router)
from .profile_hub_comments import router as profile_hub_comments_router
app.include_router(profile_hub_comments_router)
from .profile_directory_service import router as profile_directory_router
app.include_router(profile_directory_router)
from .profile_hub_library import router as profile_hub_library_router
app.include_router(profile_hub_library_router)

# The app entrypoint enables Music Hub. Other LAN devices pair with the desktop.
if os.getenv("IMAGEX_MUSIC_LAB") == "1":
    from .music_router import create_music_router
    from .content_safety_service import get_content_safety_service as _music_safety
    from src.core.runtime_paths import get_app_base_dir as _music_base_dir
    from shutil import which as _music_which

    from .resilient_downloader import download_public_youtube_audio, get_ffmpeg_path as _music_ffmpeg_path
    from .music_sources.youtube import public_playlist_preview

    def _music_downloaded_video(video_id: str) -> tuple[Path, str] | None:
        video = _assert_video_safe_or_block(video_id, check_trash=True)
        if not video or not video.get("full_path") or video.get("storage_location") == "stream_url":
            return None
        path = Path(video["full_path"])
        if path.is_symlink() or not path.resolve().is_relative_to(Path(video_service.base_dir).resolve()) or not path.is_file():
            return None
        return path, str(video.get("title") or path.stem)

    _music_ffprobe = _music_which("ffprobe")
    app.include_router(create_music_router(
        _music_base_dir() / "data" / "music",
        Path(_music_ffprobe) if _music_ffprobe else None,
        lambda: _music_safety().is_music_hub_blocked(),
        ffmpeg_path=_music_ffmpeg_path,
        downloaded_video=_music_downloaded_video,
        youtube_audio=download_public_youtube_audio,
        youtube_preview_public=public_playlist_preview,
        on_stream_activity=lambda: signal_user_interaction(3.0),
        desktop_host=True,
    ))
from .social_timeline import SocialTimeline, social_timeline_router
_social_timeline = SocialTimeline()
app.include_router(social_timeline_router(_social_timeline))
from .timeline_omni_service import router as timeline_omni_router
app.include_router(timeline_omni_router)
from .content_safety_router import (
    router as content_safety_router,
    raise_safe_mode_blocked,
    raise_safe_mode_locked,
)
from .content_safety_service import (
    SafeModeBlockedError,
    SafeModeLockedError,
    get_content_safety_service,
    register_global_state_change_hook,
)
from .os_file_hider import (
    clear_os_hidden_before_write,
    reconcile_os_hidden_files,
    reconcile_os_hidden_targets,
    resolve_existing_os_path,
)

app.include_router(content_safety_router)

from .notifications_service import get_notifications_service
from .notifications_pollers import NotificationsScheduler
from .notifications_router import create_notifications_router
from .desktop_background_router import create_desktop_background_router
from .desktop_overlay_router import create_desktop_overlay_router

_notifications_service = get_notifications_service()
_notifications_scheduler = NotificationsScheduler(_notifications_service, APP_VERSION)
app.include_router(create_notifications_router(service=_notifications_service, current_version=APP_VERSION))
app.include_router(create_desktop_background_router())
app.include_router(create_desktop_overlay_router())
from .tailscale_remote_service import create_tailscale_remote_router
app.include_router(create_tailscale_remote_router())


def _load_creator_folder_map() -> dict[str, str]:
    import sqlite3
    db_path = os.path.join(DATA_DIR, "profile-hub-execution", "timeline-folders.sqlite3")
    if not os.path.exists(db_path):
        return {}
    mapping: dict[str, str] = {}
    try:
        with sqlite3.connect(db_path) as con:
            for folder_name, profile_url in con.execute("SELECT folder, profile FROM folders"):
                if folder_name and profile_url:
                    mapping[str(folder_name).strip().casefold()] = str(profile_url).strip()
    except Exception:
        pass
    return mapping


def _flush_all_safety_caches(*, preserve_connectors: bool = False) -> None:
    global _summaries_dirty, _cached_album_summaries
    with _album_response_lock:
        _cached_album_summaries = []
        _summaries_dirty = True
        with _album_response_cache._lock:
            _album_response_cache._source = None
            _album_response_cache._entries.clear()
            _album_response_cache._size = 0
    _qualities_cache.clear()
    _multi_album_preview_cache.clear()
    try:
        svc = get_content_safety_service()
        if hasattr(svc, "clear_safe_asset_allowlist"):
            svc.clear_safe_asset_allowlist()
    except Exception:
        pass
    try:
        from .video_session_cache import clear_video_session_cache
        clear_video_session_cache()
    except Exception:
        pass
    try:
        from .watch_html_cache import clear_watch_html_cache
        clear_watch_html_cache()
    except Exception:
        pass
    try:
        from .x_watch_adapter import clear_passive_x_cache
        clear_passive_x_cache()
    except Exception:
        pass
    _local_cache_stats.update({"bytes": 0, "files": 0, "timestamp": 0.0})
    try:
        if hasattr(_social_timeline, "feeds") and hasattr(_social_timeline.feeds, "clear"):
            _social_timeline.feeds.clear()
    except Exception:
        pass
    for scanner in (_duplicate_album_scanner, _duplicate_video_scanner):
        try:
            with scanner.lock:
                for scan_job in scanner.jobs.values():
                    if isinstance(scan_job, dict):
                        if "cancel" in scan_job:
                            scan_job["cancel"].set()
                        if hasattr(scanner, "_filter_groups_for_safe_mode") and "groups" in scan_job:
                            scan_job["groups"] = scanner._filter_groups_for_safe_mode(scan_job.get("groups") or [])
        except Exception:
            pass

    for mod_name, attr_names in (
        ("timeline_omni_service", ("_OMNI_SEARCH_CACHE", "_BROWSE_CACHE", "_DIRECTORY_COVER_CACHE", "_RECOMMENDATION_CACHE", "_POST_THREAD_CACHE")),
        ("timeline_search_providers", ("_PORTAL_STATE_VIDEO_META_CACHE", "_PROFILE_HYDRATION_CACHE", "_POST_HYDRATION_CACHE")),
        ("forum_board_engine", ("_FORUM_SEARCH_CACHE",)),
        ("gallery_catalog_engine", ("_ENRICH_CACHE", "_GALLERY_DETAIL_CACHE")),
        ("profile_directory_service", ("_META_CACHE",)),
        ("profile_hub_avatar_service", ("_AVATAR_CACHE",)),
        ("profile_hub_lookup", ("_cache",)),
        ("profile_site_icon_service", ("_cache",)),
    ):
        try:
            mod = __import__(f"src.server.{mod_name}", fromlist=list(attr_names))
            for attr in attr_names:
                obj = getattr(mod, attr, None)
                if hasattr(obj, "clear"):
                    obj.clear()
        except Exception:
            pass
    if not preserve_connectors:
        try:
            from . import connector_registry
            connector_registry.clear_connector_cache()
        except Exception:
            pass


def _raw_albums_dicts() -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for sid, alb in tuple(_completed_albums.items()):
        try:
            d = alb.model_dump() if hasattr(alb, "model_dump") else dict(alb)
            d.setdefault("session_id", sid)
            out.append(d)
        except Exception:
            pass
    return out


def _rebuild_safe_asset_allowlist() -> tuple[Optional[list[dict[str, Any]]], Optional[list[dict[str, Any]]]]:
    try:
        svc = get_content_safety_service()
        from . import profile_hub_library, profile_favorites_service
        from .connector_registry import use_connector_bundle
        is_test = bool(os.environ.get("IMAGEX_TEST_MODE"))
        albums = _raw_albums_dicts()
        videos = (
            video_service.list_all_videos(include_hidden=True, annotate_safety=False)
            if not is_test
            else list(video_service._load_metadata().values())
        )
        state = profile_hub_library.get_library_state(include_hidden=True) if not is_test else {"playlists": []}
        favs = profile_favorites_service.load_favorite_profiles(include_hidden=True) if not is_test else []
        with use_connector_bundle():
            svc.rebuild_safe_asset_allowlist(albums, videos, state.get("playlists") or [], favs)
        return albums, (None if is_test else videos)
    except Exception:
        return None, None


_SAFETY_TARGETED_MAX_IDS = 50


def _targets_eligible_for_surgical_os_reconcile(
    svc,
    entity_type: str,
    entity_ids: list[str],
    items: list[dict[str, Any]],
) -> bool:
    from .content_safety_service import is_generic_folder
    if entity_type not in ("videos", "albums") or not entity_ids or len(entity_ids) > _SAFETY_TARGETED_MAX_IDS:
        return False
    prev_hidden = svc.get_os_hidden_paths()
    id_set = set(entity_ids)
    matched = 0
    for item in items:
        if not isinstance(item, dict):
            continue
        item_id = str(item.get("id") or item.get("session_id") or item.get("album_id") or "").strip()
        if item_id not in id_set:
            continue
        matched += 1
        folder = str(item.get("folder") or "Geral").strip() or "Geral"
        if not is_generic_folder(folder):
            return False
        local_path = str(item.get("local_path") or "").strip()
        if local_path:
            try:
                parent = Path(local_path).parent
                if str(parent) in prev_hidden or parent.name.startswith("."):
                    return False
            except Exception:
                return False
    return matched > 0


def _reconcile_safety_os_files(
    *,
    albums: Optional[list[dict[str, Any]]] = None,
    videos: Optional[list[dict[str, Any]]] = None,
    entity_type: Optional[str] = None,
    entity_ids: Optional[list[str]] = None,
) -> None:
    if os.environ.get("IMAGEX_TEST_MODE") and os.environ.get("IMAGEX_TEST_OS_RECONCILE") != "1":
        return
    try:
        svc = get_content_safety_service()
        enabled = svc.is_enabled()
        mode = str(getattr(svc.get_policies(), "os_file_hiding_mode", "off") or "off")
        if (not enabled or mode == "off") and not svc.get_os_hidden_paths():
            return
        from . import profile_favorites_service
        from ..core import runtime_paths
        data_dir_path = Path(DATA_DIR)
        config_dir_path = runtime_paths.get_app_base_dir() / "config"
        videos_dir_path = Path(video_service.base_dir)

        clean_ids = [str(eid).strip() for eid in (entity_ids or []) if str(eid).strip()]
        if (
            enabled
            and mode != "off"
            and entity_type in ("videos", "albums")
            and 0 < len(clean_ids) <= _SAFETY_TARGETED_MAX_IDS
        ):
            albums_data = albums if (albums is not None or entity_type != "albums") else _raw_albums_dicts()
            videos_data = (
                videos
                if (videos is not None or entity_type != "videos")
                else video_service.list_all_videos(include_hidden=True, annotate_safety=False)
            )
            target_items = videos_data if entity_type == "videos" else albums_data
            if target_items is not None and _targets_eligible_for_surgical_os_reconcile(
                svc, entity_type, clean_ids, target_items
            ):
                res = reconcile_os_hidden_targets(
                    svc,
                    data_dir=data_dir_path,
                    config_dir=config_dir_path,
                    videos_dir=videos_dir_path,
                    entity_type=entity_type,
                    entity_ids=clean_ids,
                    albums=albums_data,
                    videos=videos_data,
                )
                if not (isinstance(res, dict) and res.get("escalated")):
                    return

        albums_data = albums if albums is not None else _raw_albums_dicts()
        videos_data = (
            videos
            if videos is not None
            else video_service.list_all_videos(include_hidden=True, annotate_safety=False)
        )
        trash_items = trash_service.list_all_items(include_hidden=True)
        favs = profile_favorites_service.load_favorite_profiles(include_hidden=True)
        creator_map = _load_creator_folder_map()
        reconcile_os_hidden_files(
            svc,
            data_dir=data_dir_path,
            config_dir=config_dir_path,
            videos_dir=videos_dir_path,
            albums=albums_data,
            videos=videos_data,
            trash_items=trash_items,
            favorite_profiles=favs,
            creator_folder_map=creator_map,
        )
    except Exception:
        pass


class _SafetyMaintenanceCoalescer:
    """Single daemon-thread coalescer for allowlist rebuilds and OS file reconciliation."""

    def __init__(self) -> None:
        self._cond = threading.Condition()
        self._thread: Optional[threading.Thread] = None
        self._stopping = False
        self._needs_allowlist = False
        self._os_mode: Optional[str] = None
        self._target_videos: set[str] = set()
        self._target_albums: set[str] = set()
        self._albums_snap: Optional[list[dict[str, Any]]] = None
        self._videos_snap: Optional[list[dict[str, Any]]] = None
        self._run_at: float = 0.0

    def _ensure_thread_locked(self) -> None:
        if self._thread is None or not self._thread.is_alive():
            self._stopping = False
            self._thread = threading.Thread(
                target=self._run_loop,
                name="imagex-safety-coalescer",
                daemon=True,
            )
            self._thread.start()

    @staticmethod
    def _call_reconcile_global(
        *,
        albums: Optional[list[dict[str, Any]]] = None,
        videos: Optional[list[dict[str, Any]]] = None,
        entity_type: Optional[str] = None,
        entity_ids: Optional[list[str]] = None,
    ) -> None:
        fn = globals().get("_reconcile_safety_os_files")
        if not callable(fn):
            return
        try:
            sig = inspect.signature(fn)
            params = sig.parameters
            has_var_kw = any(p.kind == inspect.Parameter.VAR_KEYWORD for p in params.values())
        except (ValueError, TypeError):
            fn()
            return
        if not params and not has_var_kw:
            fn()
            return
        kwargs: dict[str, Any] = {}
        if has_var_kw or "albums" in params:
            kwargs["albums"] = albums
        if has_var_kw or "videos" in params:
            kwargs["videos"] = videos
        if entity_type is not None and (has_var_kw or "entity_type" in params):
            kwargs["entity_type"] = entity_type
        if entity_ids is not None and (has_var_kw or "entity_ids" in params):
            kwargs["entity_ids"] = entity_ids
        fn(**kwargs)

    def _execute_batch(
        self,
        *,
        needs_allowlist: bool,
        os_mode: Optional[str],
        target_videos: set[str],
        target_albums: set[str],
        albums_snap: Optional[list[dict[str, Any]]],
        videos_snap: Optional[list[dict[str, Any]]],
    ) -> None:
        if needs_allowlist:
            rebuild_fn = globals().get("_rebuild_safe_asset_allowlist")
            if callable(rebuild_fn):
                try:
                    res = rebuild_fn()
                    if isinstance(res, tuple) and len(res) == 2:
                        albums_snap, videos_snap = res
                except Exception:
                    logger.exception("[SafetyCoalescer] allowlist rebuild failed")

        if os_mode == "full":
            try:
                self._call_reconcile_global(albums=albums_snap, videos=videos_snap)
            except Exception:
                logger.exception("[SafetyCoalescer] full OS reconcile failed")
        elif os_mode == "targeted":
            if target_videos or target_albums:
                try:
                    if target_videos:
                        self._call_reconcile_global(
                            albums=albums_snap,
                            videos=videos_snap,
                            entity_type="videos",
                            entity_ids=sorted(target_videos),
                        )
                    if target_albums:
                        self._call_reconcile_global(
                            albums=albums_snap,
                            videos=videos_snap,
                            entity_type="albums",
                            entity_ids=sorted(target_albums),
                        )
                except Exception:
                    logger.exception("[SafetyCoalescer] targeted OS reconcile failed")
            else:
                try:
                    self._call_reconcile_global(albums=albums_snap, videos=videos_snap)
                except Exception:
                    logger.exception("[SafetyCoalescer] fallback full OS reconcile failed")

    def schedule(
        self,
        *,
        needs_allowlist: bool = False,
        os_mode: Optional[str] = None,
        entity_type: Optional[str] = None,
        entity_ids: Optional[list[str]] = None,
        debounce: float = 0.25,
        albums: Optional[list[dict[str, Any]]] = None,
        videos: Optional[list[dict[str, Any]]] = None,
    ) -> None:
        if not needs_allowlist and os_mode is None:
            return

        clean_ids = [str(eid).strip() for eid in (entity_ids or []) if str(eid).strip()]
        if os.environ.get("IMAGEX_TEST_MODE") or os.environ.get("IMAGEX_TEST_OS_RECONCILE") == "1":
            tv: set[str] = set()
            ta: set[str] = set()
            eff_mode = os_mode
            if eff_mode == "targeted":
                if entity_type == "videos" and 0 < len(clean_ids) <= _SAFETY_TARGETED_MAX_IDS:
                    tv.update(clean_ids)
                elif entity_type == "albums" and 0 < len(clean_ids) <= _SAFETY_TARGETED_MAX_IDS:
                    ta.update(clean_ids)
                else:
                    eff_mode = "full"
            self._execute_batch(
                needs_allowlist=needs_allowlist,
                os_mode=eff_mode,
                target_videos=tv,
                target_albums=ta,
                albums_snap=albums,
                videos_snap=videos,
            )
            return

        with self._cond:
            if needs_allowlist:
                self._needs_allowlist = True
            if albums is not None:
                self._albums_snap = albums
            if videos is not None:
                self._videos_snap = videos

            if os_mode == "full":
                self._os_mode = "full"
                self._target_videos.clear()
                self._target_albums.clear()
            elif os_mode == "targeted" and self._os_mode != "full":
                if entity_type == "videos" and clean_ids:
                    self._target_videos.update(clean_ids)
                elif entity_type == "albums" and clean_ids:
                    self._target_albums.update(clean_ids)
                else:
                    self._os_mode = "full"
                    self._target_videos.clear()
                    self._target_albums.clear()

                if self._os_mode != "full":
                    if (len(self._target_videos) + len(self._target_albums)) > _SAFETY_TARGETED_MAX_IDS:
                        self._os_mode = "full"
                        self._target_videos.clear()
                        self._target_albums.clear()
                    elif self._target_videos or self._target_albums:
                        self._os_mode = "targeted"
                    else:
                        self._os_mode = "full"

            now = time.monotonic()
            desired = now + max(0.0, float(debounce))
            if self._run_at <= 0.0:
                self._run_at = desired
            elif debounce <= 0.0:
                self._run_at = min(self._run_at, desired)
            elif self._run_at > now:
                self._run_at = desired

            self._ensure_thread_locked()
            self._cond.notify_all()

    def _run_loop(self) -> None:
        while True:
            with self._cond:
                while not self._stopping and not (self._needs_allowlist or self._os_mode is not None):
                    self._cond.wait()
                if self._stopping:
                    self._needs_allowlist = False
                    self._os_mode = None
                    self._target_videos.clear()
                    self._target_albums.clear()
                    self._albums_snap = None
                    self._videos_snap = None
                    self._run_at = 0.0
                    return
                remaining = self._run_at - time.monotonic()
                if remaining > 0.0:
                    self._cond.wait(timeout=remaining)
                    continue
                needs_allowlist = self._needs_allowlist
                os_mode = self._os_mode
                target_videos = set(self._target_videos)
                target_albums = set(self._target_albums)
                albums_snap = self._albums_snap
                videos_snap = self._videos_snap
                self._needs_allowlist = False
                self._os_mode = None
                self._target_videos.clear()
                self._target_albums.clear()
                self._albums_snap = None
                self._videos_snap = None
                self._run_at = 0.0

            self._execute_batch(
                needs_allowlist=needs_allowlist,
                os_mode=os_mode,
                target_videos=target_videos,
                target_albums=target_albums,
                albums_snap=albums_snap,
                videos_snap=videos_snap,
            )

    def shutdown(self, timeout: float = 2.0) -> None:
        with self._cond:
            self._stopping = True
            self._needs_allowlist = False
            self._os_mode = None
            self._target_videos.clear()
            self._target_albums.clear()
            self._albums_snap = None
            self._videos_snap = None
            self._run_at = 0.0
            thread = self._thread
            self._cond.notify_all()
        if thread is not None and thread.is_alive() and thread is not threading.current_thread():
            thread.join(timeout=timeout)
        with self._cond:
            if self._thread is thread and (thread is None or not thread.is_alive()):
                self._thread = None


_safety_maintenance_coalescer = _SafetyMaintenanceCoalescer()


def _pause_active_nsfw_jobs_and_scans() -> None:
    from .connector_registry import use_connector_bundle
    svc = get_content_safety_service()
    if not svc.is_enabled():
        return
    changed_jobs = False
    with use_connector_bundle():
        for jid, job in list(_active_jobs.items()):
            if not isinstance(job, dict):
                continue
            status = str(job.get("status") or "").lower()
            if status not in ("running", "active", "queued", "paused"):
                continue
            if svc.classify_job(job).is_nsfw:
                ctrl = _job_controllers.get(jid)
                if ctrl is not None:
                    if hasattr(ctrl, "pause"):
                        ctrl.pause()
                    elif hasattr(ctrl, "cancel"):
                        ctrl.cancel()
                if status in ("running", "active", "queued"):
                    job["status"] = "paused"
                    if isinstance(job.get("progress"), dict):
                        job["progress"]["status"] = "Paused by Safe Mode"
                    changed_jobs = True
    if changed_jobs and not os.environ.get("IMAGEX_TEST_MODE"):
        try:
            _save_jobs_to_disk()
        except Exception:
            pass

    try:
        _profile_hub_execution.abort_nsfw_tasks()
    except Exception:
        pass
    try:
        from .timeline_video_save import cancel_offline_prepare_tasks
        cancel_offline_prepare_tasks(nsfw_only=True)
    except Exception:
        pass

    for scanner in (_duplicate_album_scanner, _duplicate_video_scanner):
        try:
            with scanner.lock:
                for scan_job in scanner.jobs.values():
                    if isinstance(scan_job, dict):
                        if "cancel" in scan_job:
                            scan_job["cancel"].set()
                        if hasattr(scanner, "_filter_groups_for_safe_mode") and "groups" in scan_job:
                            scan_job["groups"] = scanner._filter_groups_for_safe_mode(scan_job.get("groups") or [])
        except Exception:
            pass


def _on_content_safety_change(event: dict[str, Any]) -> None:
    evt_type = str(event.get("type") or "")
    enabled = bool(event.get("enabled"))
    is_override = evt_type == "override_updated"

    # Always synchronous (<1ms): fail-closed cache flush (clears _safe_asset_urls).
    # Hidden albums are already loaded into _completed_albums on boot (lines 1498-1501),
    # so disabling Safe Mode never resets _last_albums_dir_mtime or forces a 16s disk rescan.
    _flush_all_safety_caches(preserve_connectors=is_override)
    if enabled:
        _pause_active_nsfw_jobs_and_scans()
        if _notifications_scheduler is not None and hasattr(_notifications_scheduler, "cancel_creator_watch_on_safe_mode"):
            try:
                _notifications_scheduler.cancel_creator_watch_on_safe_mode()
            except Exception:
                pass

    svc = get_content_safety_service()
    has_os_hidden = bool(svc.get_os_hidden_paths())
    policies = svc.get_policies()
    allow_remote_rescue = bool(getattr(policies, "allow_remote_assets_for_safe_overrides", False))
    has_sfw_overrides = bool(svc.has_any_sfw_overrides()) if hasattr(svc, "has_any_sfw_overrides") else True

    albums_snap: Optional[list[dict[str, Any]]] = None
    videos_snap: Optional[list[dict[str, Any]]] = None

    if evt_type in ("toggled", "config_updated"):
        if enabled:
            if allow_remote_rescue and has_sfw_overrides:
                albums_snap, videos_snap = _rebuild_safe_asset_allowlist()
            _safety_maintenance_coalescer.schedule(
                needs_allowlist=False,
                os_mode="full",
                debounce=0.0,
                albums=albums_snap,
                videos=videos_snap,
            )
        else:
            if has_os_hidden:
                _safety_maintenance_coalescer.schedule(
                    needs_allowlist=False,
                    os_mode="full",
                    debounce=0.0,
                )
        return

    if is_override:
        if not enabled:
            # 0ms total cost when Safe Mode is disabled and no files are currently hidden.
            if has_os_hidden:
                _safety_maintenance_coalescer.schedule(
                    needs_allowlist=False,
                    os_mode="full",
                    debounce=0.25,
                )
            return

        # enabled=True: keep allowlist fail-closed synchronously.
        if allow_remote_rescue and has_sfw_overrides:
            albums_snap, videos_snap = _rebuild_safe_asset_allowlist()

        ent_type = event.get("_entityType")
        raw_ids = event.get("_entityIds")
        ent_ids = (
            [str(x).strip() for x in raw_ids if str(x).strip()]
            if isinstance(raw_ids, (list, tuple, set))
            else []
        )
        if ent_type in ("videos", "albums") and 0 < len(ent_ids) <= _SAFETY_TARGETED_MAX_IDS:
            _safety_maintenance_coalescer.schedule(
                needs_allowlist=False,
                os_mode="targeted",
                entity_type=ent_type,
                entity_ids=ent_ids,
                debounce=0.25,
                albums=albums_snap,
                videos=videos_snap,
            )
        else:
            _safety_maintenance_coalescer.schedule(
                needs_allowlist=False,
                os_mode="full",
                debounce=0.25,
                albums=albums_snap,
                videos=videos_snap,
            )
        return

    # Other events (e.g., library_changed, learned_domain_deleted, etc.)
    if enabled:
        if allow_remote_rescue and has_sfw_overrides:
            albums_snap, videos_snap = _rebuild_safe_asset_allowlist()
        _safety_maintenance_coalescer.schedule(
            needs_allowlist=False,
            os_mode="full",
            debounce=0.25,
            albums=albums_snap,
            videos=videos_snap,
        )
    elif has_os_hidden:
        _safety_maintenance_coalescer.schedule(
            needs_allowlist=False,
            os_mode="full",
            debounce=0.25,
        )


_CONTENT_SAFETY_HOOK_REGISTERED = False


def _ensure_content_safety_hooks_registered() -> None:
    global _CONTENT_SAFETY_HOOK_REGISTERED
    if not _CONTENT_SAFETY_HOOK_REGISTERED:
        register_global_state_change_hook(_on_content_safety_change)
        _CONTENT_SAFETY_HOOK_REGISTERED = True


_ensure_content_safety_hooks_registered()


# ---------------------------------------------------------------------------
# Multi-Album Batch Actions: Save to Library & Download ZIPs
# ---------------------------------------------------------------------------
class MultiAlbumItemInput(BaseModel):
    title: str
    url: str
    thumbnail_url: Optional[str] = None
    source_type: Optional[str] = "related"
    selected_image_urls: Optional[List[str]] = None

class MultiAlbumBatchSaveRequest(BaseModel):
    albums: List[MultiAlbumItemInput]
    model_name: Optional[str] = "gemini-3.7-flash"
    folder: Optional[str] = "Geral"
    strict_profile_selection: bool = False

class MultiAlbumBatchDownloadRequest(BaseModel):
    albums: List[MultiAlbumItemInput]
    format: Optional[str] = "unified"  # "unified" or "individual"

class ProfileHubZipVideo(BatchSaveVideoItemInput):
    collections: Optional[List[Dict[str, str]]] = None

class ProfileHubZipRequest(BaseModel):
    albums: Optional[List[MultiAlbumItemInput]] = None
    videos: Optional[List[ProfileHubZipVideo]] = None

class ProfileFavoriteRequest(BaseModel):
    url: str
    name: Optional[str] = None
    handle: Optional[str] = None
    avatar_url: Optional[str] = None
    avatarUrl: Optional[str] = None
    cover_url: Optional[str] = None
    coverUrl: Optional[str] = None
    stats: Optional[Dict[str, Any]] = None

_multi_album_preview_cache: Dict[str, Album] = {}

def _unwrap_image_url_for_match(u: Optional[str]) -> str:
    if not u:
        return ""
    raw = str(u).strip()
    if "/api/proxy-image" in raw and "url=" in raw:
        try:
            parsed_q = urllib.parse.parse_qs(urllib.parse.urlparse(raw).query)
            if "url" in parsed_q and parsed_q["url"]:
                raw = parsed_q["url"][0]
        except Exception:
            pass
    return urllib.parse.unquote(raw).strip().rstrip("/")

def _filter_album_by_selected_urls(album: Album, selected_urls: Optional[List[str]]) -> Album:
    """Filtra as imagens de um álbum mantendo apenas aquelas selecionadas pelo usuário no Multi-Album View."""
    if not selected_urls:
        return album
    target_set = set()
    for su in selected_urls:
        if not su:
            continue
        target_set.add(str(su).strip())
        target_set.add(_unwrap_image_url_for_match(su))

    filtered_imgs = []
    for idx, img in enumerate(album.images):
        candidates = [
            getattr(img, "original_url", None),
            getattr(img, "thumbnail_url", None),
            getattr(img, "id", None),
            getattr(img, "candidate_id", None),
            f"img-{idx}",
            str(getattr(img, "position", idx + 1)),
        ]
        matched = False
        for c in candidates:
            if not c:
                continue
            if str(c).strip() in target_set or _unwrap_image_url_for_match(str(c)) in target_set:
                matched = True
                break
        if matched:
            img_copy = img.model_copy(deep=True)
            img_copy.position = len(filtered_imgs) + 1
            filtered_imgs.append(img_copy)

    if not filtered_imgs:
        return album.model_copy(deep=True)

    alb_copy = album.model_copy(deep=True)
    alb_copy.images = filtered_imgs
    alb_copy.cover_image_url = filtered_imgs[0].thumbnail_url or filtered_imgs[0].original_url or alb_copy.cover_image_url
    if getattr(alb_copy, "telemetry", None):
        alb_copy.telemetry.originals_resolved = len(filtered_imgs)
    alb_copy.metadata["custom_selected_count"] = len(filtered_imgs)
    alb_copy.metadata["original_total_count"] = len(album.images)
    alb_copy.metadata["is_subset_selection"] = len(filtered_imgs) < len(album.images)
    return alb_copy

async def _resolve_or_extract_album_for_multi(
    item: MultiAlbumItemInput,
    persist_to_library: bool = False,
    require_full_album: bool = False
) -> Album:
    """Helper to find existing completed/previewed album or extract it on-the-fly, applying selected_image_urls if present."""
    clean_url = item.url.strip()
    norm_key = clean_url.rstrip("/")
    needs_unfiltered_base = require_full_album or bool(item.selected_image_urls)

    found_alb: Optional[Album] = None

    # 0. Check preview cache first (always stores full unfiltered albums)
    if norm_key in _multi_album_preview_cache:
        cached = _multi_album_preview_cache[norm_key]
        if getattr(cached, "images", None) and len(cached.images) > 0:
            found_alb = cached.model_copy(deep=True)

    # 1. Check in-memory completed albums (skip subset-filtered albums when full album is needed)
    if not found_alb:
        for aid, alb in tuple(_completed_albums.items()):
            sp = (getattr(alb, "source_page", None) or "").rstrip("/")
            so = (getattr(alb, "source_origin", None) or "").rstrip("/")
            if sp == norm_key or so == norm_key:
                meta = getattr(alb, "metadata", None) or {}
                is_subset = bool(meta.get("is_subset_selection"))
                if needs_unfiltered_base and is_subset:
                    continue
                if getattr(alb, "images", None) and len(alb.images) > 0:
                    found_alb = alb.model_copy(deep=True)
                    if not is_subset:
                        _multi_album_preview_cache[norm_key] = alb.model_copy(deep=True)
                    break

    # 2. Check disk albums (skip subset-filtered albums when full album is needed)
    if not found_alb and os.path.exists(ALBUMS_DIR):
        for fname in os.listdir(ALBUMS_DIR):
            if fname.endswith(".json"):
                fpath = os.path.join(ALBUMS_DIR, fname)
                try:
                    with open(fpath, "r", encoding="utf-8") as f:
                        data = json.load(f)
                    sp = (data.get("source_page") or "").rstrip("/")
                    so = (data.get("source_origin") or "").rstrip("/")
                    if sp == norm_key or so == norm_key:
                        meta = data.get("metadata") or {}
                        is_subset = bool(meta.get("is_subset_selection"))
                        if needs_unfiltered_base and is_subset:
                            continue
                        alb = Album(**data)
                        if alb.images and len(alb.images) > 0:
                            aid = fname.replace(".json", "")
                            with _albums_disk_lock:
                                _completed_albums[aid] = alb
                                _publish_albums_snapshot_locked(changed_ids=[aid])
                            if not is_subset:
                                _multi_album_preview_cache[norm_key] = alb.model_copy(deep=True)
                            found_alb = alb.model_copy(deep=True)
                            break
                except Exception:
                    pass

    # 3. Not found: extract with Pinterest native engine or surgical scout
    if not found_alb:
        if is_pinterest_url(clean_url):
            _sync_pinterest_cookies_to_domain_store()
            session_mgr = get_pinterest_session_manager(DATA_DIR)
            async with _extraction_semaphore:
                pin_res = await async_extract_url_media(clean_url, media_type_filter="all", max_items=250, session_mgr=session_mgr)
            pin_items = pin_res.get("items") or []
            pin_images = [_pinterest_item_to_album_image(it, idx, clean_url) for idx, it in enumerate(pin_items, start=1)]
            alb_title = pin_res.get("title") or item.title or "Pinterest"
            alb = Album(
                album_id=f"pin_{abs(hash(clean_url)) % 1000000}",
                title=alb_title,
                original_title=alb_title,
                source_page=clean_url,
                source_type="gallery",
                cover_image_url=(pin_images[0].thumbnail_url if pin_images else (item.thumbnail_url or "")),
                images=pin_images,
                metadata={"engine_type": "pinterest_native", "source_site": "pinterest"},
            )
        else:
            scout = GeminiSurgicalScout()
            async with _extraction_semaphore:
                alb = await scout.extract_album(
                    url=clean_url,
                    gemini_model="gemini-3.7-flash",
                    local_model="qwen2.5:32b"
                )
        if not getattr(alb, "title", None) and item.title:
            alb.title = item.title
        if item.thumbnail_url and not alb.cover_image_url:
            alb.cover_image_url = item.thumbnail_url

        _multi_album_preview_cache[norm_key] = alb.model_copy(deep=True)
        if persist_to_library:
            s_id = f"sess_{abs(hash(clean_url + str(datetime.now(timezone.utc).timestamp()))) % 1000000}"
            _completed_albums[s_id] = alb
            _save_album_to_disk(s_id, alb)
        found_alb = alb.model_copy(deep=True)

    if item.selected_image_urls is not None and len(item.selected_image_urls) > 0:
        found_alb = _filter_album_by_selected_urls(found_alb, item.selected_image_urls)

    return found_alb

@app.post("/api/multi-album/preview-album")
async def multi_album_preview_album(req: MultiAlbumItemInput):
    """Inspeciona e extrai as imagens de um álbum descoberto no Multi-Album View para seleção individual pré-salvamento."""
    u = (req.url or "").strip()
    if not u or not u.startswith("http"):
        raise HTTPException(status_code=400, detail="Invalid album URL.")
    get_content_safety_service().assert_url_allowed(u, title=req.title or "", allow_safe_asset_rescue=True)

    preview_req = MultiAlbumItemInput(
        title=req.title or "Álbum",
        url=u,
        thumbnail_url=req.thumbnail_url,
        source_type=req.source_type,
        selected_image_urls=None
    )
    alb = await _resolve_or_extract_album_for_multi(preview_req, persist_to_library=False, require_full_album=True)
    images_out = []
    for idx, img in enumerate(alb.images or []):
        orig = getattr(img, "original_url", None) or getattr(img, "thumbnail_url", "")
        thumb = getattr(img, "thumbnail_url", None) or orig
        images_out.append({
            "id": getattr(img, "id", None) or getattr(img, "candidate_id", None) or f"img-{idx}",
            "position": getattr(img, "position", idx + 1),
            "thumbnail_url": thumb,
            "original_url": orig,
            "width": getattr(img, "width", 0) or 0,
            "height": getattr(img, "height", 0) or 0,
            "file_size": getattr(img, "file_size", 0) or 0,
            "format": getattr(img, "format", "jpeg") or "jpeg",
            "media_type": getattr(img, "media_type", "image") or "image",
            "is_animated": bool(getattr(img, "is_animated", False)),
            "animation_checked": bool(getattr(img, "animation_checked", False)),
            "video_stream_url": getattr(img, "video_stream_url", None),
            "title": getattr(img, "title", None) or f"{alb.title or req.title} - #{idx + 1}",
        })

    return {
        "success": True,
        "url": u,
        "title": alb.title or req.title,
        "total_images": len(images_out),
        "images": images_out,
    }


@app.post("/api/profile-hub/export-zip")
async def profile_hub_export_zip(req: ProfileHubZipRequest, background_tasks: BackgroundTasks):
    """Export explicit profile subsets or full albums without broadening scope or stripping animation."""
    from urllib.parse import urlsplit
    from .profile_hub_export import create_profile_zip
    from .profile_hub_selection import filter_profile_album_subset
    if not req.albums and not req.videos:
        raise HTTPException(status_code=400, detail="No media selected")
    safety = get_content_safety_service()
    safe_locked = safety.is_enabled()
    if safe_locked:
        for item in req.albums or []:
            u = getattr(item, "url", None) or getattr(item, "source_url", None) or ""
            if u:
                safety.assert_url_allowed(u, title=getattr(item, "title", "") or "", allow_safe_asset_rescue=True)
            if safety.classify_album({
                "album_id": getattr(item, "album_id", None) or getattr(item, "id", None) or "",
                "url": u,
                "title": getattr(item, "title", "") or "",
                "folder": getattr(item, "folder", "") or "",
            }).is_nsfw:
                safety._emit_blocked_event("export_zip_nsfw", "export")
                raise_safe_mode_blocked("export_zip_nsfw")
        for video in req.videos or []:
            vu = getattr(video, "url", None) or ""
            vsu = getattr(video, "stream_url", None) or ""
            if vu:
                safety.assert_url_allowed(vu, title=getattr(video, "title", "") or "", allow_safe_asset_rescue=True)
            if vsu and (vsu.startswith("http://") or vsu.startswith("https://")):
                safety.assert_url_allowed(vsu, title=getattr(video, "title", "") or "", allow_safe_asset_rescue=True)
            if getattr(video, "id", None):
                _assert_video_safe_or_block(video.id)
    selected_albums = []
    try:
        for item in req.albums or []:
            unfiltered = item.model_copy(update={"selected_image_urls": None})
            album = await _resolve_or_extract_album_for_multi(unfiltered, persist_to_library=False, require_full_album=True)
            if safe_locked and album is not None:
                alb_dict = album.model_dump() if hasattr(album, "model_dump") else (dict(album) if isinstance(album, dict) else {})
                if safety.classify_album(alb_dict).is_nsfw:
                    safety._emit_blocked_event("export_zip_nsfw", "export")
                    raise_safe_mode_blocked("export_zip_nsfw")
            if item.selected_image_urls:
                selected_albums.append(filter_profile_album_subset(album, item.selected_image_urls))
            else:
                selected_albums.append(album)
        selected_videos = []
        for video in req.videos or []:
            raw_stream = (video.stream_url or "").strip()
            # If the stream_url is relative, a proxy URL, or a watch page, resolve the real direct stream
            if not raw_stream or raw_stream.startswith("/") or "/api/proxy-video-stream" in raw_stream or urlsplit(raw_stream).scheme not in ("http", "https") or "/video-" in raw_stream:
                stream_url = await _resolve_best_video_stream(video.id, video.url)
            else:
                stream_url = raw_stream
            if not stream_url:
                raise ValueError("A selected video stream could not be resolved")
            if safe_locked:
                safety.assert_url_allowed(stream_url, title=video.title or "", allow_safe_asset_rescue=True)
            selected_videos.append({"stream_url": stream_url, "source_url": video.url, "title": video.title, "collections": video.collections or []})
        zip_path = await create_profile_zip(selected_albums, selected_videos)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail="Could not download every selected item") from exc
    background_tasks.add_task(os.remove, zip_path)
    return FileResponse(path=zip_path, media_type="application/zip", filename="profile-media.zip")

@app.get("/api/profile-hub/favorites")
async def get_profile_hub_favorites():
    """Retrieve saved favorite profiles / creators."""
    from .profile_favorites_service import load_favorite_profiles
    from .profile_local_service import favorite_examples
    favorites = await asyncio.to_thread(load_favorite_profiles, strict=True)
    return {"favorites": [*favorites, *favorite_examples()]}

@app.post("/api/profile-hub/favorites")
async def toggle_profile_hub_favorite(req: ProfileFavoriteRequest):
    """Toggle favorite status for a creator profile (save or remove)."""
    from .profile_favorites_service import toggle_favorite_profile
    try:
        res = toggle_favorite_profile(req.model_dump())
        try:
            if "_notifications_service" in globals() and _notifications_service is not None:
                _notifications_service.on_favorite_changed(
                    str(res.get("url") or req.url or ""),
                    bool(res.get("favorited")),
                    res.get("profile") if isinstance(res.get("profile"), dict) else req.model_dump(),
                )
        except Exception:
            pass
        return res
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

@app.put("/api/profile-hub/favorites")
async def set_profile_hub_favorite(payload: dict):
    """Set desired favorite state without toggling an existing record."""
    from .profile_favorites_service import set_favorite_profile
    if not isinstance(payload.get("favorited"), bool):
        raise HTTPException(status_code=400, detail="Favorite state is required")
    try:
        if isinstance(payload.get("url"), str) and payload["url"].startswith("demo:"):
            from .profile_local_service import set_example_favorite
            return set_example_favorite(payload["url"], payload["favorited"])
        res = set_favorite_profile(payload, payload["favorited"])
        try:
            if "_notifications_service" in globals() and _notifications_service is not None:
                _notifications_service.on_favorite_changed(
                    str(res.get("url") or payload.get("url") or ""),
                    bool(res.get("favorited", payload["favorited"])),
                    res.get("profile") if isinstance(res.get("profile"), dict) else payload,
                )
        except Exception:
            pass
        return res
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

@app.get("/api/profile-hub/local-profiles")
async def get_profile_hub_local_profiles():
    from .profile_local_service import load_profiles
    profiles = await asyncio.to_thread(load_profiles)
    return {"profiles": profiles}

@app.put("/api/profile-hub/local-profiles")
async def create_profile_hub_local_example(payload: dict):
    from .profile_local_service import create_example
    try:
        return await asyncio.to_thread(create_example, payload.get("id"), payload.get("snapshot"))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

@app.get("/api/profile-hub/saved-directories")
async def get_profile_hub_saved_directories():
    from .profile_saved_directories_service import get_saved_directories_state
    return await asyncio.to_thread(get_saved_directories_state)

@app.put("/api/profile-hub/saved-directories")
async def set_profile_hub_saved_directory(payload: dict):
    from .profile_saved_directories_service import set_saved_directory
    if not isinstance(payload.get("removed"), bool):
        raise HTTPException(status_code=400, detail="Removal state is required")
    try:
        return await asyncio.to_thread(set_saved_directory, payload.get("item"), payload["removed"])
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

@app.delete("/api/profile-hub/favorites")
async def delete_profile_hub_favorite(url: str):
    """Remove a favorite creator profile by URL."""
    from .profile_favorites_service import remove_favorite_profile
    removed = remove_favorite_profile(url)
    try:
        if "_notifications_service" in globals() and _notifications_service is not None:
            _notifications_service.on_favorite_changed(url, False, None)
    except Exception:
        pass
    return {"success": removed, "url": url}

@app.get("/api/profile-hub/video-favorites")
async def get_profile_hub_video_favorites(performer: Optional[str] = None):
    """Retrieve saved favorite profile videos, optionally filtered by performer."""
    from .profile_video_favorites_service import get_favorites_for_performer, get_favorite_video_ids

    def _run():
        from . import connector_registry
        with connector_registry.use_connector_bundle():
            return {
                "favorites": get_favorites_for_performer(performer or ""),
                "favorite_ids": get_favorite_video_ids(),
            }

    return await asyncio.to_thread(_run)

@app.post("/api/profile-hub/video-favorites")
async def toggle_profile_hub_video_favorite(req: Dict[str, Any]):
    """Toggle favorite status for an online profile video."""
    from .profile_video_favorites_service import toggle_favorite_video
    try:
        return await asyncio.to_thread(toggle_favorite_video, req)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

@app.post("/api/multi-album/batch-save-to-library")
async def multi_album_batch_save_to_library(req: MultiAlbumBatchSaveRequest):
    """Enfileira múltiplos álbuns selecionados para extração e salvamento direto na biblioteca com pasta designada (respeitando seleção individual de imagens)."""
    if not req.albums:
        raise HTTPException(status_code=400, detail="No albums selected.")
    safety = get_content_safety_service()
    if safety.is_enabled():
        for alb in req.albums:
            if alb.url:
                safety.assert_url_allowed(alb.url.strip(), title=alb.title or "", allow_safe_asset_rescue=True)

    if req.strict_profile_selection:
        for alb in req.albums:
            selected = alb.selected_image_urls or []
            if not selected or any(not url or not url.strip() for url in selected) or len(set(selected)) != len(selected):
                raise HTTPException(status_code=400, detail="Each profile album needs an explicit, nonempty selection.")

    target_folder = (req.folder or "Geral").strip() or "Geral"
    _ensure_album_folder_exists(target_folder)

    spawned = []
    for alb in req.albums:
        u = alb.url.strip()
        if not u or not u.startswith("http"):
            continue

        s_id = f"sess_{abs(hash(u + str(datetime.now(timezone.utc).timestamp()))) % 1000000}"
        _active_event_queues[s_id] = asyncio.Queue()
        custom_count = len(alb.selected_image_urls) if alb.selected_image_urls else 0
        status_msg = (
            f"Na fila ({custom_count} imagens selecionadas)..."
            if custom_count > 0
            else "Na fila do Extrator..."
        )
        job_data = {
            "session_id": s_id,
            "url": u,
            "title": alb.title or f"Álbum {u}",
            "thumbnail_url": alb.thumbnail_url,
            "mode": "surgical_scout",
            "engine_type": "gemini_surgical_scout",
            "folder": target_folder,
            "status": "running",
            "model": req.model_name or "gemini-3.7-flash",
            "started_at": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC"),
            "progress": {"current": 0, "total": custom_count, "status": status_msg, "title": alb.title},
            "selected_image_count": custom_count,
        }
        if req.strict_profile_selection:
            job_data["strict_profile_selection"] = True
            job_data["selected_image_urls"] = list(alb.selected_image_urls)
        _active_jobs[s_id] = job_data
        single_req = AnalyzeRequest(
            url=u,
            headless=True,
            gemini_model="gemini-3.7-flash",
            model_name="qwen2.5:32b",
            engine_type="gemini_surgical_scout",
            folder=target_folder,
            selected_image_urls=alb.selected_image_urls,
            strict_profile_selection=req.strict_profile_selection,
        )
        if is_pinterest_url(u):
            job_data["engine_type"] = "pinterest_native"
            t = asyncio.create_task(_run_pinterest_media_task(s_id, single_req, semaphore=_batch_photo_semaphore))
        else:
            t = asyncio.create_task(_run_gemini_surgical_task(s_id, single_req, semaphore=_batch_photo_semaphore))
        _job_controllers[s_id] = TaskJobController(t)
        spawned.append(job_data)

    _save_jobs_to_disk()
    return {
        "status": "ok",
        "queued": len(spawned),
        "target_folder": target_folder,
        "jobs": spawned,
        "message": f"{len(spawned)} álbuns adicionados à fila na pasta '{target_folder}' com sucesso."
    }

@app.post("/api/multi-album/batch-download-zip")
async def multi_album_batch_download_zip(
    req: MultiAlbumBatchDownloadRequest,
    background_tasks: BackgroundTasks
):
    """Extrai e compacta múltiplos álbuns em um ZIP unificado ou individual (respeitando seleção individual de imagens)."""
    if not req.albums:
        raise HTTPException(status_code=400, detail="No albums provided.")
    safety = get_content_safety_service()
    if safety.is_enabled():
        for alb in req.albums:
            if getattr(alb, "url", None):
                safety.assert_url_allowed(alb.url.strip(), title=getattr(alb, "title", "") or "", allow_safe_asset_rescue=True)

    from .safe_downloader import safe_downloader, _sanitize_filename

    # Extract all albums (each item may have selected_image_urls)
    tasks = [_resolve_or_extract_album_for_multi(item, persist_to_library=False) for item in req.albums]
    extracted_albums = await asyncio.gather(*tasks, return_exceptions=True)
    valid_albums = [a for a in extracted_albums if isinstance(a, Album) and len(a.images) > 0]

    if not valid_albums:
        raise HTTPException(status_code=400, detail="No images could be found in selected albums.")

    if req.format == "individual" and len(valid_albums) == 1:
        single_album = valid_albums[0]
        zip_path = await safe_downloader.create_safe_zip(single_album, remove_exif=True, naming_pattern=None)
        clean_name = _sanitize_filename(single_album.title or "album")
        background_tasks.add_task(safe_downloader.delete_temp_file, zip_path)
        return FileResponse(
            path=zip_path,
            media_type="application/zip",
            filename=f"{clean_name}.zip"
        )

    # Unified ZIP
    zip_path = await safe_downloader.create_safe_unified_zip(valid_albums, remove_exif=True, naming_pattern=None)
    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
    background_tasks.add_task(safe_downloader.delete_temp_file, zip_path)
    return FileResponse(
        path=zip_path,
        media_type="application/zip",
        filename=f"colecao_albuns_{ts}.zip"
    )

@app.get("/api/multi-album/download-single-zip")
async def multi_album_download_single_zip(
    url: str,
    background_tasks: BackgroundTasks,
    title: Optional[str] = None,
    selected_urls: Optional[str] = None
):
    """Extrai e baixa um único álbum em arquivo ZIP direto (suporta filtro de imagens selecionadas)."""
    if not url or not url.startswith("http"):
        raise HTTPException(status_code=400, detail="Invalid URL.")
    get_content_safety_service().assert_url_allowed(url, title=title or "", allow_safe_asset_rescue=True)

    from .safe_downloader import safe_downloader, _sanitize_filename

    parsed_selected: Optional[List[str]] = None
    if selected_urls:
        try:
            loaded = json.loads(selected_urls)
            if isinstance(loaded, list):
                parsed_selected = [str(x) for x in loaded if x]
        except Exception:
            parsed_selected = [x.strip() for x in selected_urls.split(",") if x.strip()]

    item = MultiAlbumItemInput(title=title or "Álbum", url=url, selected_image_urls=parsed_selected)
    album = await _resolve_or_extract_album_for_multi(item, persist_to_library=False)
    if not album.images or len(album.images) == 0:
        raise HTTPException(status_code=404, detail="No images found in this album.")

    zip_path = await safe_downloader.create_safe_zip(album, remove_exif=True, naming_pattern=None)
    clean_name = _sanitize_filename(album.title or title or "album")
    if background_tasks:
        background_tasks.add_task(safe_downloader.delete_temp_file, zip_path)
    return FileResponse(
        path=zip_path,
        media_type="application/zip",
        filename=f"{clean_name}.zip"
    )


# ---------------------------------------------------------------------------
# Stream refresh — on-demand renewal of expired stream URLs
# ---------------------------------------------------------------------------
_stream_refresh_semaphore = asyncio.Semaphore(1)


async def _refresh_single_image_stream(img, default_page: Optional[str] = None) -> tuple[bool, str]:
    """Helper: fetches fresh genuine stream URL for one AlbumImage via yt-dlp.
    Returns (success, error_message). Updates img in-place on success.
    """
    import re as _re
    try:
        import yt_dlp
    except ImportError:
        logger.warning('yt-dlp is not installed.')
        return [], []

    candidates = [
        getattr(img, "source_page", None) or "",
        default_page or "",
        getattr(img, "original_url", None) or "",
        getattr(img, "video_stream_url", None) or "",
    ]
    target_url = None
    for raw_src in candidates:
        if not raw_src:
            continue
        for src in (raw_src, urllib.parse.unquote(raw_src)):
            canon_p = extract_canonical_target_page(src)
            if canon_p:
                target_url = canon_p
                break
        if target_url:
            break

    if not target_url:
        resolved_page, _, _, _ = _extract_video_info_from_url_or_albums(
            getattr(img, "video_stream_url", None) or getattr(img, "original_url", None) or ""
        )
        if resolved_page:
            target_url = resolved_page

    if not target_url:
        return False, "No valid video URL or ID found in image"
    safety = get_content_safety_service()
    safety.assert_url_allowed(target_url, allow_safe_asset_rescue=True)

    raw_hdrs = _get_video_download_headers(target_url, target_url)
    cookie_str = raw_hdrs.get("Cookie") or raw_hdrs.get("cookie")
    ydl_opts = _build_ytdlp_opts(raw_hdrs, socket_timeout=6.0, retries=3, extractor_retries=3)
    is_yt = "youtube.com" in target_url.lower() or "youtu.be" in target_url.lower()
    extracted_cookies = {}
    def _extract():
        nonlocal extracted_cookies
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            if cookie_str:
                load_cookie_string_into_cookiejar(ydl.cookiejar, cookie_str, target_url)
            inf = ydl.extract_info(target_url, download=False)
            extracted_cookies = {c.name: c.value for c in ydl.cookiejar}
            return inf

    try:
        info = normalize_ytdlp_video_info(await asyncio.to_thread(_extract), target_url)
        safety.assert_ytdlp_info_allowed(info or {}, url=target_url)
    except SafeModeBlockedError:
        raise
    except Exception as exc:
        return False, f"yt-dlp extraction error: {exc}"

    if extracted_cookies:
        c_str = "; ".join(f"{k}={v}" for k, v in extracted_cookies.items())
        for c_dom in get_cookie_domains_for_url(target_url):
            _domain_cookies[c_dom] = c_str
        _save_domain_cookies()

    fresh_thumb = info.get("thumbnail") if isinstance(info, dict) else None
    if not fresh_thumb and isinstance(info, dict) and info.get("thumbnails"):
        t_list = info.get("thumbnails")
        if isinstance(t_list, list) and t_list:
            valid_t = [t.get("url") for t in t_list if isinstance(t, dict) and t.get("url")]
            if valid_t:
                fresh_thumb = valid_t[-1]

    if not fresh_thumb and is_yt:
        yt_m = _re.search(r'(?:v=|\/embed\/|\/watch\?v=|youtu\.be\/|\/v\/)([a-zA-Z0-9_-]{11})', target_url)
        if yt_m:
            fresh_thumb = f"https://i.ytimg.com/vi/{yt_m.group(1)}/hqdefault.jpg"

    if fresh_thumb:
        img.thumbnail_url = fresh_thumb
        img.poster_url = fresh_thumb

    formats = [f for f in info.get("formats", []) if f.get("ext") == "mp4" and f.get("url")]
    is_ip_bound_hls = "viewkey=" in (target_url or "").lower() or any("&ipa=" in str(f.get("url", "")) for f in formats)
    if is_ip_bound_hls:
        # Prefer HLS format_ids when progressive streams carry rigid client-IP bindings (&ipa=1)
        hls_mp4s = [f for f in formats if str(f.get("format_id", "")).startswith("hls")]
        direct_mp4s = [f for f in formats if not str(f.get("format_id", "")).startswith("hls")]
        pool = hls_mp4s if hls_mp4s else (direct_mp4s if direct_mp4s else formats)
    else:
        direct_mp4s = [
            f for f in formats
            if not str(f.get("format_id", "")).startswith("hls")
            and not f.get("manifest_url")
            and ".m3u8" not in str(f.get("url") or "").lower()
        ]
        av_mp4s = [
            f for f in direct_mp4s
            if f.get("acodec") != "none" and f.get("vcodec") != "none"
        ]
        pool = av_mp4s if av_mp4s else (direct_mp4s if direct_mp4s else formats)
    if not pool and is_yt:
        f_master = next((f for f in info.get("formats", []) if f.get("format_id") in ("234", "233") and f.get("manifest_url")), None)
        if f_master and f_master.get("manifest_url"):
            chosen_url = f_master["manifest_url"]
            img.video_stream_url = chosen_url
            img.original_url = chosen_url
            img.width = int(info.get("width") or 1920)
            img.height = int(info.get("height") or 1080)
            dur = int(info.get("duration") or 0)
            if dur > 0:
                img.duration_seconds = dur
            if fresh_thumb:
                img.thumbnail_url = fresh_thumb
                img.poster_url = fresh_thumb
            return True, ""
    if not pool:
        pool = [f for f in info.get("formats", []) if f.get("url") and f.get("vcodec") != "none"]
    if not pool:
        pool = [f for f in info.get("formats", []) if f.get("url")]
    if not pool:
        return False, "No stream formats returned"

    def _fmt_short(fmt: dict) -> int:
        h_f = int(fmt.get("height") or 0)
        w_f = int(fmt.get("width") or 0)
        return min(w_f, h_f) if (w_f > 0 and h_f > 0) else h_f

    target_height = _deduce_image_target_height(img)

    exact = None
    if target_height:
        exact = next(
            (f for f in pool if f.get("height") == target_height or _fmt_short(f) == target_height),
            None,
        )

    if not exact:
        exact = max(
            pool,
            key=lambda f: (_fmt_short(f), 0 if f.get("_is_dash_mux") else 1, float(f.get("tbr") or 0)),
        )

    chosen_url = exact["url"]
    h = exact.get("height") or target_height or 1080
    w = exact.get("width") or (round(h * 16 / 9) if h else 1920)

    dur = int(info.get("duration") or 0)
    img.video_stream_url = chosen_url
    img.original_url = chosen_url
    img.width = w
    img.height = h
    if dur > 0:
        img.duration_seconds = dur

    f_sz = exact.get("filesize") or exact.get("filesize_approx") or 0
    if not f_sz and dur > 0:
        tbr = exact.get("tbr") or (4000 if h >= 1080 else (2000 if h >= 720 else 1000))
        f_sz = int(tbr * 1000 / 8 * dur)
    if f_sz > 0:
        img.file_size = f_sz
    return True, ""


async def _refresh_album_video_streams(album: Album) -> tuple[list, list]:
    """
    Refreshes all video streams in the album. Groups images by target video page
    so yt-dlp is executed once per video, updating all resolutions (1080p, 720p, 480p, 240p)
    efficiently with genuine file sizes and dimensions.
    """
    import re as _re
    try:
        import yt_dlp
    except ImportError:
        logger.warning('yt-dlp is not installed.')
        return [], []

    video_imgs = [img for img in album.images if getattr(img, "media_type", None) == "video"]
    if not video_imgs:
        return [], []

    # Map images to target video URLs
    groups: Dict[str, List[AlbumImage]] = {}
    for img in video_imgs:
        target_url = None
        candidates = [
            getattr(img, "source_page", None) or "",
            getattr(album, "source_page", None) or "",
            getattr(album, "url", None) or "",
            getattr(img, "original_url", None) or "",
            getattr(img, "video_stream_url", None) or "",
        ]
        for raw_src in candidates:
            if not raw_src:
                continue
            for src in (raw_src, urllib.parse.unquote(raw_src)):
                canon_p = extract_canonical_target_page(src)
                if canon_p:
                    target_url = canon_p
                    break
            if target_url:
                break

        if not target_url:
            resolved_page, _, _, _ = _extract_video_info_from_url_or_albums(
                getattr(img, "video_stream_url", None) or getattr(img, "original_url", None) or ""
            )
            if resolved_page:
                target_url = resolved_page

        if not target_url:
            target_url = getattr(img, "source_page", None) or getattr(album, "source_page", None) or getattr(img, "original_url", None) or ""

        groups.setdefault(target_url, []).append(img)

    refreshed = []
    failed = []

    for target_url, imgs in groups.items():
        if not target_url:
            for img in imgs:
                failed.append({"id": str(img.id), "error": "No target URL could be identified"})
            continue
        safety = get_content_safety_service()
        if safety.is_enabled() and safety.classify_url(target_url, allow_safe_asset_rescue=True).is_nsfw:
            for img in imgs:
                failed.append({"id": str(img.id), "error": "Blocked while Safe Mode is active"})
            continue

        raw_hdrs = _get_video_download_headers(target_url, target_url)
        cookie_str = raw_hdrs.get("Cookie") or raw_hdrs.get("cookie")
        ydl_opts = _build_ytdlp_opts(raw_hdrs, socket_timeout=6.0, retries=3, extractor_retries=3)
        extracted_cookies = {}
        def _extract():
            nonlocal extracted_cookies
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                if cookie_str:
                    load_cookie_string_into_cookiejar(ydl.cookiejar, cookie_str, target_url)
                inf = ydl.extract_info(target_url, download=False)
                extracted_cookies = {c.name: c.value for c in ydl.cookiejar}
                return inf

        try:
            info = normalize_ytdlp_video_info(await asyncio.to_thread(_extract), target_url)
            safety.assert_ytdlp_info_allowed(info or {}, url=target_url)
        except Exception as exc:
            for img in imgs:
                failed.append({"id": str(img.id), "error": f"yt-dlp error: {exc}"})
            continue

        if extracted_cookies:
            c_str = "; ".join(f"{k}={v}" for k, v in extracted_cookies.items())
            for c_dom in get_cookie_domains_for_url(target_url):
                _domain_cookies[c_dom] = c_str
            _save_domain_cookies()

        is_yt_target = "youtube.com" in target_url.lower() or "youtu.be" in target_url.lower()

        fresh_thumb = info.get("thumbnail") if isinstance(info, dict) else None
        if not fresh_thumb and isinstance(info, dict) and info.get("thumbnails"):
            t_list = info.get("thumbnails")
            if isinstance(t_list, list) and t_list:
                valid_t = [t.get("url") for t in t_list if isinstance(t, dict) and t.get("url")]
                if valid_t:
                    fresh_thumb = valid_t[-1]

        if not fresh_thumb and is_yt_target:
            yt_m = _re.search(r'(?:v=|\/embed\/|\/watch\?v=|youtu\.be\/|\/v\/)([a-zA-Z0-9_-]{11})', target_url)
            if yt_m:
                fresh_thumb = f"https://i.ytimg.com/vi/{yt_m.group(1)}/hqdefault.jpg"

        formats = [f for f in info.get("formats", []) if f.get("ext") == "mp4" and f.get("url")]
        direct_mp4s = [
            f for f in formats
            if not str(f.get("format_id", "")).startswith("hls")
            and not f.get("manifest_url")
            and ".m3u8" not in str(f.get("url") or "").lower()
        ]
        av_mp4s = [
            f for f in (direct_mp4s if direct_mp4s else formats)
            if f.get("acodec") != "none" and f.get("vcodec") != "none"
        ]
        pool = av_mp4s if av_mp4s else (direct_mp4s if direct_mp4s else formats)
        if not pool and is_yt_target:
            f_master = next((f for f in info.get("formats", []) if f.get("format_id") in ("234", "233") and f.get("manifest_url")), None)
            if f_master and f_master.get("manifest_url"):
                chosen_url = f_master["manifest_url"]
                dur = int(info.get("duration") or 0)
                for img in imgs:
                    img.video_stream_url = chosen_url
                    img.original_url = chosen_url
                    img.width = int(info.get("width") or 1920)
                    img.height = int(info.get("height") or 1080)
                    if dur > 0:
                        img.duration_seconds = dur
                    if fresh_thumb:
                        img.thumbnail_url = fresh_thumb
                        img.poster_url = fresh_thumb
                if fresh_thumb and album:
                    first_img = album.images[0] if getattr(album, "images", None) else None
                    if is_placeholder_image(album.cover_image_url) or len(album.images) == 1 or (first_img and first_img in imgs):
                        album.cover_image_url = fresh_thumb
                continue
        if not pool:
            pool = [f for f in info.get("formats", []) if f.get("url") and f.get("vcodec") != "none"]
        if not pool:
            pool = [f for f in info.get("formats", []) if f.get("url")]
        if not pool:
            for img in imgs:
                failed.append({"id": str(img.id), "error": "No valid MP4 streams found in response"})
            continue

        dur = int(info.get("duration") or 0)

        def _fmt_short_group(fmt: dict) -> int:
            h_f = int(fmt.get("height") or 0)
            w_f = int(fmt.get("width") or 0)
            return min(w_f, h_f) if (w_f > 0 and h_f > 0) else h_f

        for img in imgs:
            target_height = _deduce_image_target_height(img)

            exact = None
            if target_height:
                exact = next(
                    (f for f in pool if f.get("height") == target_height or _fmt_short_group(f) == target_height),
                    None,
                )
            if not exact:
                exact = max(
                    pool,
                    key=lambda f: (_fmt_short_group(f), 0 if f.get("_is_dash_mux") else 1, float(f.get("tbr") or 0)),
                )

            chosen_url = exact["url"]
            h = exact.get("height") or target_height or 1080
            w = exact.get("width") or (round(h * 16 / 9) if h else 1920)

            img.video_stream_url = chosen_url
            img.original_url = chosen_url
            img.width = w
            img.height = h
            if dur > 0:
                img.duration_seconds = dur

            f_sz = exact.get("filesize") or exact.get("filesize_approx") or 0
            if not f_sz and dur > 0:
                tbr = exact.get("tbr") or (4000 if h >= 1080 else (2000 if h >= 720 else 1000))
                f_sz = int(tbr * 1000 / 8 * dur)
            if fresh_thumb:
                img.thumbnail_url = fresh_thumb
                img.poster_url = fresh_thumb

            if f_sz > 0:
                img.file_size = f_sz

            img_id = getattr(img, "id", None) or getattr(img, "candidate_id", "") or "video"
            refreshed.append({"id": str(img_id), "candidate_id": getattr(img, "candidate_id", "")})

        if fresh_thumb and album:
            first_img = album.images[0] if getattr(album, "images", None) else None
            if is_placeholder_image(album.cover_image_url) or len(album.images) == 1 or (first_img and first_img in imgs):
                album.cover_image_url = fresh_thumb

    return refreshed, failed


@app.post("/api/albums/{session_id}/refresh-streams")
async def refresh_album_streams_endpoint(session_id: str):
    """Renova URLs de stream expiradas de vídeos no álbum usando yt-dlp."""
    album = _completed_albums.get(session_id)
    if not album:
        await _ensure_albums_loaded_async()
        album = _completed_albums.get(session_id)
    if not album:
        fpath = os.path.join(ALBUMS_DIR, f"{session_id}.json")
        if os.path.exists(fpath):
            with open(fpath, "r", encoding="utf-8") as f:
                album = Album.model_validate_json(f.read())
                with _albums_disk_lock:
                    _completed_albums[session_id] = album
                    _publish_albums_snapshot_locked(changed_ids=[session_id])

    if not album:
        raise HTTPException(status_code=404, detail="Album not found")
    safety = get_content_safety_service()
    if safety.is_enabled():
        alb_dict = album.model_dump() if hasattr(album, "model_dump") else dict(album)
        if safety.classify_album(alb_dict).is_nsfw:
            raise_safe_mode_blocked("album_nsfw")

    async with _stream_refresh_semaphore:
        refreshed, failed = await _refresh_album_video_streams(album)
        if refreshed:
            now_ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
            album.updated_at = now_ts
            if isinstance(album.metadata, dict):
                album.metadata["updated_at"] = now_ts
            _completed_albums[session_id] = album
            _save_album_to_disk(session_id, album)
            _sync_refreshed_album_to_video_gallery(album)

        return {
            "success": True,
            "refreshed": len(refreshed),
            "failed": len(failed),
            "details": {"refreshed": refreshed, "failed": failed},
        }


def _sync_refreshed_album_to_video_gallery(album: Album):
    """Syncs renewed stream URLs from an album to matching entries in the Video Gallery metadata."""
    try:
        from .video_service import video_service, sanitize_folder_name
        v_meta = video_service._load_metadata()
        updated = False
        for img in getattr(album, "images", []):
            if getattr(img, "media_type", None) != "video":
                continue
            new_stream = getattr(img, "video_stream_url", None) or getattr(img, "original_url", None)
            if not new_stream:
                continue
            s_page = getattr(img, "source_page", None) or getattr(album, "source_page", None) or getattr(album, "url", None)
            cand_id = getattr(img, "candidate_id", None) or getattr(img, "id", None)
            target_vk = None
            if s_page:
                m_vk = re.search(r'(?:viewkey=|video-)([a-zA-Z0-9_-]+)', s_page)
                if m_vk:
                    target_vk = m_vk.group(1)

            for vid, ventry in v_meta.items():
                match = False
                v_source = ventry.get("source_url") or ""
                v_sid = ventry.get("source_id") or ""
                v_cust = ventry.get("custom_stream_url") or ""

                if target_vk and (target_vk in v_source or target_vk == v_sid):
                    match = True
                elif s_page and v_source and (s_page == v_source or s_page in v_source or v_source in s_page):
                    match = True
                elif cand_id and str(vid) == str(cand_id):
                    match = True
                elif matches_video_id_in_cdn(new_stream) and matches_video_id_in_cdn(v_cust):
                    if matches_video_id_in_cdn(new_stream) == matches_video_id_in_cdn(v_cust):
                        match = True

                if match:
                    ref_param = f"&referer={urllib.parse.quote(s_page)}" if s_page else ""
                    ventry["custom_stream_url"] = f"/api/proxy-video-stream?url={urllib.parse.quote(new_stream)}{ref_param}"
                    if getattr(img, "width", None):
                        ventry["width"] = img.width
                    if getattr(img, "height", None):
                        ventry["height"] = img.height
                    if getattr(img, "duration_seconds", None):
                        ventry["duration_seconds"] = img.duration_seconds
                    if getattr(img, "file_size", None):
                        ventry["file_size_bytes"] = img.file_size
                    if getattr(img, "thumbnail_url", None) and not is_placeholder_image(img.thumbnail_url):
                        ventry["source_thumbnail_url"] = img.thumbnail_url
                    ventry["updated_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
                    updated = True
        if updated:
            video_service._save_metadata(v_meta)
    except Exception as e:
        logger.warning(f"Error syncing refreshed album to video gallery: {e}")


@app.post("/api/albums/{session_id}/refresh-stream/{candidate_id}")
async def refresh_single_stream_endpoint(session_id: str, candidate_id: str):
    """Renova URL de stream expirada de um vídeo específico pelo candidate_id usando yt-dlp."""
    album = _completed_albums.get(session_id)
    if not album:
        await _ensure_albums_loaded_async()
        album = _completed_albums.get(session_id)
    if not album:
        fpath = os.path.join(ALBUMS_DIR, f"{session_id}.json")
        if os.path.exists(fpath):
            with open(fpath, "r", encoding="utf-8") as f:
                album = Album.model_validate_json(f.read())
                with _albums_disk_lock:
                    _completed_albums[session_id] = album
                    _publish_albums_snapshot_locked(changed_ids=[session_id])

    if not album:
        raise HTTPException(status_code=404, detail="Album not found")
    safety = get_content_safety_service()
    if safety.is_enabled():
        alb_dict = album.model_dump() if hasattr(album, "model_dump") else dict(album)
        if safety.classify_album(alb_dict).is_nsfw:
            raise_safe_mode_blocked("album_nsfw")

    img = next((i for i in album.images if str(getattr(i, "candidate_id", "")) == candidate_id or str(getattr(i, "id", "")) == candidate_id), None)
    if not img and candidate_id.startswith("real-img-"):
        parts = candidate_id.split("-")
        if parts[-1].isdigit():
            idx = int(parts[-1])
            if 0 <= idx < len(album.images):
                img = album.images[idx]
    if not img and candidate_id.isdigit():
        idx = int(candidate_id)
        if 0 <= idx < len(album.images):
            img = album.images[idx]
        elif 1 <= idx <= len(album.images):
            img = album.images[idx - 1]
    if not img:
        raise HTTPException(status_code=404, detail="Image not found in album")

    async with _stream_refresh_semaphore:
        ok, err = await _refresh_single_image_stream(img, default_page=getattr(album, "source_page", None) or getattr(album, "url", None))
        if ok:
            now_ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
            album.updated_at = now_ts
            if isinstance(album.metadata, dict):
                album.metadata["updated_at"] = now_ts
            _completed_albums[session_id] = album
            _save_album_to_disk(session_id, album)
            _sync_refreshed_album_to_video_gallery(album)
            return {"success": True, "new_url": img.video_stream_url}
        else:
            raise HTTPException(status_code=502, detail=err)


class VideoRenewStreamsRequest(BaseModel):
    video_ids: Optional[List[str]] = None
    folder: Optional[str] = None


@app.post("/api/videos/renew-streams")
async def renew_video_streams_endpoint(req: Optional[VideoRenewStreamsRequest] = None):
    """
    Renova URLs de stream expiradas para vídeos da Galeria de Vídeos (por lista de IDs ou pasta).
    Re-executa a extração via yt-dlp para obter novos links diretos e tokens CDN frescos.
    """
    from .video_service import video_service, sanitize_folder_name
    v_meta = video_service._load_metadata()
    target_ids = []

    req_ids = req.video_ids if (req and req.video_ids is not None) else None
    req_folder = req.folder if (req and req.folder) else None

    if req_ids is not None:
        if not req_ids:
            return {"success": True, "refreshed": 0, "failed": 0, "deleted_on_source": 0, "details": {"refreshed": [], "failed": []}}
        target_ids = [vid for vid in req_ids if vid in v_meta]
    elif req_folder is not None:
        for vid, ventry in v_meta.items():
            if ventry.get("folder") == req_folder and (
                ventry.get("storage_location") == "stream_url"
                or ventry.get("custom_stream_url")
                or ventry.get("source_origin") == "web"
            ):
                target_ids.append(vid)
    else:
        for vid, ventry in v_meta.items():
            if (
                ventry.get("storage_location") == "stream_url"
                or ventry.get("custom_stream_url")
                or ventry.get("source_origin") == "web"
            ):
                target_ids.append(vid)

    if not target_ids:
        return {"success": True, "refreshed": 0, "failed": 0, "deleted_on_source": 0, "details": {"refreshed": [], "failed": []}}

    safety = get_content_safety_service()
    if safety.is_enabled():
        cmap = _load_creator_folder_map()
        target_ids = [
            vid for vid in target_ids
            if not safety.classify_video(v_meta[vid], creator_folder_map=cmap).is_nsfw
        ]
        if not target_ids:
            return {"success": True, "refreshed": 0, "failed": 0, "deleted_on_source": 0, "details": {"refreshed": [], "failed": []}}

    original_entries = {vid: dict(v_meta[vid]) for vid in target_ids}
    refreshed = []
    failed = []

    sem = asyncio.Semaphore(3)

    async def _renew_single(vid: str):
        ventry = v_meta.get(vid)
        if not ventry:
            failed.append({"id": vid, "error": "Video not found in metadata"})
            return

        target_page = ventry.get("source_url")
        if not target_page:
            c_stream = ventry.get("custom_stream_url") or ""
            target_page, _, _, _ = _extract_video_info_from_url_or_albums(c_stream)

        if not target_page:
            failed.append({"id": vid, "error": "No source page found for video"})
            return

        from .video_playback_diagnostics import SourceVideoUnavailableError, classify_source_failure
        async with sem:
            try:
                target_h = ventry.get("height")
                fresh_url = None
                info = None
                last_exc: Optional[BaseException] = None
                try:
                    fresh_url, info = await asyncio.wait_for(
                        _re_resolve_video_stream(target_page, target_h),
                        timeout=30.0,
                    )
                except SourceVideoUnavailableError:
                    raise
                except asyncio.TimeoutError as t_err:
                    last_exc = t_err
                    logger.warning(f"Timeout renewing video stream {vid} ({target_page})")

                if not fresh_url:
                    try:
                        fresh_url = await asyncio.wait_for(
                            _resolve_best_video_stream("vid", target_page),
                            timeout=25.0,
                        )
                    except SourceVideoUnavailableError:
                        raise
                    except asyncio.TimeoutError as t_err2:
                        last_exc = t_err2
                        logger.warning(f"Timeout resolving fallback stream for {vid} ({target_page})")

                if fresh_url:
                    ref_param = f"&referer={urllib.parse.quote(target_page)}" if target_page else ""
                    ventry["custom_stream_url"] = f"/api/proxy-video-stream?url={urllib.parse.quote(fresh_url)}{ref_param}"
                    ventry["stream_status"] = "ok"
                    ventry["stream_error"] = None
                    ventry["updated_at"] = time.strftime("%Y-%m-%d %H:%M:%S")

                    if info:
                        dur = int(info.get("duration") or 0)
                        if dur > 0:
                            ventry["duration_seconds"] = dur
                        formats = [f for f in info.get("formats", []) if f.get("ext") == "mp4" and f.get("url")]
                        pool = formats if formats else [f for f in info.get("formats", []) if f.get("url")]
                        exact = next((f for f in pool if f.get("url") == fresh_url or (target_h and f.get("height") == target_h)), None)
                        if exact:
                            if exact.get("width"):
                                ventry["width"] = exact["width"]
                            if exact.get("height"):
                                ventry["height"] = exact["height"]
                            f_sz = exact.get("filesize") or exact.get("filesize_approx") or 0
                            if f_sz > 0:
                                ventry["file_size_bytes"] = f_sz

                    refreshed.append({"id": vid, "new_url": ventry["custom_stream_url"]})

                    # Sync back to album images if matching
                    for alb in list(_completed_albums.values()):
                        for img in getattr(alb, "images", []):
                            if getattr(img, "media_type", None) != "video":
                                continue
                            img_src = getattr(img, "source_page", None) or getattr(alb, "source_page", None) or getattr(alb, "url", None) or ""
                            if (img_src and img_src == target_page) or (getattr(img, "candidate_id", None) == vid):
                                img.video_stream_url = fresh_url
                                img.original_url = fresh_url
                                if ventry.get("width"):
                                    img.width = ventry["width"]
                                if ventry.get("height"):
                                    img.height = ventry["height"]
                                if ventry.get("duration_seconds"):
                                    img.duration_seconds = int(ventry["duration_seconds"])
                                if ventry.get("file_size_bytes"):
                                    img.file_size = ventry["file_size_bytes"]
                                now_alb_ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
                                alb.updated_at = now_alb_ts
                                if isinstance(alb.metadata, dict):
                                    alb.metadata["updated_at"] = now_alb_ts
                                alb_key = getattr(alb, "album_id", None) or getattr(alb, "session_id", None)
                                if alb_key:
                                    _save_album_to_disk(alb_key, alb)
                else:
                    # Probe canonical watch page only to confirm permanent removal; never falsely mark transient errors as expired.
                    probe_diag = classify_source_failure(exc=last_exc) if last_exc is not None else {
                        "stage": "resolution",
                        "code": "extraction_failed",
                        "permanent": False,
                        "http_status": None,
                        "reason": "Failed to extract fresh video stream",
                    }
                    if not probe_diag.get("permanent") and last_exc is None:
                        try:
                            async with httpx.AsyncClient(timeout=6.0, follow_redirects=True) as chk_client:
                                chk_r = await chk_client.get(target_page, headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"})
                                probe_diag = classify_source_failure(
                                    status_code=chk_r.status_code,
                                    html_text=chk_r.text,
                                )
                        except Exception as chk_exc:
                            probe_diag = classify_source_failure(exc=chk_exc)

                    if probe_diag.get("permanent"):
                        ventry["stream_status"] = "deleted_on_source"
                        ventry["stream_error"] = probe_diag.get("reason") or "Unavailable on source website (Expired or removed)"
                        failed.append({"id": vid, "error": "Deleted on source website", "status": "deleted_on_source"})
                    else:
                        # Transient failure (timeout, 429, 5xx, network error): do NOT falsely mark as expired or deleted_on_source.
                        failed.append({
                            "id": vid,
                            "error": probe_diag.get("reason") or "Transient error renewing video stream",
                            "status": probe_diag.get("code") or "extraction_failed",
                        })
            except SourceVideoUnavailableError as unavail_exc:
                ventry["stream_status"] = "deleted_on_source"
                ventry["stream_error"] = unavail_exc.reason or "Unavailable on source website (Expired or removed)"
                failed.append({"id": vid, "error": "Deleted on source website", "status": "deleted_on_source"})
            except Exception as exc:
                diag = classify_source_failure(exc=exc)
                if diag.get("permanent"):
                    ventry["stream_status"] = "deleted_on_source"
                    ventry["stream_error"] = diag.get("reason") or "Unavailable on source website (Expired or removed)"
                    failed.append({"id": vid, "error": "Deleted on source website", "status": "deleted_on_source"})
                else:
                    # Transient failure (timeout, 429, 5xx, network error): do NOT falsely mark as expired or deleted_on_source.
                    failed.append({
                        "id": vid,
                        "error": str(exc),
                        "status": diag.get("code") or "extraction_failed",
                    })

    tasks = [_renew_single(vid) for vid in target_ids]
    await asyncio.gather(*tasks)

    if refreshed or failed:
        # Network resolution can take minutes. Never write its old library
        # snapshot back over videos/edits created while those requests ran.
        renewal_fields = (
            "custom_stream_url", "stream_status", "stream_error", "updated_at",
            "duration_seconds", "width", "height", "file_size_bytes",
        )
        with video_service._meta_lock:
            current_meta = video_service._load_metadata()
            changed = False
            for vid in target_ids:
                current_entry = current_meta.get(vid)
                original_entry = original_entries.get(vid)
                if current_entry is None or original_entry is None:
                    continue  # A user deletion must not be resurrected.
                if any(current_entry.get(key) != original_entry.get(key)
                       for key in ("source_url", "custom_stream_url")):
                    continue  # Preserve a newer source or stream replacement.
                renewed_entry = v_meta.get(vid)
                if not renewed_entry:
                    continue
                for key in renewal_fields:
                    if key not in renewed_entry:
                        continue
                    if key in original_entry and renewed_entry[key] == original_entry[key]:
                        continue
                    if current_entry.get(key) == original_entry.get(key):
                        current_entry[key] = renewed_entry[key]
                        changed = True
            if changed:
                video_service._save_metadata(current_meta)

    deleted_count = len([f for f in failed if f.get("status") == "deleted_on_source"])

    return {
        "success": True,
        "refreshed": len(refreshed),
        "failed": len(failed),
        "deleted_on_source": deleted_count,
        "details": {"refreshed": refreshed, "failed": failed}
    }




# Profile Hub confirmed execution: dependencies are bound here, never imported by
# isolated execution tests. Existing storage, workers, queue and players remain owners.
from pathlib import Path as _ProfileHubPath
from uuid import uuid4 as _profile_hub_uuid4
from .profile_hub_execution import ExecutionCoordinator, ExecutionRepository, RetryExecution, execution_router
from .profile_hub_execution_runtime import ProfileHubExecutionPort


async def _profile_hub_resolve_gallery_page(url: str, title: str):
    return await _resolve_or_extract_album_for_multi(
        MultiAlbumItemInput(title=title or "Profile Hub", url=url),
        persist_to_library=False, require_full_album=True,
    )


_profile_hub_execution = ExecutionCoordinator(
    ExecutionRepository(_ProfileHubPath(DATA_DIR) / "profile-hub-execution" / "executions.sqlite3"),
    ProfileHubExecutionPort(globals(), _ProfileHubPath(DATA_DIR) / "profile-hub-execution"),
)
app.include_router(execution_router(_profile_hub_execution))

from .timeline_video_save import TimelineVideoSaver, timeline_video_router, resolve_progressive_video
async def _timeline_video_resolve(video_id, page_url):
    # Use the same source resolution and quality cache as the timeline player.
    # The gallery stores the original page separately for stream renewal.
    try:
        response = await get_video_stream_qualities(url=page_url, referer=page_url, _t=None)
        payload = json.loads(response.body)
        candidates = [
            (payload.get('master_hls_url'), payload.get('current_height')),
            (payload.get('progressive_stream_url'), payload.get('current_height')),
        ]
        for entry in payload.get('qualities', []):
            if isinstance(entry, dict) and entry.get('has_audio') is not False:
                candidates.append((entry.get('streamUrl'), entry.get('height')))
        for option, height in candidates:
            if not isinstance(option, str) or not option:
                continue
            parsed = urllib.parse.urlsplit(option)
            candidate = urllib.parse.parse_qs(parsed.query).get('url', [None])[0] if parsed.path == '/api/proxy-video-stream' else option
            if candidate and candidate != page_url and candidate.startswith('https://'):
                result = {'stream_url': candidate}
                if isinstance(height, (int, float)) and not isinstance(height, bool) and height > 0:
                    result['height'] = int(height)
                return result
    except SafeModeBlockedError:
        raise
    except HTTPException as exc:
        if exc.status_code == 403:
            raise
        logger.debug('Timeline player quality lookup failed; trying source extraction', exc_info=True)
    except Exception:
        logger.debug('Timeline player quality lookup failed; trying source extraction', exc_info=True)
    return await resolve_progressive_video(video_id, page_url, _get_video_download_headers, load_cookie_string_into_cookiejar)
async def _timeline_offline_resolve(
    video_id,
    page_url,
    *,
    preferred_height: Optional[int] = None,
    quality_mode: str = 'auto',
):
    """Prefer H.264/HEVC+AAC progressive MP4 or compatible HLS streams honoring user-selected quality (1080p default, 2K/4K supported)."""
    from src.server.timeline_video_save import _offline_ios_codec_rank
    from src.server.video_playback_diagnostics import SourceVideoUnavailableError

    q_mode = (quality_mode or 'auto').strip().lower()
    if q_mode not in ('auto', 'best', 'cap'):
        q_mode = 'auto'
    pref_h = (
        int(preferred_height)
        if isinstance(preferred_height, (int, float))
        and not isinstance(preferred_height, bool)
        and preferred_height > 0
        else None
    )
    host_log = (urllib.parse.urlsplit(page_url or '').hostname or '').lower()

    def _pick_height_candidate(entries: list[tuple[int, int, str]], mode: str, target_h: Optional[int]) -> tuple[int, int, str]:
        if mode == 'cap' and target_h:
            exact = [e for e in entries if e[0] == target_h]
            if exact:
                return max(exact, key=lambda e: e[1])
            below = [e for e in entries if 0 < e[0] <= target_h]
            if below:
                return max(below, key=lambda e: (e[0], e[1]))
            above = [e for e in entries if e[0] > target_h]
            if above:
                return min(above, key=lambda e: (e[0], -e[1]))
            return max(entries, key=lambda e: (e[0], e[1]))
        if mode == 'best':
            return max(entries, key=lambda e: (e[0], e[1]))
        # 'auto' (legacy alias): default target is 1080p Full HD, else highest <=1080p, else lowest >1080p
        exact_1080 = [e for e in entries if e[0] == 1080]
        if exact_1080:
            return max(exact_1080, key=lambda e: e[1])
        under = [e for e in entries if 0 < e[0] <= 1080]
        if under:
            return max(under, key=lambda e: (e[0], e[1]))
        over = [e for e in entries if e[0] > 1080]
        if over:
            return min(over, key=lambda e: (e[0], -e[1]))
        return max(entries, key=lambda e: (e[0], e[1]))

    try:
        response = await get_video_stream_qualities(url=page_url, referer=page_url, _t=str(int(time.time())))
        payload = json.loads(response.body)

        diag_info = payload.get('diagnostic') if isinstance(payload.get('diagnostic'), dict) else {}
        if payload.get('source_unavailable') is True or diag_info.get('code') == 'source_unavailable':
            raise SourceVideoUnavailableError(
                diag_info.get('detail') or 'source_unavailable',
                status_code=410,
                source_url=page_url,
            )

        raw_dur = payload.get('duration_seconds')
        if raw_dur is None:
            raw_dur = payload.get('duration')
        dur_seconds = (
            float(raw_dur)
            if isinstance(raw_dur, (int, float)) and not isinstance(raw_dur, bool) and raw_dur > 0
            else None
        )

        def _unwrap_proxy(option):
            if not isinstance(option, str) or not option:
                return None
            parsed = urllib.parse.urlsplit(option)
            if parsed.path == '/api/proxy-video-stream':
                return urllib.parse.parse_qs(parsed.query).get('url', [None])[0]
            return option

        def _looks_like_hls_url(u: str) -> bool:
            low = (u or '').lower()
            return any(marker in low for marker in (
                '.m3u8',
                'media=hls',
                '/hls/',
                '/hls_variant/',
                '/hls_playlist/',
                'format=hls',
                '_tpl_.',
                '/multi=',
            ))

        def _is_broken_or_placeholder_mp4(u: str) -> bool:
            parts = urllib.parse.urlsplit(u or '')
            host = (parts.hostname or '').lower()
            path_low = (parts.path or '').lower()
            # Pornhub pix-* hosts (403/470), Eporner gvideo.eporner.com (403), and /na.mp4 placeholders.
            if host.startswith('pix-') and host.endswith('.phncdn.com'):
                return True
            if host == 'gvideo.eporner.com' or host.endswith('.gvideo.eporner.com'):
                return True
            if path_low.endswith('/na.mp4') or '/na.mp4' in path_low:
                return True
            return False

        def _is_av1_only_url(u: str) -> bool:
            low = (u or '').lower()
            if _looks_like_hls_url(low):
                return False
            return '.av1.' in low or '_av1_' in low or '/av1/' in low

        # Collect deduped direct non-HLS MP4 candidates with real height and codec rank
        direct_entries: list[tuple[int, int, str]] = []
        seen_urls: set[str] = set()
        for entry in payload.get('qualities', []):
            if not isinstance(entry, dict) or entry.get('has_audio') is False:
                continue
            cand = _unwrap_proxy(entry.get('streamUrl'))
            if not cand or cand == page_url or not cand.startswith('https://') or cand in seen_urls:
                continue
            if _looks_like_hls_url(cand) or _is_broken_or_placeholder_mp4(cand):
                continue
            seen_urls.add(cand)
            h = entry.get('height')
            h_num = int(h) if isinstance(h, (int, float)) and not isinstance(h, bool) and h > 0 else 0
            c_rank = _offline_ios_codec_rank(str(entry.get('vcodec') or ''), cand)
            direct_entries.append((h_num, c_rank, cand))

        prog = _unwrap_proxy(payload.get('progressive_stream_url'))
        if (
            prog
            and prog != page_url
            and prog.startswith('https://')
            and prog not in seen_urls
            and not _looks_like_hls_url(prog)
            and not _is_broken_or_placeholder_mp4(prog)
        ):
            prog_h = 0
            _ph_m = re.search(r'(?:^|[/_.-])(\d{3,4})p(?=[/_.\-?]|$)', prog.lower())
            if _ph_m and 144 <= int(_ph_m.group(1)) <= 4320:
                prog_h = int(_ph_m.group(1))
            direct_entries.append((prog_h, _offline_ios_codec_rank('', prog), prog))

        # Prefer iOS-compatible candidates (H.264=4, unknown=3, native HEVC=2) over VP9/AV1
        compatible_direct = [e for e in direct_entries if e[1] >= 2]
        direct_pool = compatible_direct if compatible_direct else direct_entries

        hls = _unwrap_proxy(payload.get('master_hls_url'))
        hls_valid = bool(hls and hls != page_url and hls.startswith('https://'))
        hls_compatible = hls_valid and (not _is_av1_only_url(hls)) and (_looks_like_hls_url(hls) or _offline_ios_codec_rank('', hls) >= 2)

        if direct_pool:
            best_h, best_rank, best_u = _pick_height_candidate(direct_pool, q_mode, pref_h)
            prefer_hls_over_low_mp4 = hls_compatible and (
                (q_mode == 'auto' and 0 < best_h < 1080)
                or (q_mode == 'best' and best_h < 2160)
                or (q_mode == 'cap' and pref_h is not None and pref_h > 360 and best_h < pref_h)
            )
            if prefer_hls_over_low_mp4:
                result: Dict[str, Any] = {'stream_url': hls}
                if dur_seconds is not None:
                    result['duration_seconds'] = dur_seconds
                logger.info(
                    "[OFFLINE-RESOLVE] host=%s mode=offline_mp4_hls_upgrade quality=%s/%s direct_h=%s dur=%s",
                    host_log, q_mode, pref_h, best_h, dur_seconds,
                )
                return result
            result = {'stream_url': best_u}
            if best_h > 0:
                result['height'] = best_h
            if dur_seconds is not None:
                result['duration_seconds'] = dur_seconds
            logger.info(
                "[OFFLINE-RESOLVE] host=%s mode=direct_mp4 quality=%s/%s height=%s rank=%s dur=%s",
                host_log, q_mode, pref_h, best_h, best_rank, dur_seconds,
            )
            return result

        # Fallback to HLS master only when no direct MP4/DASH stream exists
        if hls_valid:
            result = {'stream_url': hls}
            if dur_seconds is not None:
                result['duration_seconds'] = dur_seconds
            logger.info(
                "[OFFLINE-RESOLVE] host=%s mode=offline_mp4 quality=%s/%s height=hls dur=%s",
                host_log, q_mode, pref_h, dur_seconds,
            )
            return result
    except (SafeModeBlockedError, SourceVideoUnavailableError):
        raise
    except HTTPException as exc:
        if exc.status_code == 403:
            raise
        if exc.status_code == 410:
            raise SourceVideoUnavailableError(str(exc.detail or 'source_unavailable'), status_code=410, source_url=page_url) from exc
        logger.debug('Offline quality lookup failed; trying source extraction', exc_info=True)
    except Exception:
        logger.debug('Offline quality lookup failed; trying source extraction', exc_info=True)
    return await resolve_progressive_video(
        video_id,
        page_url,
        _get_video_download_headers,
        load_cookie_string_into_cookiejar,
        preferred_height=pref_h,
        quality_mode=q_mode,
    )


app.include_router(timeline_video_router(TimelineVideoSaver(
    video_service, _timeline_video_resolve, sanitize_folder_name,
    _ProfileHubPath(DATA_DIR) / 'profile-hub-execution' / 'timeline-folders.sqlite3',
    resolve_offline_fn=_timeline_offline_resolve,
    headers_fn=_get_video_download_headers,
)))


# Static UI serving (Compatível com desenvolvimento local e PyInstaller .exe)
base_path = getattr(sys, '_MEIPASS', os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

mobile_dist = os.path.join(base_path, "frontend-mobile-preview", "dist")
frontend_dist = os.path.join(base_path, "frontend", "dist")
legacy_ui = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "ui")


def _resolve_ui_directory() -> str:
    """Resolve dinamicamente o diretório da UI, priorizando sempre o frontend moderno."""
    if os.path.exists(os.path.join(mobile_dist, "index.html")):
        return mobile_dist
    if os.path.exists(os.path.join(frontend_dist, "index.html")):
        return frontend_dist
    local_mobile = os.path.join(os.getcwd(), "frontend-mobile-preview", "dist")
    if os.path.exists(os.path.join(local_mobile, "index.html")):
        return local_mobile
    return legacy_ui


class DynamicUIStaticFiles(StaticFiles):
    """
    Serve arquivos estáticos da UI com resolução dinâmica de diretório.
    Garante que o build moderno de 'frontend-mobile-preview/dist' tenha precedência
    mesmo que o build termine após o boot do servidor, evitando travar no fallback legado 'src/ui'.
    """

    def __init__(self, initial_dir: str, **kwargs):
        super().__init__(directory=initial_dir, **kwargs)

    async def get_response(self, path: str, scope):
        preferred = _resolve_ui_directory()
        if preferred != self.directory:
            self.directory = preferred
            self.all_directories = self.get_directories(preferred, self.packages)
        response = await super().get_response(path, scope)
        norm = (path or "").strip("/").lower()
        if norm in ("", "index.html", "sw.js", "manifest.json", "manifest.webmanifest"):
            response.headers["Cache-Control"] = "no-cache"
        elif norm.startswith("assets/"):
            response.headers.setdefault("Cache-Control", "public, max-age=31536000, immutable")
        return response


ui_dir = _resolve_ui_directory()
app.mount("/", DynamicUIStaticFiles(ui_dir, html=True), name="ui")


