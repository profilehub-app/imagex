"""FastAPI sub-router for IMAGEX Connect LAN Handoff & Remote Control (Phase 12 / U8).

Mounted inside `create_music_router()` under `/api/music/devices/*`.
SSE stream enforces Safe Mode check <= 1s and emits `safe_mode_revoke` on lock.
"""
from __future__ import annotations

import asyncio
import json
import queue
import re
from typing import Any, Literal

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field

from .music_catalog_router import MusicRouterDeps
from .music_devices_service import MAX_HANDOFF_QUEUE_ITEMS, MusicDeviceRegistry

_HEADERS = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}
_SSE_HEADERS = {
    "Cache-Control": "no-cache",
    "X-Accel-Buffering": "no",
    "Connection": "keep-alive",
    "X-Content-Type-Options": "nosniff",
}
_DEVICE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")


class DeviceRegisterInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    device_id: str = Field(pattern=r"^[A-Za-z0-9_-]{8,64}$")
    label: str = Field(min_length=1, max_length=60)
    kind: Literal["desktop", "mobile", "tablet", "web"] = "web"


class DeviceHeartbeatInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    device_id: str = Field(pattern=r"^[A-Za-z0-9_-]{8,64}$")
    label: str | None = Field(default=None, max_length=60)
    is_playing: bool | None = None
    current_title: str | None = Field(default=None, max_length=240)
    current_artist: str | None = Field(default=None, max_length=240)
    recording_id: str | None = Field(default=None, max_length=240)
    cover_url: str | None = Field(default=None, max_length=1000)
    position_sec: float | None = Field(default=None, ge=0.0)
    duration_sec: float | None = Field(default=None, ge=0.0)
    volume: float | None = Field(default=None, ge=0.0, le=1.0)
    muted: bool | None = None
    shuffle: bool | None = None
    repeat: Literal["off", "all", "one"] | None = None
    active_jam_id: str | None = Field(default=None, max_length=64)


class DeviceHandoffInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    from_device_id: str = Field(pattern=r"^[A-Za-z0-9_-]{8,64}$")
    handoff_id: str = Field(min_length=4, max_length=64)
    position_sec: float = Field(default=0.0, ge=0.0)
    is_playing: bool = True
    shuffle: bool = False
    repeat: Literal["off", "all", "one"] = "off"
    current_index: int = Field(default=0, ge=0, lt=MAX_HANDOFF_QUEUE_ITEMS)
    queue: list[dict[str, Any]] = Field(min_length=1, max_length=MAX_HANDOFF_QUEUE_ITEMS)


class DeviceCommandInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    from_device_id: str = Field(pattern=r"^[A-Za-z0-9_-]{8,64}$")
    command: Literal[
        "play",
        "pause",
        "next",
        "previous",
        "seek",
        "volume",
        "mute",
        "shuffle",
        "repeat",
        "handoff_ack",
        "pull_request",
    ]
    value: Any = None


def _format_sse(event: str, data: dict[str, Any]) -> str:
    return f"event: {event}\ndata: {json.dumps(data, separators=(',', ':'))}\n\n"


def create_music_devices_router(
    deps: MusicRouterDeps,
    registry: MusicDeviceRegistry,
    *,
    sse_poll_interval_sec: float = 0.5,
    max_sse_idle_ticks: int | None = None,
) -> APIRouter:
    router = APIRouter(include_in_schema=False)

    @router.post("/devices/register")
    async def register_device(payload: DeviceRegisterInput, request: Request):
        deps.guard(request)
        rec = registry.register(payload.device_id, payload.label, payload.kind)
        deps.guard(request)
        return JSONResponse({"device": rec, "devices": registry.list_devices()}, headers=_HEADERS)

    @router.post("/devices/heartbeat")
    async def heartbeat_device(payload: DeviceHeartbeatInput, request: Request):
        deps.guard(request)
        updates = {
            field_name: getattr(payload, field_name)
            for field_name in payload.model_fields_set
            if field_name != "device_id"
        }
        rec = registry.heartbeat(payload.device_id, **updates)
        if rec is None:
            raise HTTPException(404, "device_not_registered", headers=_HEADERS)
        deps.guard(request)
        return JSONResponse({"device": rec}, headers=_HEADERS)

    @router.get("/devices")
    async def list_devices(request: Request):
        deps.guard(request)
        return JSONResponse({"devices": registry.list_devices()}, headers=_HEADERS)

    @router.get("/devices/events")
    async def device_events(
        request: Request,
        device_id: str = Query(..., min_length=8, max_length=64),
    ):
        deps.guard(request)
        if not _DEVICE_ID_RE.fullmatch(device_id):
            raise HTTPException(422, "invalid_device_id", headers=_HEADERS)

        sub_id, q = registry.subscribe(device_id)

        async def event_generator():
            idle_ticks = 0
            try:
                yield _format_sse("connected", {"device_id": device_id, "devices": registry.list_devices()})
                while True:
                    if deps.safe_mode_enabled():
                        registry.purge_for_safe_mode()
                        yield _format_sse("safe_mode_revoke", {"reason": "safe_mode"})
                        break
                    if await request.is_disconnected():
                        break
                    try:
                        msg = q.get_nowait()
                    except queue.Empty:
                        idle_ticks += 1
                        if idle_ticks % 10 == 0:
                            registry.prune_expired()
                        if max_sse_idle_ticks is not None and idle_ticks >= max_sse_idle_ticks:
                            break
                        if idle_ticks % 20 == 0:
                            yield ": keepalive\n\n"
                        await asyncio.sleep(min(1.0, max(0.05, sse_poll_interval_sec)))
                        continue

                    ev_name = str(msg.get("event") or "message")
                    ev_data = msg.get("data") if isinstance(msg.get("data"), dict) else {}
                    yield _format_sse(ev_name, ev_data)
                    if ev_name == "safe_mode_revoke":
                        break
            finally:
                registry.unsubscribe(device_id, sub_id)

        return StreamingResponse(
            event_generator(),
            media_type="text/event-stream",
            headers=_SSE_HEADERS,
        )

    @router.post("/devices/{target_device_id}/handoff")
    async def handoff_to_device(target_device_id: str, payload: DeviceHandoffInput, request: Request):
        deps.guard(request)
        if not _DEVICE_ID_RE.fullmatch(target_device_id):
            raise HTTPException(422, "invalid_device_id", headers=_HEADERS)
        try:
            ok, delivered = registry.send_handoff(
                target_device_id,
                payload.from_device_id,
                payload.model_dump(),
            )
        except ValueError:
            raise HTTPException(422, "handoff_queue_too_large", headers=_HEADERS) from None
        if not ok:
            raise HTTPException(404, "target_device_not_found", headers=_HEADERS)
        deps.guard(request)
        return JSONResponse(
            {"accepted": True, "delivered_subscribers": delivered, "handoff_id": payload.handoff_id},
            headers=_HEADERS,
        )

    @router.post("/devices/{target_device_id}/command")
    async def command_device(target_device_id: str, payload: DeviceCommandInput, request: Request):
        deps.guard(request)
        if not _DEVICE_ID_RE.fullmatch(target_device_id):
            raise HTTPException(422, "invalid_device_id", headers=_HEADERS)
        ok, delivered = registry.send_command(
            target_device_id,
            payload.from_device_id,
            payload.command,
            payload.value,
        )
        if not ok:
            raise HTTPException(404, "target_device_not_found", headers=_HEADERS)
        deps.guard(request)
        return JSONResponse(
            {"accepted": True, "delivered_subscribers": delivered, "command": payload.command},
            headers=_HEADERS,
        )

    return router
