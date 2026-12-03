"""HTTP sub-router for /api/music/imports/* (Phase 6 / F2 / I1).

Mounted inside create_music_router() so it inherits guard(request), LAN HTTPS pairing,
Origin checks on mutating routes, Safe Mode 403, and owner_scope isolation.
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool

from .music_catalog_router import MusicRouterDeps
from .music_import_service import ImportServiceError, MusicImportService

_HEADERS = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}


class ImportPreviewInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    url: str = Field(min_length=1, max_length=2048)


class StartImportInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    preview_id: str = Field(min_length=4, max_length=128)
    request_id: str = Field(min_length=4, max_length=128)


class PatchImportEntryInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    selected_ref: dict[str, Any] | None = None
    expected_revision: int = Field(ge=1)


def _raise_import_http(exc: ImportServiceError) -> None:
    if exc.extra:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"detail": exc.detail, **exc.extra},
            headers=_HEADERS,
        ) from None
    raise HTTPException(status_code=exc.status_code, detail=exc.detail, headers=_HEADERS) from None


def create_music_import_router(deps: MusicRouterDeps, service: MusicImportService) -> APIRouter:
    router = APIRouter(prefix="/imports", include_in_schema=False)

    @router.post("/preview")
    async def preview_import(payload: ImportPreviewInput, request: Request):
        deps.guard(request)
        scope = deps.owner_scope_for_request(request)
        try:
            res = await run_in_threadpool(service.detect_provider_and_preview, scope, payload.url)
        except ImportServiceError as exc:
            _raise_import_http(exc)
        deps.guard(request)
        return JSONResponse(res, headers=_HEADERS)

    @router.post("/sync")
    async def sync_import_source(payload: ImportPreviewInput, request: Request):
        deps.guard(request)
        scope = deps.owner_scope_for_request(request)
        try:
            res = await run_in_threadpool(service.sync_public_source, scope, payload.url)
        except ImportServiceError as exc:
            _raise_import_http(exc)
        deps.guard(request)
        return JSONResponse(res, headers=_HEADERS)

    @router.post("", status_code=202)
    async def start_import(payload: StartImportInput, request: Request):
        deps.guard(request)
        scope = deps.owner_scope_for_request(request)
        try:
            res = await run_in_threadpool(service.start_job, scope, payload.preview_id, payload.request_id)
        except ImportServiceError as exc:
            _raise_import_http(exc)
        deps.guard(request)
        return JSONResponse(res, status_code=202, headers=_HEADERS)

    @router.get("/{job_id}")
    async def get_import_job(
        job_id: str,
        request: Request,
        cursor: str | None = Query(default=None),
        limit: int = Query(default=50),
    ):
        deps.guard(request)
        scope = deps.owner_scope_for_request(request)
        try:
            res = await run_in_threadpool(service.get_job, scope, job_id, cursor=cursor, limit=limit)
        except ImportServiceError as exc:
            _raise_import_http(exc)
        deps.guard(request)
        return JSONResponse(res, headers=_HEADERS)

    @router.patch("/{job_id}/entries/{entry_id}")
    async def patch_import_entry(
        job_id: str,
        entry_id: str,
        payload: PatchImportEntryInput,
        request: Request,
    ):
        deps.guard(request)
        scope = deps.owner_scope_for_request(request)
        try:
            res = await run_in_threadpool(
                service.patch_entry,
                scope,
                job_id,
                entry_id,
                selected_ref=payload.selected_ref,
                expected_revision=payload.expected_revision,
            )
        except ImportServiceError as exc:
            _raise_import_http(exc)
        deps.guard(request)
        return JSONResponse(res, headers=_HEADERS)

    @router.post("/{job_id}/resume")
    async def resume_import_job(job_id: str, request: Request):
        deps.guard(request)
        scope = deps.owner_scope_for_request(request)
        try:
            res = await run_in_threadpool(service.resume_job, scope, job_id)
        except ImportServiceError as exc:
            _raise_import_http(exc)
        deps.guard(request)
        return JSONResponse(res, headers=_HEADERS)

    @router.post("/{job_id}/cancel")
    async def cancel_import_job(job_id: str, request: Request):
        deps.guard(request)
        scope = deps.owner_scope_for_request(request)
        try:
            res = await run_in_threadpool(service.cancel_job, scope, job_id)
        except ImportServiceError as exc:
            _raise_import_http(exc)
        deps.guard(request)
        return JSONResponse(res, headers=_HEADERS)

    return router


__all__ = ["create_music_import_router"]
