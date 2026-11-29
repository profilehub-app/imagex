"""FastAPI REST & SSE router for Content Safety (Safe Mode / NSFW Lock)."""
from __future__ import annotations

import asyncio
import json
from typing import Any, NoReturn

from fastapi import APIRouter, HTTPException
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel

from .content_safety_service import (
    InvalidPinError,
    PinRequiredError,
    PinThrottledError,
    SafeModeLockedError,
    get_content_safety_service,
)

router = APIRouter(prefix="/api/content-safety", tags=["Content Safety"])


def raise_safe_mode_blocked(
    reason: str = "safe_mode",
    message: str = "Content blocked while Safe Mode is active.",
) -> NoReturn:
    raise HTTPException(
        status_code=403,
        detail={"code": "SAFE_MODE_BLOCKED", "message": message, "reason": reason},
        headers={"Cache-Control": "no-store"},
    )


def raise_safe_mode_locked(
    reason: str = "safe_mode_locked",
    message: str = "Unlock Safe Mode before performing this action.",
) -> NoReturn:
    raise HTTPException(
        status_code=403,
        detail={"code": "SAFE_MODE_LOCKED", "message": message, "reason": reason},
        headers={"Cache-Control": "no-store"},
    )


def _no_store(payload: Any, status_code: int = 200) -> JSONResponse:
    return JSONResponse(
        content=payload,
        status_code=status_code,
        headers={"Cache-Control": "private, no-store"},
    )


class ToggleRequest(BaseModel):
    enabled: bool
    pin: str | None = None


class ConfigRequest(BaseModel):
    startLockedOnBoot: bool | None = None
    policies: dict[str, Any] | None = None
    pin: str | None = None
    newPin: str | None = None
    removePin: bool = False


class OverrideRequest(BaseModel):
    entityType: str
    entityId: str
    state: str


@router.get("/status")
async def get_content_safety_status():
    svc = get_content_safety_service()
    return _no_store(svc.get_status_payload())


@router.get("/events")
async def stream_content_safety_events():
    svc = get_content_safety_service()
    queue = svc.subscribe_events()

    async def event_stream():
        try:
            ready = {
                "type": "ready",
                "enabled": svc.is_enabled(),
                "revision": svc.get_revision(),
            }
            yield f"data: {json.dumps(ready)}\n\n"
            while True:
                try:
                    evt = await asyncio.wait_for(queue.get(), timeout=20.0)
                    yield f"data: {json.dumps(evt)}\n\n"
                except asyncio.TimeoutError:
                    yield f"data: {json.dumps({'type': 'ping', 'revision': svc.get_revision()})}\n\n"
        finally:
            svc.unsubscribe_events(queue)

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "private, no-store", "X-Accel-Buffering": "no"},
    )


@router.post("/toggle")
async def toggle_content_safety(req: ToggleRequest):
    svc = get_content_safety_service()
    try:
        payload = svc.toggle(req.enabled, pin=req.pin)
        return _no_store(payload)
    except PinThrottledError as exc:
        raise HTTPException(
            status_code=429,
            detail={
                "code": "SAFE_MODE_PIN_THROTTLED",
                "message": str(exc),
                "retryAfterSeconds": exc.retry_after,
            },
            headers={"Cache-Control": "no-store", "Retry-After": str(exc.retry_after)},
        ) from exc
    except (PinRequiredError, InvalidPinError) as exc:
        raise HTTPException(
            status_code=403,
            detail={"code": "SAFE_MODE_PIN_INVALID", "message": str(exc)},
            headers={"Cache-Control": "no-store"},
        ) from exc


@router.post("/config")
async def update_content_safety_config(req: ConfigRequest):
    svc = get_content_safety_service()
    try:
        payload = svc.update_config(
            start_locked_on_boot=req.startLockedOnBoot,
            policies=req.policies,
            pin=req.pin,
            new_pin=req.newPin,
            remove_pin=req.removePin,
        )
        return _no_store(payload)
    except PinThrottledError as exc:
        raise HTTPException(
            status_code=429,
            detail={
                "code": "SAFE_MODE_PIN_THROTTLED",
                "message": str(exc),
                "retryAfterSeconds": exc.retry_after,
            },
            headers={"Cache-Control": "no-store", "Retry-After": str(exc.retry_after)},
        ) from exc
    except (PinRequiredError, InvalidPinError) as exc:
        raise HTTPException(
            status_code=403,
            detail={"code": "SAFE_MODE_PIN_INVALID", "message": str(exc)},
            headers={"Cache-Control": "no-store"},
        ) from exc
    except ValueError as exc:
        raise HTTPException(
            status_code=400,
            detail={"code": "INVALID_CONFIG", "message": str(exc)},
            headers={"Cache-Control": "no-store"},
        ) from exc


@router.get("/overrides")
async def get_content_safety_overrides():
    svc = get_content_safety_service()
    try:
        return _no_store(svc.get_overrides_payload())
    except SafeModeLockedError as exc:
        raise_safe_mode_locked(exc.reason, exc.message)


@router.put("/override")
async def put_content_safety_override(req: OverrideRequest):
    svc = get_content_safety_service()
    try:
        res = svc.set_override(req.entityType, req.entityId, req.state)
        return _no_store(res)
    except SafeModeLockedError as exc:
        raise_safe_mode_locked(exc.reason, exc.message)
    except ValueError as exc:
        raise HTTPException(
            status_code=400,
            detail={"code": "INVALID_OVERRIDE", "message": str(exc)},
            headers={"Cache-Control": "no-store"},
        ) from exc


@router.delete("/learned-domains/{domain:path}")
async def delete_learned_safety_domain(domain: str):
    svc = get_content_safety_service()
    try:
        deleted = svc.delete_learned_domain(domain)
        return _no_store({"ok": True, "deleted": deleted, "domain": domain})
    except SafeModeLockedError as exc:
        raise_safe_mode_locked(exc.reason, exc.message)
