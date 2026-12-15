"""Isolated FastAPI sub-router for Sprint 3 WS3 (Optical Flow, Speed Ramp & Restoration).

Mounted under ``/api/studio`` by Phase B integration:
- ``POST /restoration/preview-sample``
- ``GET  /restoration/preview-sample/{sample_hash}`` (matches ``auth_allowlist.py`` #05:
  ``^/api/studio/restoration/preview-sample/[a-f0-9]{16,64}$``, Range 206 + ActiveFileLeaseRegistry)
- ``POST /restoration/enhance``
- ``POST /speed/ramp/analyze``
"""
from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path
import re
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from src.server.studio.filters.restoration_speed_filter import (
    EnhancerSpec,
    MotionBlurSpec,
    OpticalFlowSpec,
    SpeedRampPoint,
    SpeedRampSpec,
    analyze_speed_ramp,
    build_motion_blur_filter,
    list_speed_ramp_presets,
)
from src.server.studio.fs_utils import DEFAULT_FILE_LEASES
from src.server.studio.restoration_service import (
    DEFAULT_AI_UPSCALE_MODEL_ID,
    DEFAULT_TILE_OVERLAP,
    DEFAULT_TILE_SIZE,
    MAX_PREVIEW_DURATION_SEC,
    SAMPLE_HASH_RE,
    RestorationServiceError,
    enhance_media,
    generate_preview_sample,
    resolve_optical_flow_backend,
    resolve_preview_sample_path,
)

restoration_speed_router = APIRouter(prefix="", tags=["studio-restoration-speed"])

_RANGE_HEADER_RE = re.compile(r"^bytes=(\d*)-(\d*)$")
_STREAM_CHUNK_BYTES = 256 * 1024


# ---------------------------------------------------------------------------
# Request Schemas
# ---------------------------------------------------------------------------


class SpeedRampPointPayload(BaseModel):
    timeUs: int = Field(..., ge=0)
    speed: float = Field(..., ge=0.1, le=16.0)


class PreviewSampleRequest(BaseModel):
    sourcePath: str = Field(..., min_length=1)
    startSec: float = Field(default=0.0, ge=0.0)
    durationSec: float = Field(default=MAX_PREVIEW_DURATION_SEC, gt=0.0, le=MAX_PREVIEW_DURATION_SEC)
    speedRamp: dict[str, Any] = Field(default_factory=dict)
    opticalFlow: dict[str, Any] = Field(default_factory=dict)
    motionBlur: dict[str, Any] = Field(default_factory=dict)
    deflicker: dict[str, Any] = Field(default_factory=dict)
    denoise: dict[str, Any] = Field(default_factory=dict)
    enhancer: dict[str, Any] = Field(default_factory=dict)


class EnhanceRequest(BaseModel):
    sourcePath: str = Field(..., min_length=1)
    mode: str = Field(default="fast")
    modelId: str = Field(default=DEFAULT_AI_UPSCALE_MODEL_ID)
    scaleFactor: int = Field(default=2, ge=1, le=4)
    tileSize: int = Field(default=DEFAULT_TILE_SIZE, ge=64, le=1024)
    tileOverlap: int = Field(default=DEFAULT_TILE_OVERLAP, ge=0, le=128)
    lumaAmount: float = Field(default=0.85, ge=0.0, le=3.0)
    lumaRadius: int = Field(default=5, ge=3, le=13)
    denoiseStrength: float = Field(default=1.5, ge=0.0, le=8.0)
    microContrast: float = Field(default=1.04, ge=0.85, le=1.25)


class SpeedRampAnalyzeRequest(BaseModel):
    sourceDurationUs: int = Field(..., gt=0)
    preset: str = Field(default="custom")
    points: list[SpeedRampPointPayload] = Field(default_factory=list)
    preservePitch: bool = Field(default=True)
    sampleRate: int = Field(default=48_000, ge=8_000, le=192_000)
    opticalFlowMode: str = Field(default="none")
    targetFps: float = Field(default=60.0, ge=12.0, le=240.0)
    rifeModelId: str = Field(default="rife-v4.15-lite-onnx")
    motionBlurEnabled: bool = Field(default=False)
    shutterAngle: float = Field(default=180.0, ge=0.0, le=360.0)
    motionBlurSamples: int = Field(default=4, ge=2, le=16)


# ---------------------------------------------------------------------------
# Helpers (Base Dir & HTTP Range 206 with ActiveFileLeaseRegistry)
# ---------------------------------------------------------------------------


def _base_dir_from_request(request: Request) -> Path | None:
    raw = getattr(request.app.state, "studio_base_dir", None)
    return Path(raw) if raw is not None else None


