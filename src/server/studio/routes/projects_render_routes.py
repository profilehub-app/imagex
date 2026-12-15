"""FastAPI routes for IMAGEX Studio projects CRUD and FFmpeg render jobs.

Sub-router `projects_render_router` (mounted under `/api/studio` by `routes/__init__.py` in Phase B):
  - `GET    /projects`
  - `POST   /projects`
  - `GET    /projects/{project_id}`
  - `PUT    /projects/{project_id}`
  - `DELETE /projects/{project_id}`
  - `POST   /projects/{project_id}/render`
  - `GET    /render-jobs/{job_id}`
  - `POST   /render-jobs/{job_id}/cancel`
  - `GET    /render-jobs/{job_id}/download` (ActiveFileLeaseRegistry + HTTP Range 206)
"""
from __future__ import annotations

from collections.abc import Iterator
from datetime import datetime, timezone
import logging
from pathlib import Path
import re
import threading
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from src.server.studio.ffmpeg_compiler import FFmpegCompiler, FFmpegCompilerError
from src.server.studio.fs_utils import (
    DEFAULT_FILE_LEASES,
    ensure_studio_dirs,
    safe_resolve_under,
)
from src.server.studio.job_runner import StudioJobRunner, get_studio_job_runner
from src.server.studio.project_store import (
    ProjectStoreError,
    StudioProjectStore,
)
from src.server.studio.studio_db import open_studio_connection

logger = logging.getLogger(__name__)

projects_render_router = APIRouter(tags=["studio-projects-render"])

_RANGE_HEADER_RE = re.compile(r"^bytes=(\d*)-(\d*)$")
_SAFE_FILENAME_RE = re.compile(r"^[a-zA-Z0-9._-]{1,120}$")
_STREAM_CHUNK_BYTES = 256 * 1024


# ---------------------------------------------------------------------------
# Request Models
# ---------------------------------------------------------------------------


class CreateProjectRequest(BaseModel):
    id: str | None = None
    title: str = Field(..., min_length=1, max_length=200)
    width: int = 1080
    height: int = 1920
    fpsNum: int = 30
    fpsDen: int = 1
    aspectRatio: str = "9:16"
    durationUs: int = 0
    safeModeTag: str = "standard"
    thumbnailPath: str | None = None
    projectJson: dict[str, Any] | str | None = None


class UpdateProjectRequest(BaseModel):
    title: str | None = None
    width: int | None = None
    height: int | None = None
    fpsNum: int | None = None
    fpsDen: int | None = None
    aspectRatio: str | None = None
    durationUs: int | None = None
    safeModeTag: str | None = None
    thumbnailPath: str | None = None
    projectJson: dict[str, Any] | str | None = None
    baseRevision: int | None = None
    revision: int | None = None


class StartRenderRequest(BaseModel):
    preset: dict[str, Any] = Field(default_factory=dict)
    sync: bool = False
    idempotencyKey: str | None = None
    outputFilename: str | None = None


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _get_safe_mode_enabled() -> bool:
    try:
        from src.server.content_safety_service import get_content_safety_service

        return bool(get_content_safety_service().is_enabled())
    except Exception:
        return False


def _store_from_request(request: Request) -> StudioProjectStore:
    db_path = getattr(request.app.state, "studio_db_path", None)
    base_dir = getattr(request.app.state, "studio_base_dir", None)
    return StudioProjectStore(db_path=db_path, base_dir=base_dir)


def _runner_from_request(request: Request) -> StudioJobRunner:
    custom = getattr(request.app.state, "studio_job_runner", None)
    return custom if isinstance(custom, StudioJobRunner) else get_studio_job_runner()


def _enforce_project_safe_mode(project: dict[str, Any]) -> None:
    if project.get("safeModeTag") == "restricted" and _get_safe_mode_enabled():
        raise HTTPException(status_code=403, detail={"errorCode": "SAFE_MODE_BLOCKED"})


def _handle_store_error(exc: ProjectStoreError) -> HTTPException:
    return HTTPException(status_code=exc.status_code, detail=exc.to_detail())


