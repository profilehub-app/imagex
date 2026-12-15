"""Isolated FastAPI sub-router for Sprint 3 Tracking, Scene Split & Vidstab Stabilization.

Mounted under `/api/studio` by `routes/__init__.py` in Phase B:
- `POST /ai/scene-detect`
- `POST /ai/track-motion`
- `POST /ai/stabilize`
- `GET  /ai/stabilize/{stab_id}/preview` (matches `auth_allowlist.py` #04, `safe_resolve_under`,
  `DEFAULT_FILE_LEASES`, HTTP Range 206, `video/mp4`)
"""
from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path
import re
from typing import Any, Literal

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, Field

from src.server.studio.fs_utils import (
    DEFAULT_FILE_LEASES,
    safe_resolve_under,
)
from src.server.studio.media_ingest import MediaBinRepository
from src.server.studio.scene_tracker import (
    STAB_ID_RE,
    SceneTrackerError,
    StabilizeOptions,
    detect_scenes,
    get_stabilize_cache_dir,
    stabilize_video_two_pass,
    track_motion,
)

tracking_stabilize_router = APIRouter(prefix="", tags=["studio-tracking-stabilize"])

_RANGE_HEADER_RE = re.compile(r"^bytes=(\d*)-(\d*)$")
_STREAM_CHUNK_BYTES = 256 * 1024


# ---------------------------------------------------------------------------
# Request Schemas
# ---------------------------------------------------------------------------


class _StudioBaseModel(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="ignore")


class SceneDetectRequest(_StudioBaseModel):
    asset_id: str | None = Field(default=None, alias="assetId")
    media_path: str | None = Field(default=None, alias="mediaPath")
    threshold: float = Field(default=10.0, ge=0.0, le=100.0)
    min_scene_duration_us: int = Field(default=250_000, alias="minSceneDurationUs", ge=0)
    max_duration_s: float | None = Field(default=None, alias="maxDurationS", gt=0.0)


class MotionTrackRequest(_StudioBaseModel):
    asset_id: str | None = Field(default=None, alias="assetId")
    media_path: str | None = Field(default=None, alias="mediaPath")
    mode: Literal["point", "region", "planar"] = Field(default="point")
    init_box: tuple[float, float, float, float] = Field(
        default=(0.4, 0.4, 0.2, 0.2),
        alias="initBox",
    )
    start_us: int = Field(default=0, alias="startUs", ge=0)
    end_us: int | None = Field(default=None, alias="endUs", ge=0)
    sample_fps: float = Field(default=15.0, alias="sampleFps", gt=0.0, le=60.0)
    max_frames: int = Field(default=300, alias="maxFrames", ge=2, le=1800)
    min_cutoff: float = Field(default=1.0, alias="minCutoff", gt=0.0)
    beta: float = Field(default=0.007, ge=0.0)
    d_cutoff: float = Field(default=1.0, alias="dCutoff", gt=0.0)


class StabilizeRequest(_StudioBaseModel):
    asset_id: str | None = Field(default=None, alias="assetId")
    media_path: str | None = Field(default=None, alias="mediaPath")
    shakiness: int = Field(default=5, ge=1, le=10)
    accuracy: int = Field(default=15, ge=1, le=15)
    stepsize: int = Field(default=6, ge=1, le=32)
    smoothing: int = Field(default=10, ge=0, le=60)
    zoom: float = Field(default=0.0, ge=-50.0, le=50.0)
    optzoom: int = Field(default=1, ge=0, le=2)
    crop: Literal["keep", "black"] = Field(default="keep")
    tripod: bool = Field(default=False)
    unsharp: bool = Field(default=True)
    preview_max_height: int = Field(default=720, alias="previewMaxHeight", ge=180, le=2160)
    generate_preview: bool = Field(default=True, alias="generatePreview")


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _get_safe_mode_enabled() -> bool:
    try:
        from src.server.content_safety_service import get_content_safety_service

        return bool(get_content_safety_service().is_enabled())
    except Exception:
        return False


def _base_dir_from_request(request: Request) -> Path | None:
    raw = getattr(request.app.state, "studio_base_dir", None)
    return Path(raw) if raw is not None else None


def _resolve_media_path(
    request: Request,
    *,
    asset_id: str | None,
    media_path: str | None,
) -> Path:
    if asset_id:
        db_path = getattr(request.app.state, "studio_db_path", None)
        base_dir = getattr(request.app.state, "studio_base_dir", None)
        repo = MediaBinRepository(db_path=db_path, base_dir=base_dir)
        asset = repo.get_asset(asset_id)
        if not asset:
            raise HTTPException(status_code=404, detail=f"Asset not found: {asset_id}")
        if asset.get("is_restricted") and _get_safe_mode_enabled():
            raise HTTPException(status_code=403, detail={"errorCode": "SAFE_MODE_BLOCKED"})
        candidate = asset.get("original_path") or asset.get("proxy_path")
        if not candidate:
            raise HTTPException(status_code=404, detail="Asset has no resolvable media file path")
        resolved = Path(str(candidate))
        if not resolved.exists() or not resolved.is_file():
            raise HTTPException(status_code=404, detail="Asset media file not found on disk")
        return resolved

    if media_path:
        resolved = Path(media_path)
        if not resolved.exists() or not resolved.is_file():
            raise HTTPException(status_code=404, detail="Media file not found on disk")
        return resolved

    raise HTTPException(status_code=422, detail="Either 'assetId' or 'mediaPath' must be provided.")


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
            raise HTTPException(
                status_code=416,
                detail="Invalid suffix Range header",
                headers={"Content-Range": f"bytes */{file_size}"},
            )
        start = max(0, file_size - suffix_len)
        end = file_size - 1

    if start < 0 or start >= file_size or end < start:
        raise HTTPException(
            status_code=416,
            detail="Requested Range Not Satisfiable",
            headers={"Content-Range": f"bytes */{file_size}"},
        )
    return start, end, True


