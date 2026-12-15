"""Core system routes for IMAGEX Studio (`/api/studio/health`, `/jobs/{job_id}/events`, `/models`)."""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Request
from fastapi.responses import StreamingResponse

from src.server.studio.auth_allowlist import STUDIO_QUERY_AUTH_GET_PATTERNS
from src.server.studio.job_runner import get_studio_job_runner
from src.server.studio.model_registry import MODEL_REGISTRY, list_models

studio_router = APIRouter(prefix="/api/studio", tags=["studio"])


def _probe_studio_db_status() -> dict[str, Any]:
    """Resilient lazy probe of studio_db (may be built in parallel by WS1)."""
    try:
        from src.server.studio import studio_db  # type: ignore[attr-defined]

        init_fn = getattr(studio_db, "init_studio_db", None)
        schema_ver = getattr(studio_db, "LATEST_SCHEMA_VERSION", getattr(studio_db, "SCHEMA_VERSION", None))
        return {
            "available": True,
            "hasInit": callable(init_fn),
            "schemaVersion": schema_ver,
        }
    except ImportError:
        return {
            "available": False,
            "hasInit": False,
            "schemaVersion": None,
        }


def _get_safe_mode_enabled() -> bool:
    try:
        from src.server.content_safety_service import get_content_safety_service

        return bool(get_content_safety_service().is_enabled())
    except Exception:
        return False


@studio_router.get("/health")
async def studio_health() -> dict[str, Any]:
    runner = get_studio_job_runner()
    return {
        "status": "ok",
        "module": "imagex_studio",
        "activeJobs": runner.active_job_count(),
        "queryAuthAllowlistCount": len(STUDIO_QUERY_AUTH_GET_PATTERNS),
        "modelsRegistered": len(MODEL_REGISTRY),
        "safeModeEnabled": _get_safe_mode_enabled(),
        "db": _probe_studio_db_status(),
    }


@studio_router.get("/jobs/{job_id}/events")
async def studio_job_events(job_id: str, request: Request) -> StreamingResponse:
    runner = get_studio_job_runner()
    raw_last_id = request.headers.get("last-event-id") or request.query_params.get("lastEventId")
    last_event_id: int | None = None
    if raw_last_id is not None:
        try:
            last_event_id = int(str(raw_last_id).strip())
        except ValueError:
            last_event_id = None

    return StreamingResponse(
        runner.subscribe(job_id, last_event_id=last_event_id),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-store",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@studio_router.get("/models")
async def studio_models() -> dict[str, Any]:
    models = list_models()
    return {
        "strictIntegrityMode": True,
        "total": len(models),
        "pinnedCount": sum(1 for item in models if item.get("pinned")),
        "installableCount": sum(1 for item in models if item.get("installable")),
        "models": models,
    }