def _parse_range_header(range_header: str | None, file_size: int) -> tuple[int, int, bool]:
    """Parse HTTP `Range: bytes=start-end`. Returns `(start, end_inclusive, is_partial)`."""
    if not range_header or file_size <= 0:
        return 0, max(0, file_size - 1), False
    match = _RANGE_HEADER_RE.match(range_header.strip())
    if not match:
        raise HTTPException(
            status_code=416,
            detail="Invalid Range header",
            headers={"Content-Range": f"bytes */{file_size}"},
        )
    start_s, end_s = match.groups()
    if not start_s and not end_s:
        raise HTTPException(
            status_code=416,
            detail="Empty Range header",
            headers={"Content-Range": f"bytes */{file_size}"},
        )
    if start_s and end_s:
        start, end = int(start_s), min(int(end_s), file_size - 1)
    elif start_s:
        start, end = int(start_s), file_size - 1
    else:
        suffix_len = int(end_s)
        if suffix_len <= 0:
            raise HTTPException(status_code=416, headers={"Content-Range": f"bytes */{file_size}"})
        start = max(0, file_size - suffix_len)
        end = file_size - 1

    if start < 0 or start >= file_size or end < start:
        raise HTTPException(
            status_code=416,
            detail="Requested Range Not Satisfiable",
            headers={"Content-Range": f"bytes */{file_size}"},
        )
    return start, end, True


def _stream_leased_file(
    file_path: Path,
    *,
    request: Request,
    media_type: str,
    download_filename: str,
    is_restricted: bool = False,
) -> StreamingResponse:
    """Stream rendered output with HTTP Range 206 support while holding an ActiveFileLeaseRegistry lease."""
    if not file_path.exists() or not file_path.is_file():
        raise HTTPException(
            status_code=404,
            detail={"errorCode": "OUTPUT_NOT_FOUND", "message": "Rendered file not found on disk"},
        )

    file_size = file_path.stat().st_size
    start, end, is_partial = _parse_range_header(request.headers.get("range"), file_size)
    content_length = (end - start + 1) if file_size > 0 else 0

    def _iterator() -> Iterator[bytes]:
        with DEFAULT_FILE_LEASES.acquire(file_path):
            with open(file_path, "rb") as fh:
                fh.seek(start)
                remaining = content_length
                while remaining > 0:
                    chunk = fh.read(min(_STREAM_CHUNK_BYTES, remaining))
                    if not chunk:
                        break
                    remaining -= len(chunk)
                    yield chunk

    headers: dict[str, str] = {
        "Accept-Ranges": "bytes",
        "Content-Length": str(content_length),
        "Content-Disposition": f'attachment; filename="{download_filename}"',
        "Cache-Control": "private, no-store" if is_restricted else "private, max-age=3600",
    }
    if is_partial:
        headers["Content-Range"] = f"bytes {start}-{end}/{file_size}"

    return StreamingResponse(
        _iterator(),
        status_code=206 if is_partial else 200,
        media_type=media_type,
        headers=headers,
    )


def _make_asset_resolver(db_path: Path, project_id: str) -> Any:
    def _resolve(asset_id: str) -> Path | None:
        conn = open_studio_connection(db_path)
        try:
            row = conn.execute(
                "SELECT original_path FROM studio_assets WHERE id = ? AND project_id = ?;",
                (asset_id, project_id),
            ).fetchone()
            if row is None or not row["original_path"]:
                return None
            return Path(str(row["original_path"]))
        finally:
            conn.close()

    return _resolve