def _stream_leased_mp4(file_path: Path, request: Request) -> StreamingResponse:
    """Serve an MP4 preview with real HTTP Range 206 support under `DEFAULT_FILE_LEASES`."""
    if not file_path.exists() or not file_path.is_file():
        raise HTTPException(status_code=404, detail="Stabilization preview not found")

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
        "Cache-Control": "private, max-age=3600",
    }
    if is_partial:
        headers["Content-Range"] = f"bytes {start}-{end}/{file_size}"

    return StreamingResponse(
        _iterator(),
        status_code=206 if is_partial else 200,
        media_type="video/mp4",
        headers=headers,
    )


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------


@tracking_stabilize_router.post("/ai/scene-detect")
async def post_scene_detect(payload: SceneDetectRequest, request: Request) -> dict[str, Any]:
    """Detect scene cuts via FFmpeg `scdet` and return `cutsUs` + `scenes`."""
    media_path = _resolve_media_path(
        request,
        asset_id=payload.asset_id,
        media_path=payload.media_path,
    )
    base_dir = _base_dir_from_request(request)
    try:
        result = detect_scenes(
            media_path,
            threshold=payload.threshold,
            min_scene_duration_us=payload.min_scene_duration_us,
            max_duration_s=payload.max_duration_s,
            base_dir=base_dir,
        )
    except (ValueError, FileNotFoundError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except SceneTrackerError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    return result.to_dict()


@tracking_stabilize_router.post("/ai/track-motion")
async def post_track_motion(payload: MotionTrackRequest, request: Request) -> dict[str, Any]:
    """Track point, region, or 4-point planar motion and return 1-Euro smoothed keyframes."""
    media_path = _resolve_media_path(
        request,
        asset_id=payload.asset_id,
        media_path=payload.media_path,
    )
    base_dir = _base_dir_from_request(request)
    try:
        result = track_motion(
            media_path,
            start_us=payload.start_us,
            end_us=payload.end_us,
            sample_fps=payload.sample_fps,
            max_frames=payload.max_frames,
            mode=payload.mode,
            init_box=payload.init_box,
            min_cutoff=payload.min_cutoff,
            beta=payload.beta,
            d_cutoff=payload.d_cutoff,
            base_dir=base_dir,
        )
    except (ValueError, FileNotFoundError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except SceneTrackerError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    return result.to_dict()


@tracking_stabilize_router.post("/ai/stabilize")
async def post_stabilize(payload: StabilizeRequest, request: Request) -> dict[str, Any]:
    """Run 2-pass `vidstabdetect` + `vidstabtransform` and return `stab_<hex16>` + preview URL."""
    media_path = _resolve_media_path(
        request,
        asset_id=payload.asset_id,
        media_path=payload.media_path,
    )
    base_dir = _base_dir_from_request(request)
    try:
        options = StabilizeOptions(
            shakiness=payload.shakiness,
            accuracy=payload.accuracy,
            stepsize=payload.stepsize,
            smoothing=payload.smoothing,
            zoom=payload.zoom,
            optzoom=payload.optzoom,
            crop=payload.crop,
            tripod=payload.tripod,
            unsharp=payload.unsharp,
            preview_max_height=payload.preview_max_height,
        )
        result = stabilize_video_two_pass(
            media_path,
            options=options,
            base_dir=base_dir,
            generate_preview=payload.generate_preview,
        )
    except (ValueError, FileNotFoundError) as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except SceneTrackerError as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    return result.to_dict()


@tracking_stabilize_router.get("/ai/stabilize/{stab_id}/preview")
async def get_stabilize_preview(stab_id: str, request: Request) -> StreamingResponse:
    """Serve stabilized MP4 preview with strict `stab_id` validation, lease guard, and Range 206."""
    if not STAB_ID_RE.fullmatch(stab_id):
        raise HTTPException(status_code=400, detail="Invalid stab_id format")

    base_dir = _base_dir_from_request(request)
    cache_dir = get_stabilize_cache_dir(base_dir=base_dir)
    try:
        preview_path = safe_resolve_under(cache_dir, f"{stab_id}_preview.mp4")
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    return _stream_leased_mp4(preview_path, request)


__all__ = [
    "MotionTrackRequest",
    "SceneDetectRequest",
    "StabilizeRequest",
    "tracking_stabilize_router",
]
