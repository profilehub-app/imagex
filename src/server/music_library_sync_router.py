"""FastAPI sub-router for IMAGEX Music Shared LAN Library Sync (Frente B).

                "completion_rebase": result.get("completion_rebase") or {},
Mounted inside `create_music_router()` under `/api/music/library/*`.
- Uses instance-scoped SQLite storage (`library_sync_entities` + `library_sync_conflicts`
  + server-monotonic `revision`) protected by `sync_guard(request)` so loopback PC and
  LAN iPhone share the same synced library while **blocking unauthenticated public tunnels**.
- Merges concurrent playlist additions preserving tracks from both devices; stores
  non-mergeable conflicts in `library_sync_conflicts` without discarding either side.
- Strictly strips device-local offline fields (`cover_blob_key`, `offline_blob_key`,
  `blob_key`, `offline_byte_size`, `offline_saved_at`) and non-shareable URLs so offline
  downloads remain 100% local to the device that downloaded them.
- Broadcasts `library_changed` over the existing Connect SSE channel (`MusicDeviceRegistry`).
"""
from __future__ import annotations

import json
from typing import Any, Callable, Literal

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from .music_catalog_router import MusicRouterDeps
from .music_devices_service import MusicDeviceRegistry

_HEADERS = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}
MAX_SYNC_MUTATIONS_PER_BATCH = 500
MAX_ENTITY_PAYLOAD_BYTES = 131_072  # 128 KiB per entity (supports large playlists)

SyncEntityType = Literal[
    "recording",
    "playlist",
    "liked_track",
    "saved_album",
    "saved_artist",
    "playlist_folder",
    "pinned_item",
]

_FORBIDDEN_LOCAL_KEYS = frozenset(
    {
        "cover_blob_key",
        "offline_blob_key",
        "offline_byte_size",
        "offline_saved_at",
        "blob_key",
        "integrity_sha256",
        "completionPending",
        "binding_id",
    }
)


def sanitize_sync_payload(value: Any) -> Any:
    """Recursively strip device-local offline keys and non-shareable URLs."""
    if isinstance(value, dict):
        cleaned: dict[str, Any] = {}
        for k, v in value.items():
            if not isinstance(k, str):
                continue
            if k in _FORBIDDEN_LOCAL_KEYS:
                continue
            if k == "cover_url" or k == "path":
                if isinstance(v, str):
                    trimmed = v.strip()
                    lower = trimmed.lower()
                    if lower.startswith(("blob:", "data:", "javascript:", "idb-cover:")):
                        cleaned[k] = None
                        continue
            cleaned[k] = sanitize_sync_payload(v)
        return cleaned
    if isinstance(value, list):
        return [sanitize_sync_payload(item) for item in value]
    return value


class LibrarySyncMutationInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    completion_id: str | None = Field(default=None, pattern=r"^[a-zA-Z0-9_-]{8,100}$")
    entity_type: SyncEntityType
    entity_id: str = Field(min_length=1, max_length=240)
    payload: dict[str, Any] | None = None
    deleted: bool = False
    base_revision: int | None = Field(default=None, ge=0)


class LibrarySyncPushInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    device_id: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_-]{8,64}$")
    base_revision: int = Field(default=0, ge=0)
    mutations: list[LibrarySyncMutationInput] = Field(
        default_factory=list,
        max_length=MAX_SYNC_MUTATIONS_PER_BATCH,
    )


class ConflictResolveInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    resolution: Literal["keep_server", "keep_client"]
    device_id: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_-]{8,64}$")


def create_music_library_sync_router(
    deps: MusicRouterDeps,
    devices_registry: MusicDeviceRegistry | None = None,
    *,
    sync_guard: Callable[[Request], None] | None = None,
) -> APIRouter:
    router = APIRouter(include_in_schema=False)
    active_guard = sync_guard or deps.guard

    @router.get("/library/sync")
    def get_library_sync(
        request: Request,
        since: int = Query(default=0, ge=0),
    ):
        active_guard(request)
        result = deps.library().get_library_sync_delta(since)
        active_guard(request)
        return JSONResponse(result, headers=_HEADERS)

    @router.post("/library/sync")
    def push_library_sync(payload: LibrarySyncPushInput, request: Request):
        active_guard(request)
        sanitized_mutations: list[dict[str, Any]] = []
        for mut in payload.mutations:
            if mut.completion_id and (mut.entity_type != "playlist" or mut.deleted or not payload.device_id or
                    not mut.entity_id.startswith("catalog-playlist:") or not mut.payload or
                    mut.payload.get("playlist_id") != mut.entity_id or not isinstance(mut.payload.get("entries"), list)):
                raise HTTPException(422, "invalid_catalog_completion", headers=_HEADERS)
            cleaned_payload = None
            if not mut.deleted:
                if mut.payload is None:
                    raise HTTPException(
                        422,
                        "sync_payload_required_for_upsert",
                        headers=_HEADERS,
                    )
                cleaned_payload = sanitize_sync_payload(mut.payload)
                encoded = json.dumps(cleaned_payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
                if len(encoded) > MAX_ENTITY_PAYLOAD_BYTES:
                    raise HTTPException(
                        413,
                        "sync_entity_payload_too_large",
                        headers=_HEADERS,
                    )
            sanitized_mutations.append(
                {
                    "entity_type": mut.entity_type,
                    "entity_id": mut.entity_id,
                    "payload": cleaned_payload,
                    "deleted": mut.deleted,
                    "base_revision": mut.base_revision,
                    "completion_id": mut.completion_id,
                }
            )

        result = deps.library().apply_library_sync_mutations(
            sanitized_mutations,
            device_id=payload.device_id,
            base_revision=payload.base_revision,
        )
        active_guard(request)

        if result["applied"] > 0 and devices_registry is not None:
            devices_registry.notify_library_changed(
                result["revision"],
                source_device_id=payload.device_id,
                entity_types=result.get("entity_types") or [],
            )

        return JSONResponse(
            {
                "revision": result["revision"],
                "applied": result["applied"],
                "completion_acks": result.get("completion_acks") or [],
                "merged_keys": result.get("merged_keys") or [],
                "conflict_keys": result.get("conflict_keys") or [],
                "conflicts": result.get("conflicts") or [],
                "entities": result["entities"],
            },
            headers=_HEADERS,
        )

    @router.get("/library/sync/conflicts")
    def list_library_sync_conflicts(
        request: Request,
        include_resolved: bool = Query(default=False),
    ):
        active_guard(request)
        items = deps.library().list_library_sync_conflicts(include_resolved=include_resolved)
        active_guard(request)
        return JSONResponse({"conflicts": items}, headers=_HEADERS)

    @router.post("/library/sync/conflicts/{conflict_id}/resolve")
    def resolve_library_sync_conflict(
        conflict_id: str,
        payload: ConflictResolveInput,
        request: Request,
    ):
        active_guard(request)
        resolved = deps.library().resolve_library_sync_conflict(
            conflict_id,
            payload.resolution,
            device_id=payload.device_id,
        )
        if resolved is None:
            raise HTTPException(404, "conflict_not_found", headers=_HEADERS)
        active_guard(request)

        if payload.resolution == "keep_client" and devices_registry is not None:
            devices_registry.notify_library_changed(
                resolved["revision"],
                source_device_id=payload.device_id,
                entity_types=[resolved["entity_type"]],
            )

        return JSONResponse(resolved, headers=_HEADERS)

    return router