def _execute_render_job(
    *,
    store: StudioProjectStore,
    runner: StudioJobRunner,
    base_dir: Path | None,
    project: dict[str, Any],
    job_id: str,
    preset: dict[str, Any],
    output_path: Path,
) -> dict[str, Any]:
    """Run FFmpegCompiler for `job_id`, updating SQLite and publishing SSE events."""
    started_at = _utc_now_iso()
    store.update_render_job(
        job_id,
        status="preparing",
        progress=0.02,
        current_stage="preparing",
        started_at=started_at,
    )
    runner.publish_event(
        job_id,
        "progress",
        {"jobId": job_id, "projectId": project["id"], "status": "preparing", "progress": 0.02},
    )

    def _on_progress(prog: float, stage: str, meta: dict[str, Any]) -> None:
        db_status = stage if stage in ("preparing", "rendering", "finalizing") else "rendering"
        try:
            current = store.get_render_job(job_id)
            if current["status"] == "cancelled":
                return
            if stage != "completed":
                store.update_render_job(
                    job_id,
                    status=db_status,
                    progress=prog,
                    current_stage=stage,
                )
        except Exception:
            pass
        if stage != "completed":
            runner.publish_event(
                job_id,
                "progress",
                {
                    "jobId": job_id,
                    "projectId": project["id"],
                    "status": db_status,
                    "stage": stage,
                    "progress": round(float(prog), 4),
                    **meta,
                },
            )

    compiler = FFmpegCompiler(base_dir=base_dir)
    resolver = _make_asset_resolver(store.db_path, project["id"])

    try:
        result = compiler.render_project(
            project["projectJson"],
            output_path,
            preset=preset,
            asset_resolver=resolver,
            job_runner=runner,
            job_id=job_id,
            on_progress=_on_progress,
        )
        # Check if cancelled mid-flight
        latest = store.get_render_job(job_id)
        if latest["status"] == "cancelled":
            return latest

        completed_job = store.update_render_job(
            job_id,
            status="completed",
            progress=1.0,
            current_stage="completed",
            output_path=str(result.output_path),
            output_size_bytes=result.output_size_bytes,
            finished_at=_utc_now_iso(),
            diagnostic_json=result.diagnostic,
        )
        runner.publish_event(
            job_id,
            "completed",
            {
                "jobId": job_id,
                "projectId": project["id"],
                "status": "completed",
                "progress": 1.0,
                "outputPath": str(result.output_path),
                "outputSizeBytes": result.output_size_bytes,
                "downloadUrl": f"/api/studio/render-jobs/{job_id}/download",
            },
        )
        return completed_job
    except FFmpegCompilerError as exc:
        latest = store.get_render_job(job_id)
        if latest["status"] == "cancelled":
            return latest
        failed_job = store.update_render_job(
            job_id,
            status="failed",
            current_stage="failed",
            error_code=exc.error_code,
            error_message=str(exc),
            finished_at=_utc_now_iso(),
            diagnostic_json={"stderr": exc.stderr[:2000]} if exc.stderr else None,
        )
        runner.publish_event(
            job_id,
            "failed",
            {
                "jobId": job_id,
                "projectId": project["id"],
                "status": "failed",
                "errorCode": exc.error_code,
                "errorMessage": str(exc),
            },
        )
        return failed_job
    except Exception as exc:
        logger.exception("Unexpected error during render job %s", job_id)
        latest = store.get_render_job(job_id)
        if latest["status"] == "cancelled":
            return latest
        failed_job = store.update_render_job(
            job_id,
            status="failed",
            current_stage="failed",
            error_code="UNEXPECTED_RENDER_ERROR",
            error_message=str(exc),
            finished_at=_utc_now_iso(),
        )
        runner.publish_event(
            job_id,
            "failed",
            {
                "jobId": job_id,
                "projectId": project["id"],
                "status": "failed",
                "errorCode": "UNEXPECTED_RENDER_ERROR",
                "errorMessage": str(exc),
            },
        )
        return failed_job


# ---------------------------------------------------------------------------
# Project CRUD Endpoints
# ---------------------------------------------------------------------------


@projects_render_router.get("/projects")
async def list_projects(
    request: Request,
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
) -> dict[str, Any]:
    store = _store_from_request(request)
    items = store.list_projects(
        safe_mode_only=_get_safe_mode_enabled(),
        limit=limit,
        offset=offset,
    )
    return {"projects": items, "total": len(items), "limit": limit, "offset": offset}


