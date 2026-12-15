"""FastAPI routes for IMAGEX Studio Sprint 3 — WS1 Color Grading Pro:
- `GET /color/luts`: list installed `.cube` 3D LUTs under `data/studio/luts/`
- `POST /color/luts/validate`: validate `.cube` 3D LUT content without saving
- `POST /color/luts/import`: validate & atomically import a `.cube` LUT into `data/studio/luts/`
- `DELETE /color/luts/{filename}`: safely remove a `.cube` LUT under `data/studio/luts/`
- `POST /color/match`: Cross-Camera Color Match (`I-04`) in CIE Lab space (Reinhard / Moment)
"""
from __future__ import annotations

import base64
from datetime import datetime, timezone
import io
from pathlib import Path
import re
from typing import Any
import uuid

from fastapi import APIRouter, HTTPException, Request
import numpy as np
from pydantic import BaseModel, Field

from src.server.studio.filters.color_grade_filter import (
    CubeLutValidationError,
    compute_color_match_lab,
    parse_cube_lut,
    serialize_cube_lut,
)
from src.server.studio.fs_utils import (
    safe_unlink_or_tombstone,
    atomic_replace_win32,
    ensure_studio_dirs,
    safe_resolve_under,
)

color_router = APIRouter(prefix="/color", tags=["studio-color"])

_SAFE_LUT_FILENAME_RE = re.compile(r"^[A-Za-z0-9._ -]{1,120}\.cube$", re.IGNORECASE)


MAX_CUBE_LUT_BYTES = 16 * 1024 * 1024  # 16 MiB cap (65^3 .cube is ~8-10 MiB)


def _base_dir_from_request(request: Request) -> Path | None:
    raw = getattr(request.app.state, "studio_base_dir", None)
    return Path(raw) if raw is not None else None


def _enforce_lut_size_limit(content: str) -> None:
    if len(content.encode("utf-8")) > MAX_CUBE_LUT_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"LUT .cube payload exceeds maximum allowed size ({MAX_CUBE_LUT_BYTES} bytes).",
        )


def _get_luts_dir(base_dir: str | Path | None = None) -> Path:
    dirs = ensure_studio_dirs(base_dir=base_dir)
    return dirs["luts"]


def _validate_lut_filename(raw_name: str) -> str:
    name = (raw_name or "").strip()
    if not name:
        raise HTTPException(status_code=400, detail="LUT filename must not be empty.")
    if "/" in name or "\\" in name or ".." in name or "\x00" in name:
        raise HTTPException(status_code=400, detail="Invalid LUT filename (path traversal blocked).")
    if not name.lower().endswith(".cube"):
        name = f"{name}.cube"
    if not _SAFE_LUT_FILENAME_RE.match(name):
        raise HTTPException(
            status_code=400,
            detail="LUT filename contains unsupported characters. Use letters, digits, spaces, '.', '_' or '-'.",
        )
    return name


def _decode_image_base64_to_rgb(data_b64: str) -> np.ndarray:
    """Decode a base64-encoded PNG/JPEG/WebP (with optional data URI prefix) to uint8 RGB array."""
    raw = data_b64.strip()
    if "," in raw and raw.lower().startswith("data:"):
        raw = raw.split(",", 1)[1]
    try:
        img_bytes = base64.b64decode(raw, validate=True)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Invalid base64 image payload: {exc}") from exc

    try:
        from PIL import Image

        with Image.open(io.BytesIO(img_bytes)) as img:
            rgb_img = img.convert("RGB")
            # Downsample very large frames for fast color statistics without losing accuracy
            if max(rgb_img.size) > 512:
                rgb_img.thumbnail((512, 512))
            return np.asarray(rgb_img, dtype=np.uint8)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Failed to decode image bytes: {exc}") from exc


def _encode_rgb_to_png_base64(rgb: np.ndarray) -> str:
    from PIL import Image

    arr = np.clip(np.asarray(rgb, dtype=np.float32) * 255.0, 0, 255).astype(np.uint8)
    buf = io.BytesIO()
    Image.fromarray(arr, mode="RGB").save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


# ---------------------------------------------------------------------------
# Request Schemas
# ---------------------------------------------------------------------------


class ValidateLutRequest(BaseModel):
    content: str = Field(..., min_length=1, description="Raw .cube file text content.")


class ImportLutRequest(BaseModel):
    filename: str = Field(..., min_length=1, max_length=128)
    content: str = Field(..., min_length=1, description="Raw .cube file text content.")
    overwrite: bool = Field(default=True)


class ColorMatchRequest(BaseModel):
    method: str = Field(default="reinhard_lab", pattern="^(reinhard_lab|moment_lab)$")
    strength: float = Field(default=1.0, ge=0.0, le=1.0)
    sourceImageBase64: str | None = None
    targetImageBase64: str | None = None
    sourceRgb: list[list[float]] | None = None
    targetRgb: list[list[float]] | None = None
    returnPreview: bool = Field(default=False)
    saveLutName: str | None = Field(default=None, max_length=120)
    lutSize: int = Field(default=17, ge=2, le=65)


# ---------------------------------------------------------------------------
# LUT Endpoints
# ---------------------------------------------------------------------------


