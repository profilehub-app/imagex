"""FastAPI routes for IMAGEX Studio Codecs, Capabilities & Codec Center.

Endpoints (mounted under ``/api/studio``):
- ``GET /capabilities``
- ``POST /capabilities/refresh``
- ``GET /codecs/catalog``
- ``POST /codecs/install``
- ``POST /codecs/rollback``
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from src.server.studio.codec_installer import (
    CodecInstallError,
    get_codec_catalog,
    install_codec_component,
    rollback_codec_runtime,
)
from src.server.studio.codec_probe import probe_runtime_capabilities

codecs_router = APIRouter(tags=["studio-codecs"])


class CodecInstallRequest(BaseModel):
    componentId: str = Field(..., min_length=1, description="Codec Center component identifier")
    archivePath: str | None = Field(default=None, description="Optional local archive path for verified install")
    expectedSha256: str | None = Field(default=None, description="Optional SHA-256 override for local archive")
    downloadUrl: str | None = Field(default=None, description="Optional download URL validated against allowlist")


class CodecRollbackRequest(BaseModel):
    componentId: str = Field(default="ffmpeg_full", min_length=1)
    removeFiles: bool = Field(default=False)


@codecs_router.get("/capabilities")
async def get_studio_capabilities() -> dict[str, Any]:
    """Return cached or freshly probed FFmpeg, GPU HW encoder, filter, and image capabilities."""
    return probe_runtime_capabilities(force_refresh=False)


@codecs_router.post("/capabilities/refresh")
async def refresh_studio_capabilities() -> dict[str, Any]:
    """Force re-execution of runtime capability and hardware encoder smoke probes."""
    return probe_runtime_capabilities(force_refresh=True)


@codecs_router.get("/codecs/catalog")
async def list_codec_catalog() -> dict[str, Any]:
    """List Codec Center components with installation status and active FFmpeg profile."""
    return get_codec_catalog()


@codecs_router.post("/codecs/install")
async def install_codec(payload: CodecInstallRequest) -> dict[str, Any]:
    """Install and atomically activate a verified Codec Center component."""
    try:
        result = install_codec_component(
            payload.componentId,
            archive_path=payload.archivePath,
            expected_sha256=payload.expectedSha256,
            download_url=payload.downloadUrl,
        )
    except CodecInstallError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"errorCode": exc.error_code, "message": exc.message},
        ) from exc
    return result


@codecs_router.post("/codecs/rollback")
async def rollback_codec(payload: CodecRollbackRequest | None = None) -> dict[str, Any]:
    """Atomically roll back active_ffmpeg.json to bundled_essentials."""
    req = payload or CodecRollbackRequest()
    return rollback_codec_runtime(
        component_id=req.componentId,
        remove_files=req.removeFiles,
    )