@projects_render_router.post("/projects", status_code=201)
async def create_project(payload: CreateProjectRequest, request: Request) -> dict[str, Any]:
    store = _store_from_request(request)
    try:
        project = store.create_project(
            project_id=payload.id,
            title=payload.title,
            width=payload.width,
            height=payload.height,
            fps_num=payload.fpsNum,
            fps_den=payload.fpsDen,
            aspect_ratio=payload.aspectRatio,
            duration_us=payload.durationUs,
            safe_mode_tag=payload.safeModeTag,
            thumbnail_path=payload.thumbnailPath,
            project_json=payload.projectJson,
        )
        return {"project": project}
    except ProjectStoreError as exc:
        raise _handle_store_error(exc) from exc


@projects_render_router.get("/projects/{project_id}")
async def get_project(project_id: str, request: Request) -> dict[str, Any]:
    store = _store_from_request(request)
    try:
        project = store.get_project(project_id)
    except ProjectStoreError as exc:
        raise _handle_store_error(exc) from exc
    _enforce_project_safe_mode(project)
    return {"project": project}


@projects_render_router.put("/projects/{project_id}")
async def update_project(
    project_id: str,
    payload: UpdateProjectRequest,
    request: Request,
) -> dict[str, Any]:
    store = _store_from_request(request)
    try:
        current = store.get_project(project_id)
        _enforce_project_safe_mode(current)
        expected_rev = payload.baseRevision if payload.baseRevision is not None else payload.revision
        updated = store.update_project(
            project_id,
            title=payload.title,
            width=payload.width,
            height=payload.height,
            fps_num=payload.fpsNum,
            fps_den=payload.fpsDen,
            aspect_ratio=payload.aspectRatio,
            duration_us=payload.durationUs,
            safe_mode_tag=payload.safeModeTag,
            thumbnail_path=payload.thumbnailPath,
            project_json=payload.projectJson,
            base_revision=expected_rev,
        )
        return {"project": updated}
    except ProjectStoreError as exc:
        raise _handle_store_error(exc) from exc


@projects_render_router.delete("/projects/{project_id}")
async def delete_project(
    project_id: str,
    request: Request,
    hard: bool = Query(default=False),
) -> dict[str, Any]:
    store = _store_from_request(request)
    try:
        current = store.get_project(project_id)
        _enforce_project_safe_mode(current)
        return store.delete_project(project_id, hard_delete=hard)
    except ProjectStoreError as exc:
        raise _handle_store_error(exc) from exc


# ---------------------------------------------------------------------------
# Render Job Endpoints
# ---------------------------------------------------------------------------


@projects_render_router.post("/projects/{project_id}/render")
async def start_project_render(
    project_id: str,
    payload: StartRenderRequest,
    request: Request,
    response: Response,
) -> dict[str, Any]:
    store = _store_from_request(request)
    runner = _runner_from_request(request)
    base_dir_raw = getattr(request.app.state, "studio_base_dir", None)
    base_dir = Path(base_dir_raw).resolve() if base_dir_raw is not None else None

    try:
        project = store.get_project(project_id)
        _enforce_project_safe_mode(project)
        job = store.create_render_job(
            project_id=project_id,
            preset_json=payload.preset,
            project_revision=project["revision"],
            idempotency_key=payload.idempotencyKey,
        )
    except ProjectStoreError as exc:
        raise _handle_store_error(exc) from exc

    # If idempotency key matched an already completed/running job, return it directly
    if payload.idempotencyKey and job["status"] != "queued":
        response.status_code = 200
        return {
            "job": job,
            "eventsUrl": f"/api/studio/jobs/{job['id']}/events",
            "downloadUrl": f"/api/studio/render-jobs/{job['id']}/download",
        }

    dirs = ensure_studio_dirs(base_dir)
    exports_dir = dirs["exports"]

    if payload.outputFilename:
        clean_name = payload.outputFilename.strip()
        if not _SAFE_FILENAME_RE.fullmatch(clean_name):
            raise HTTPException(
                status_code=400,
                detail={"errorCode": "INVALID_OUTPUT_FILENAME", "message": "Invalid outputFilename"},
            )
        if not clean_name.lower().endswith(".mp4"):
            clean_name = f"{clean_name}.mp4"
        output_path = safe_resolve_under(exports_dir, clean_name)
    else:
        output_path = safe_resolve_under(exports_dir, f"{project_id}_{job['id']}.mp4")

    if payload.sync:
        final_job = _execute_render_job(
            store=store,
            runner=runner,
            base_dir=base_dir,
            project=project,
            job_id=job["id"],
            preset=payload.preset,
            output_path=output_path,
        )
        response.status_code = 200
        return {
            "job": final_job,
            "eventsUrl": f"/api/studio/jobs/{job['id']}/events",
            "downloadUrl": f"/api/studio/render-jobs/{job['id']}/download",
        }

    worker = threading.Thread(
        target=_execute_render_job,
        kwargs={
            "store": store,
            "runner": runner,
            "base_dir": base_dir,
            "project": project,
            "job_id": job["id"],
            "preset": payload.preset,
            "output_path": output_path,
        },
        name=f"studio-render-{job['id']}",
        daemon=True,
    )
    worker.start()

    response.status_code = 202
    return {
        "job": job,
        "eventsUrl": f"/api/studio/jobs/{job['id']}/events",
        "downloadUrl": f"/api/studio/render-jobs/{job['id']}/download",
    }


