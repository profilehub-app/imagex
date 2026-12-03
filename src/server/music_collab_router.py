"""FastAPI sub-router for Collaborative LAN Playlists & Jam Sessions (Phase 13 / U9)."""
from __future__ import annotations

import asyncio
import json
import queue
from typing import Any, Literal

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field

from .music_catalog_router import MusicRouterDeps
from .music_collab_service import (
    CollabForbiddenError,
    CollabNotFoundError,
    MusicCollabService,
    RevisionConflictError,
)
from .music_jam_service import MusicJamRegistry

_HEADERS = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}
_SSE_HEADERS = {
    "Cache-Control": "no-cache",
    "X-Accel-Buffering": "no",
    "Connection": "keep-alive",
    "X-Content-Type-Options": "nosniff",
}


class EnableCollabInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    owner_name: str = Field(default="Owner", min_length=1, max_length=60)
    title: str = Field(min_length=1, max_length=160)
    description: str = Field(default="", max_length=500)
    items: list[dict[str, Any]] = Field(default_factory=list, max_length=1000)


class CreateInviteInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    role: Literal["editor", "viewer"] = "editor"
    ttl_hours: int = Field(default=24, ge=1, le=168)


class JoinInviteInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    display_name: str = Field(min_length=1, max_length=60)


class MutateCollabInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    actor_name: str = Field(default="Member", min_length=1, max_length=60)
    expected_revision: int = Field(ge=1)
    action: Literal["add", "remove", "reorder"]
    item: dict[str, Any] | None = None
    entry_id: str | None = Field(default=None, max_length=64)
    from_index: int | None = Field(default=None, ge=0)
    to_index: int | None = Field(default=None, ge=0)


class CreateJamInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    host_device_id: str = Field(min_length=4, max_length=64)
    host_name: str = Field(min_length=1, max_length=60)
    allow_guest_controls: bool = True
    current_track: dict[str, Any] | None = None


class JoinJamInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    join_code: str = Field(min_length=4, max_length=16)
    device_id: str = Field(min_length=4, max_length=64)
    display_name: str = Field(min_length=1, max_length=60)


class JamQueueInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    actor_name: str = Field(default="Guest", min_length=1, max_length=60)
    track: dict[str, Any]


class JamPlaybackInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    device_id: str = Field(min_length=4, max_length=64)
    is_playing: bool | None = None
    position_sec: float | None = Field(default=None, ge=0.0)
    advance_next: bool = False


class JamEndInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    device_id: str = Field(min_length=4, max_length=64)


def _format_sse(event: str, data: dict[str, Any]) -> str:
    return f"event: {event}\ndata: {json.dumps(data, separators=(',', ':'))}\n\n"