def _parse_range_header(range_header: str | None, file_size: int) -> tuple[int, int, bool]:
    """Parse HTTP ``Range: bytes=start-end`` returning ``(start, end_inclusive, is_partial)``."""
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
                detail="Invalid suffix range",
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
    """Stream an MP4 file with HTTP Range 206 support while holding ``DEFAULT_FILE_LEASES``."""
    if not file_path.exists() or not file_path.is_file():
        raise HTTPException(status_code=404, detail="Preview sample not found")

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


@restoration_speed_router.post("/restoration/preview-sample")
def create_restoration_preview_sample(
    payload: PreviewSampleRequest,
    request: Request,
) -> dict[str, Any]:
    """Generate or reuse a 3-second cached restoration/speed MP4 preview sample."""
    base_dir = _base_dir_from_request(request)
    config_payload = {
        "speedRamp": payload.speedRamp,
        "opticalFlow": payload.opticalFlow,
        "motionBlur": payload.motionBlur,
        "deflicker": payload.deflicker,
        "denoise": payload.denoise,
        "enhancer": payload.enhancer,
    }
    try:
        result = generate_preview_sample(
            payload.sourcePath,
            config_payload,
            start_sec=payload.startSec,
            duration_sec=payload.durationSec,
            base_dir=base_dir,
        )
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except RestorationServiceError as exc:
        raise HTTPException(
            status_code=500,
            detail={"errorCode": exc.code, "message": str(exc)},
        ) from exc

    return result.to_dict()


@restoration_speed_router.get("/restoration/preview-sample/{sample_hash}")
def get_restoration_preview_sample(
    sample_hash: str,
    request: Request,
) -> StreamingResponse:
    """Serve a cached restoration preview sample as ``video/mp4`` with HTTP Range 206 support.

    Strictly validates ``sample_hash`` against ``^[a-f0-9]{16,64}$`` (matching
    ``auth_allowlist.py`` #05), resolves under ``data/studio/cache/restoration`` via
    ``safe_resolve_under``, and acquires ``DEFAULT_FILE_LEASES`` during streaming.
    """
    if not SAMPLE_HASH_RE.fullmatch(sample_hash):
        raise HTTPException(
            status_code=400,
            detail={
                "errorCode": "INVALID_SAMPLE_HASH",
                "message": "sample_hash must be 16 to 64 lowercase hexadecimal characters.",
            },
        )

    base_dir = _base_dir_from_request(request)
    try:
        file_path = resolve_preview_sample_path(sample_hash, base_dir=base_dir)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    return _stream_leased_mp4(file_path, request)


@restoration_speed_router.post("/restoration/enhance")
def run_restoration_enhance(
    payload: EnhanceRequest,
    request: Request,
) -> dict[str, Any]:
    """Run Fast Mode or HD AI ONNX upscale with explicit fallback metadata."""
    base_dir = _base_dir_from_request(request)
    spec = EnhancerSpec(
        mode=payload.mode,
        luma_amount=payload.lumaAmount,
        luma_radius=payload.lumaRadius,
        denoise_strength=payload.denoiseStrength,
        micro_contrast=payload.microContrast,
        scale_factor=payload.scaleFactor,
        model_id=payload.modelId,
    )
    try:
        result = enhance_media(
            payload.sourcePath,
            output_path=None,
            spec=spec,
            tile_size=payload.tileSize,
            tile_overlap=payload.tileOverlap,
            base_dir=base_dir,
        )
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except RestorationServiceError as exc:
        raise HTTPException(
            status_code=500,
            detail={"errorCode": exc.code, "message": str(exc)},
        ) from exc

    return result.to_dict()


@restoration_speed_router.post("/speed/ramp/analyze")
def analyze_speed_ramp_endpoint(
    payload: SpeedRampAnalyzeRequest,
    request: Request,
) -> dict[str, Any]:
    """Compute exact output duration, ``setpts``/``atempo`` chains, optical flow & presets."""
    base_dir = _base_dir_from_request(request)
    pts = tuple(SpeedRampPoint(time_us=p.timeUs, speed=p.speed) for p in payload.points)
    spec = SpeedRampSpec(
        enabled=True,
        preset=payload.preset,
        points=pts,
        preserve_pitch=payload.preservePitch,
        sample_rate=payload.sampleRate,
    )
    try:
        analysis = analyze_speed_ramp(spec, payload.sourceDurationUs)
        of_res = resolve_optical_flow_backend(
            OpticalFlowSpec(
                mode=payload.opticalFlowMode,
                target_fps=payload.targetFps,
                rife_model_id=payload.rifeModelId,
            ),
            base_dir=base_dir,
        )
        mb_filter = build_motion_blur_filter(
            MotionBlurSpec(
                enabled=payload.motionBlurEnabled,
                shutter_angle=payload.shutterAngle,
                samples=payload.motionBlurSamples,
            )
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    response = analysis.to_dict()
    response["opticalFlow"] = of_res.to_dict()
    response["motionBlurFilter"] = mb_filter
    response["presets"] = list_speed_ramp_presets()
    return response