@projects_render_router.get("/render-jobs/{job_id}")
async def get_render_job(job_id: str, request: Request) -> dict[str, Any]:
    store = _store_from_request(request)
    try:
        job = store.get_render_job(job_id)
    except ProjectStoreError as exc:
        raise _handle_store_error(exc) from exc
    return {
        "job": job,
        "eventsUrl": f"/api/studio/jobs/{job['id']}/events",
        "downloadUrl": f"/api/studio/render-jobs/{job['id']}/download",
    }


@projects_render_router.post("/render-jobs/{job_id}/cancel")
async def cancel_render_job(job_id: str, request: Request) -> dict[str, Any]:
    store = _store_from_request(request)
    runner = _runner_from_request(request)
    try:
        cancelled_job = store.cancel_render_job(job_id)
    except ProjectStoreError as exc:
        raise _handle_store_error(exc) from exc

    runner.cancel_job(job_id)
    return {"job": cancelled_job, "cancelled": True}


@projects_render_router.get("/render-jobs/{job_id}/download")
async def download_render_job(job_id: str, request: Request) -> StreamingResponse:
    store = _store_from_request(request)
    try:
        job = store.get_render_job(job_id)
    except ProjectStoreError as exc:
        raise _handle_store_error(exc) from exc

    is_restricted = False
    try:
        project = store.get_project(job["projectId"], include_deleted=True)
        _enforce_project_safe_mode(project)
        is_restricted = project.get("safeModeTag") == "restricted"
    except ProjectStoreError:
        pass

    if job["status"] != "completed" or not job.get("outputPath"):
        raise HTTPException(
            status_code=409,
            detail={
                "errorCode": "RENDER_NOT_COMPLETED",
                "status": job["status"],
                "message": "Render job has not completed yet",
            },
        )

    base_dir_raw = getattr(request.app.state, "studio_base_dir", None)
    base_dir = Path(base_dir_raw).resolve() if base_dir_raw is not None else None
    dirs = ensure_studio_dirs(base_dir)
    try:
        candidate_path = Path(str(job["outputPath"])).resolve()
        rel_export = candidate_path.relative_to(dirs["exports"].resolve())
        out_path = safe_resolve_under(dirs["exports"], rel_export)
    except ValueError as exc:
        raise HTTPException(
            status_code=403,
            detail={"errorCode": "INVALID_OUTPUT_PATH", "message": "Output path outside exports directory"},
        ) from exc
    safe_dl_name = f"{job['projectId']}_{job['id']}.mp4"
    return _stream_leased_file(
        out_path,
        request=request,
        media_type="video/mp4",
        download_filename=safe_dl_name,
        is_restricted=is_restricted,
    )