@color_router.get("/luts")
async def list_cube_luts(request: Request) -> dict[str, Any]:
    luts_dir = _get_luts_dir(_base_dir_from_request(request))
    entries: list[dict[str, Any]] = []
    for path in sorted(luts_dir.glob("*.cube")):
        if not path.is_file():
            continue
        try:
            parsed = parse_cube_lut(path)
            st = path.stat()
            entries.append(
                {
                    "id": path.name,
                    "filename": path.name,
                    "title": parsed.title,
                    "size": parsed.size,
                    "domainMin": list(parsed.domain_min),
                    "domainMax": list(parsed.domain_max),
                    "fileSizeBytes": st.st_size,
                    "updatedAt": datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).isoformat(),
                }
            )
        except CubeLutValidationError:
            # Skip corrupted files in listing without crashing the endpoint
            continue
    return {"total": len(entries), "luts": entries}


@color_router.post("/luts/validate")
async def validate_cube_lut(payload: ValidateLutRequest) -> dict[str, Any]:
    _enforce_lut_size_limit(payload.content)
    try:
        parsed = parse_cube_lut(payload.content, from_text=True)
    except CubeLutValidationError as exc:
        return {"valid": False, "error": str(exc)}
    return {"valid": True, **parsed.to_metadata_dict()}


@color_router.post("/luts/import")
async def import_cube_lut(
    payload: ImportLutRequest,
    request: Request,
) -> dict[str, Any]:
    _enforce_lut_size_limit(payload.content)
    safe_name = _validate_lut_filename(payload.filename)
    try:
        parsed = parse_cube_lut(payload.content, from_text=True)
    except CubeLutValidationError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    luts_dir = _get_luts_dir(_base_dir_from_request(request))
    try:
        dst_path = safe_resolve_under(luts_dir, safe_name)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    if dst_path.exists() and not payload.overwrite:
        raise HTTPException(status_code=409, detail=f"LUT '{safe_name}' already exists.")

    tmp_path = luts_dir / f".import_{uuid.uuid4().hex[:10]}.tmp"
    try:
        tmp_path.write_text(payload.content, encoding="utf-8")
        atomic_replace_win32(tmp_path, dst_path)
    finally:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass

    st = dst_path.stat()
    return {
        "status": "imported",
        "lut": {
            "id": dst_path.name,
            "filename": dst_path.name,
            "title": parsed.title,
            "size": parsed.size,
            "domainMin": list(parsed.domain_min),
            "domainMax": list(parsed.domain_max),
            "fileSizeBytes": st.st_size,
            "updatedAt": datetime.fromtimestamp(st.st_mtime, tz=timezone.utc).isoformat(),
        },
    }


@color_router.delete("/luts/{filename}")
async def delete_cube_lut(
    filename: str,
    request: Request,
) -> dict[str, Any]:
    safe_name = _validate_lut_filename(filename)
    luts_dir = _get_luts_dir(_base_dir_from_request(request))
    try:
        target = safe_resolve_under(luts_dir, safe_name)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    if not target.is_file():
        raise HTTPException(status_code=404, detail=f"LUT '{safe_name}' not found.")

    safe_unlink_or_tombstone(target)
    return {"status": "deleted", "filename": safe_name}


# ---------------------------------------------------------------------------
# Color Match I-04 Endpoint
# ---------------------------------------------------------------------------


@color_router.post("/match")
async def color_match_lab_endpoint(
    payload: ColorMatchRequest,
    request: Request,
) -> dict[str, Any]:
    has_images = bool(payload.sourceImageBase64 and payload.targetImageBase64)
    has_arrays = bool(payload.sourceRgb and payload.targetRgb)
    if not has_images and not has_arrays:
        raise HTTPException(
            status_code=400,
            detail="Provide either (sourceImageBase64, targetImageBase64) or (sourceRgb, targetRgb).",
        )

    if has_images:
        src_arr = _decode_image_base64_to_rgb(payload.sourceImageBase64 or "")
        dst_arr = _decode_image_base64_to_rgb(payload.targetImageBase64 or "")
    else:
        try:
            src_arr = np.asarray(payload.sourceRgb, dtype=np.float32)
            dst_arr = np.asarray(payload.targetRgb, dtype=np.float32)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"Invalid RGB array payload: {exc}") from exc

    export_lut_size = payload.lutSize if payload.saveLutName else None
    try:
        result = compute_color_match_lab(
            src_arr,
            dst_arr,
            strength=payload.strength,
            method=payload.method,
            return_matched_image=bool(payload.returnPreview and has_images),
            export_lut_size=export_lut_size,
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    response: dict[str, Any] = {
        "status": "ok",
        **result.to_api_dict(),
    }

    if payload.returnPreview and has_images and result.matched_rgb is not None:
        response["previewImageBase64"] = _encode_rgb_to_png_base64(result.matched_rgb)

    if payload.saveLutName and result.lut_3d is not None:
        safe_name = _validate_lut_filename(payload.saveLutName)
        luts_dir = _get_luts_dir(_base_dir_from_request(request))
        dst_path = safe_resolve_under(luts_dir, safe_name)
        cube_text = serialize_cube_lut(result.lut_3d, title=Path(safe_name).stem)
        tmp_path = luts_dir / f".match_{uuid.uuid4().hex[:10]}.tmp"
        try:
            tmp_path.write_text(cube_text, encoding="utf-8")
            atomic_replace_win32(tmp_path, dst_path)
        finally:
            if tmp_path.exists():
                try:
                    tmp_path.unlink()
                except OSError:
                    pass
        response["savedLut"] = {
            "id": dst_path.name,
            "filename": dst_path.name,
            "size": payload.lutSize,
        }

    return response