def create_music_collab_router(
    deps: MusicRouterDeps,
    collab_service: MusicCollabService,
    jam_registry: MusicJamRegistry,
    *,
    sse_poll_interval_sec: float = 0.5,
    max_sse_idle_ticks: int | None = None,
) -> APIRouter:
    router = APIRouter(include_in_schema=False)

    def _actor_id(request: Request) -> str:
        return deps.owner_scope_for_request(request)

    # ── Collaborative Playlists (SQLite v5) ──────────────────────────────────

    @router.post("/collab/playlists/{playlist_id}/enable")
    def enable_collab(playlist_id: str, payload: EnableCollabInput, request: Request):
        deps.guard(request)
        state = collab_service.enable_collaboration(
            playlist_id=playlist_id,
            owner_id=_actor_id(request),
            owner_name=payload.owner_name,
            title=payload.title,
            description=payload.description,
            items=payload.items,
        )
        deps.guard(request)
        return JSONResponse(state, headers=_HEADERS)

    @router.get("/collab/playlists/{playlist_id}")
    def get_collab_playlist(playlist_id: str, request: Request):
        deps.guard(request)
        try:
            state = collab_service.get_state(playlist_id)
        except CollabNotFoundError:
            raise HTTPException(404, "collab_playlist_not_found", headers=_HEADERS) from None
        return JSONResponse(state, headers=_HEADERS)

    @router.post("/collab/playlists/{playlist_id}/invites")
    def create_collab_invite(playlist_id: str, payload: CreateInviteInput, request: Request):
        deps.guard(request)
        try:
            inv = collab_service.create_invite(
                playlist_id=playlist_id,
                actor_id=_actor_id(request),
                role=payload.role,
                ttl_hours=payload.ttl_hours,
            )
        except CollabNotFoundError:
            raise HTTPException(404, "collab_playlist_not_found", headers=_HEADERS) from None
        except CollabForbiddenError:
            raise HTTPException(403, "owner_required", headers=_HEADERS) from None
        return JSONResponse(inv, headers=_HEADERS)

    @router.delete("/collab/playlists/{playlist_id}/invites/{invite_code}")
    def revoke_collab_invite(playlist_id: str, invite_code: str, request: Request):
        deps.guard(request)
        try:
            collab_service.revoke_invite(
                playlist_id=playlist_id,
                invite_code=invite_code,
                actor_id=_actor_id(request),
            )
        except CollabNotFoundError:
            raise HTTPException(404, "collab_playlist_not_found", headers=_HEADERS) from None
        except CollabForbiddenError:
            raise HTTPException(403, "owner_required", headers=_HEADERS) from None
        return JSONResponse({"revoked": True}, headers=_HEADERS)

    @router.post("/collab/invites/{invite_code}/join")
    def join_collab_invite(invite_code: str, payload: JoinInviteInput, request: Request):
        deps.guard(request)
        try:
            state = collab_service.join_by_invite(
                invite_code=invite_code,
                collaborator_id=_actor_id(request),
                display_name=payload.display_name,
            )
        except CollabNotFoundError:
            raise HTTPException(404, "invite_invalid_or_expired", headers=_HEADERS) from None
        return JSONResponse(state, headers=_HEADERS)

    @router.post("/collab/playlists/{playlist_id}/mutate")
    def mutate_collab_playlist(playlist_id: str, payload: MutateCollabInput, request: Request):
        deps.guard(request)
        try:
            state = collab_service.mutate_items(
                playlist_id=playlist_id,
                actor_id=_actor_id(request),
                actor_name=payload.actor_name,
                expected_revision=payload.expected_revision,
                action=payload.action,
                item=payload.item,
                entry_id=payload.entry_id,
                from_index=payload.from_index,
                to_index=payload.to_index,
            )
        except CollabNotFoundError as exc:
            raise HTTPException(404, str(exc), headers=_HEADERS) from None
        except CollabForbiddenError:
            raise HTTPException(403, "editor_role_required", headers=_HEADERS) from None
        except RevisionConflictError as exc:
            return JSONResponse(
                {"detail": "revision_conflict", "current_revision": exc.current_revision},
                status_code=409,
                headers=_HEADERS,
            )
        except ValueError as exc:
            raise HTTPException(422, str(exc), headers=_HEADERS) from None
        return JSONResponse(state, headers=_HEADERS)

    @router.delete("/collab/playlists/{playlist_id}/collaborators/{target_id}")
    def remove_collaborator(playlist_id: str, target_id: str, request: Request):
        deps.guard(request)
        try:
            state = collab_service.remove_collaborator(
                playlist_id=playlist_id,
                actor_id=_actor_id(request),
                target_id=target_id,
            )
        except CollabNotFoundError:
            raise HTTPException(404, "collab_playlist_not_found", headers=_HEADERS) from None
        except CollabForbiddenError:
            raise HTTPException(403, "owner_required", headers=_HEADERS) from None
        except ValueError as exc:
            raise HTTPException(422, str(exc), headers=_HEADERS) from None
        return JSONResponse(state, headers=_HEADERS)

    # ── LAN Jam Listening Sessions (100% RAM) ────────────────────────────────

    @router.post("/jam/create")
    def create_jam(payload: CreateJamInput, request: Request):
        deps.guard(request)
        snap = jam_registry.create_jam(
            host_device_id=payload.host_device_id,
            host_name=payload.host_name,
            allow_guest_controls=payload.allow_guest_controls,
            current_track=payload.current_track,
        )
        return JSONResponse(snap, headers=_HEADERS)

    @router.post("/jam/join")
    def join_jam(payload: JoinJamInput, request: Request):
        deps.guard(request)
        snap = jam_registry.join_by_code(
            join_code=payload.join_code,
            device_id=payload.device_id,
            display_name=payload.display_name,
        )
        if snap is None:
            raise HTTPException(404, "jam_not_found", headers=_HEADERS)
        return JSONResponse(snap, headers=_HEADERS)

    @router.get("/jam/{jam_id}")
    def get_jam(jam_id: str, request: Request):
        deps.guard(request)
        snap = jam_registry.get_jam(jam_id)
        if snap is None:
            raise HTTPException(404, "jam_not_found", headers=_HEADERS)
        return JSONResponse(snap, headers=_HEADERS)

    @router.post("/jam/{jam_id}/queue")
    def add_jam_queue(jam_id: str, payload: JamQueueInput, request: Request):
        deps.guard(request)
        try:
            snap = jam_registry.add_to_queue(
                jam_id=jam_id,
                actor_name=payload.actor_name,
                track=payload.track,
            )
        except ValueError:
            raise HTTPException(422, "jam_queue_full", headers=_HEADERS) from None
        if snap is None:
            raise HTTPException(404, "jam_not_found", headers=_HEADERS)
        return JSONResponse(snap, headers=_HEADERS)

    @router.post("/jam/{jam_id}/playback")
    def update_jam_playback(jam_id: str, payload: JamPlaybackInput, request: Request):
        deps.guard(request)
        try:
            snap = jam_registry.update_playback(
                jam_id=jam_id,
                device_id=payload.device_id,
                is_playing=payload.is_playing,
                position_sec=payload.position_sec,
                advance_next=payload.advance_next,
            )
        except PermissionError:
            raise HTTPException(403, "host_only_controls", headers=_HEADERS) from None
        if snap is None:
            raise HTTPException(404, "jam_not_found", headers=_HEADERS)
        return JSONResponse(snap, headers=_HEADERS)

    @router.post("/jam/{jam_id}/end")
    def end_jam(jam_id: str, payload: JamEndInput, request: Request):
        deps.guard(request)
        try:
            ended = jam_registry.end_jam(jam_id=jam_id, device_id=payload.device_id)
        except PermissionError:
            raise HTTPException(403, "host_required", headers=_HEADERS) from None
        if not ended:
            raise HTTPException(404, "jam_not_found", headers=_HEADERS)
        return JSONResponse({"ended": True}, headers=_HEADERS)

    @router.get("/jam/{jam_id}/events")
    async def jam_events(jam_id: str, request: Request):
        deps.guard(request)
        initial = jam_registry.get_jam(jam_id)
        if initial is None:
            raise HTTPException(404, "jam_not_found", headers=_HEADERS)

        sub_id, q = jam_registry.subscribe(jam_id)

        async def event_gen():
            idle_ticks = 0
            try:
                yield _format_sse("jam_state", initial)
                while True:
                    if deps.safe_mode_enabled():
                        jam_registry.purge_for_safe_mode()
                        yield _format_sse("jam_ended", {"jam_id": jam_id, "reason": "safe_mode"})
                        break
                    if await request.is_disconnected():
                        break
                    try:
                        msg = q.get_nowait()
                    except queue.Empty:
                        idle_ticks += 1
                        if max_sse_idle_ticks is not None and idle_ticks >= max_sse_idle_ticks:
                            break
                        if idle_ticks % 20 == 0:
                            yield ": keepalive\n\n"
                        await asyncio.sleep(min(1.0, max(0.05, sse_poll_interval_sec)))
                        continue

                    ev = str(msg.get("event") or "jam_state")
                    data = msg.get("data") if isinstance(msg.get("data"), dict) else {}
                    yield _format_sse(ev, data)
                    if ev == "jam_ended":
                        break
            finally:
                jam_registry.unsubscribe(jam_id, sub_id)

        return StreamingResponse(event_gen(), media_type="text/event-stream", headers=_SSE_HEADERS)

    return router
