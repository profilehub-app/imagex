"""REST API routes for IMAGEX Studio Media Bin, Proxies, Audio Streams, and Resumable Uploads.

Implements Master Plan v12.0 WS2 (F17a, RT-01..RT-04, RT-08, RT-11):
- Assets & Media Bin:
  - `GET  /assets`
  - `POST /assets/import`
  - `GET  /assets/duplicates`
  - `GET  /assets/{asset_id}/proxy` (HTTP Range 206 + ActiveFileLeaseRegistry + RT-01/RT-02)
  - `GET  /assets/{asset_id}/audio-stream` (HTTP Range 206 + RT-03/RT-11)
  - `POST /assets/{asset_id}/proxy/generate`
- Resumable Chunked Uploads (RT-08):
  - `POST   /uploads/init`
  - `PUT    /uploads/{session_id}/chunk`
  - `GET    /uploads/{session_id}/status`
  - `POST   /uploads/{session_id}/complete`
  - `DELETE /uploads/{session_id}`
"""
from __future__ import annotations

from datetime import datetime, timezone

from collections.abc import Iterator
import mimetypes
from pathlib import Path
import re
import subprocess
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from src.server.studio.fs_utils import DEFAULT_FILE_LEASES, ensure_studio_dirs
from src.server.studio.media_ingest import (
    PROXY_PROFILES,
    MediaBinRepository,
    MediaProbeError,
    extract_audio_stream,
    generate_stacked_alpha_proxy,
    generate_video_proxy,
    resolve_ffmpeg_bin,
)
from src.server.studio.upload_sessions import (
    DEFAULT_CHUNK_SIZE_BYTES,
    UploadSessionError,
    UploadSessionManager,
)

media_bin_router = APIRouter(tags=["studio-media-bin"])

_RANGE_HEADER_RE = re.compile(r"^bytes=(\d*)-(\d*)$")
_STREAM_CHUNK_BYTES = 256 * 1024


# ---------------------------------------------------------------------------
# Request Schemas
# ---------------------------------------------------------------------------


class AssetImportRequest(BaseModel):
    project_id: str = Field(..., min_length=1)
    file_path: str = Field(..., min_length=1)
    source_kind: str = Field(default="local_upload")
    source_ref: str | None = None
    folder_id: str | None = None
    color_label: str = Field(default="none")
    is_restricted: bool = Field(default=False)
    origin: str = Field(default="standard")
    generate_proxy: bool = Field(default=False)
    proxy_profile: str = Field(default="720p")


class ProxyGenerateRequest(BaseModel):
    profile: str = Field(default="720p")
    tiers: list[str] | None = None
    stacked_alpha: bool | None = None


class UploadInitRequest(BaseModel):
    project_id: str = Field(..., min_length=1)
    filename: str = Field(..., min_length=1)
    total_bytes: int = Field(..., gt=0)
    chunk_size: int = Field(default=DEFAULT_CHUNK_SIZE_BYTES, ge=1_048_576)
    mime_type: str = Field(default="application/octet-stream")
    client_fingerprint: str = Field(default="")
    sha256_expected: str | None = None


class UploadCompleteRequest(BaseModel):
    sha256_expected: str | None = None
    auto_ingest: bool = Field(default=False)
    folder_id: str | None = None


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _get_safe_mode_enabled() -> bool:
    try:
        from src.server.content_safety_service import get_content_safety_service

        return bool(get_content_safety_service().is_enabled())
    except Exception:
        return False


def _repo_from_request(request: Request) -> MediaBinRepository:
    db_path = getattr(request.app.state, "studio_db_path", None)
    base_dir = getattr(request.app.state, "studio_base_dir", None)
    return MediaBinRepository(db_path=db_path, base_dir=base_dir)


def _upload_mgr_from_request(request: Request) -> UploadSessionManager:
    db_path = getattr(request.app.state, "studio_db_path", None)
    base_dir = getattr(request.app.state, "studio_base_dir", None)
    min_free = getattr(request.app.state, "studio_min_free_disk_bytes", None)
    if min_free is not None:
        return UploadSessionManager(db_path=db_path, base_dir=base_dir, min_free_disk_bytes=int(min_free))
    return UploadSessionManager(db_path=db_path, base_dir=base_dir)


def _enforce_asset_safe_mode(asset: dict[str, Any]) -> None:
    if asset.get("is_restricted") and _get_safe_mode_enabled():
        raise HTTPException(status_code=403, detail={"errorCode": "SAFE_MODE_BLOCKED"})


_EXT_MIME_MAP: dict[str, str] = {
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".mov": "video/quicktime",
    ".webm": "video/webm",
    ".mkv": "video/x-matroska",
    ".avi": "video/x-msvideo",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".avif": "image/avif",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".ogg": "audio/ogg",
    ".flac": "audio/flac",
}


def _guess_media_mime(file_path: Path, media_type: str | None = None) -> str:
    ext = file_path.suffix.lower()
    if ext in _EXT_MIME_MAP:
        return _EXT_MIME_MAP[ext]
    guessed, _ = mimetypes.guess_type(str(file_path))
    if guessed:
        return guessed
    if media_type == "image":
        return "image/jpeg"
    if media_type == "audio":
        return "audio/mpeg"
    return "video/mp4"


def _enrich_asset_display_fields(asset: dict[str, Any]) -> dict[str, Any]:
    """Expose human-readable `original_filename`, `display_name`, `media_url`, and `thumbnail_url`."""
    out = dict(asset)
    source_ref = str(out.get("source_ref") or "").strip()
    meta = out.get("metadata") if isinstance(out.get("metadata"), dict) else {}
    orig_path = str(out.get("original_path") or "").strip()

    readable = ""
    if source_ref:
        readable = Path(source_ref.replace("\\", "/")).name
    if not readable and meta.get("filename"):
        readable = Path(str(meta["filename"]).replace("\\", "/")).name
    if not readable and orig_path:
        readable = Path(orig_path.replace("\\", "/")).name
    if not readable:
        readable = str(out.get("id") or "media")

    out["original_filename"] = readable
    out["display_name"] = readable
    asset_id = str(out.get("id") or "")
    if asset_id:
        out["media_url"] = f"/api/studio/assets/{asset_id}/media"
        if out.get("media_type") in ("video", "image"):
            out["thumbnail_url"] = f"/api/studio/assets/{asset_id}/thumbnail"
    return out


def _generate_video_thumbnail_jpeg(src_path: Path, out_path: Path) -> bool:
    """Extract a 320px-wide JPEG thumbnail using FFmpeg, caching atomically on disk."""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_path.with_suffix(".tmp.jpg")
    ffmpeg_bin = resolve_ffmpeg_bin()
    for seek_sec in ("0.5", "0"):
        cmd = [
            ffmpeg_bin,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-ss",
            seek_sec,
            "-i",
            str(src_path),
            "-vframes",
            "1",
            "-vf",
            "scale=320:-2",
            "-q:v",
            "4",
            str(tmp_path),
        ]
        try:
            proc = subprocess.run(cmd, capture_output=True, timeout=15, check=False)
            if proc.returncode == 0 and tmp_path.is_file() and tmp_path.stat().st_size > 0:
                tmp_path.replace(out_path)
                return True
        except Exception:
            pass
        finally:
            if tmp_path.exists():
                try:
                    tmp_path.unlink()
                except OSError:
                    pass
    return False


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
    extra_headers: dict[str, str] | None = None,
    is_restricted: bool = False,
) -> StreamingResponse:
    """Serve a file with HTTP Range 206 support while holding an ActiveFileLeaseRegistry lease."""
    if not file_path.exists() or not file_path.is_file():
        raise HTTPException(status_code=404, detail="Media file not found on disk")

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
    }
    if is_partial:
        headers["Content-Range"] = f"bytes {start}-{end}/{file_size}"
    if is_restricted:
        headers["Cache-Control"] = "private, no-store"
    else:
        headers["Cache-Control"] = "private, max-age=3600"
    if extra_headers:
        headers.update(extra_headers)

    return StreamingResponse(
        _iterator(),
        status_code=206 if is_partial else 200,
        media_type=media_type,
        headers=headers,
    )


# ---------------------------------------------------------------------------
# Media Bin & Proxy Endpoints
# ---------------------------------------------------------------------------


@media_bin_router.get("/assets")
async def list_media_assets(
    request: Request,
    project_id: str | None = Query(default=None),
    folder_id: str | None = Query(default=None),
    media_type: str | None = Query(default=None),
    tag_id: str | None = Query(default=None),
    tag: str | None = Query(default=None),
    color_label: str | None = Query(default=None),
    is_favorite: bool | None = Query(default=None),
    smart_folder: str | None = Query(default=None),
    search: str | None = Query(default=None),
) -> dict[str, Any]:
    repo = _repo_from_request(request)
    include_restricted = not _get_safe_mode_enabled()
    effective_media_type = media_type
    effective_favorite = is_favorite
    sf = (smart_folder or "").strip().lower()
    if sf == "videos":
        effective_media_type = "video"
    elif sf == "photos":
        effective_media_type = "image"
    elif sf == "audio":
        effective_media_type = "audio"
    elif sf == "favorites":
        effective_favorite = True

    items = repo.list_assets(
        project_id=project_id,
        folder_id=folder_id,
        media_type=effective_media_type,
        tag_id=tag_id or tag,
        color_label=color_label,
        is_favorite=effective_favorite,
        include_restricted=include_restricted,
    )
    if sf == "needs_proxy":
        items = [a for a in items if a.get("requires_mandatory_proxy") or not a.get("browser_playable")]
    elif sf == "hdr":
        items = [a for a in items if a.get("is_hdr")]
    elif sf == "alpha":
        items = [a for a in items if a.get("has_alpha")]
    elif sf == "vfr":
        items = [a for a in items if a.get("is_vfr") or a.get("vfr_detected")]
    if search and search.strip():
        needle = search.strip().casefold()
        def _matches(a: dict[str, Any]) -> bool:
            meta = a.get("metadata") if isinstance(a.get("metadata"), dict) else {}
            hay = " ".join([
                str(meta.get("filename", "")),
                str(a.get("source_ref", "")),
                str(meta.get("codecName", "")),
                str(a.get("pix_fmt", "")),
            ]).casefold()
            return needle in hay
        items = [a for a in items if _matches(a)]
    enriched = [_enrich_asset_display_fields(a) for a in items]
    return {"total": len(enriched), "assets": enriched}


@media_bin_router.post("/assets/import", status_code=201)
async def import_media_asset(payload: AssetImportRequest, request: Request) -> dict[str, Any]:
    if payload.is_restricted and _get_safe_mode_enabled():
        raise HTTPException(status_code=403, detail={"errorCode": "SAFE_MODE_BLOCKED"})
    if "\x00" in payload.file_path or ".." in Path(payload.file_path).parts:
        raise HTTPException(status_code=400, detail={"errorCode": "INVALID_FILE_PATH", "message": "Path traversal rejected"})

    repo = _repo_from_request(request)
    try:
        asset = repo.import_local_asset(
            project_id=payload.project_id,
            file_path=payload.file_path,
            source_kind=payload.source_kind,
            source_ref=payload.source_ref,
            folder_id=payload.folder_id,
            color_label=payload.color_label,
            is_restricted=payload.is_restricted,
            origin=payload.origin,
            generate_proxy=payload.generate_proxy,
            proxy_profile=payload.proxy_profile,
        )
    except FileNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except MediaProbeError as exc:
        raise HTTPException(status_code=422, detail={"errorCode": exc.error_code, "message": str(exc)}) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    return {"asset": _enrich_asset_display_fields(asset)}


@media_bin_router.get("/assets/duplicates")
async def list_duplicate_assets(
    request: Request,
    project_id: str | None = Query(default=None),
) -> dict[str, Any]:
    repo = _repo_from_request(request)
    include_restricted = not _get_safe_mode_enabled()
    groups = repo.find_duplicates(project_id=project_id, include_restricted=include_restricted)
    return {"totalGroups": len(groups), "groups": groups}


@media_bin_router.post("/assets/{asset_id}/proxy/generate")
async def generate_asset_proxy(
    asset_id: str,
    payload: ProxyGenerateRequest,
    request: Request,
) -> dict[str, Any]:
    repo = _repo_from_request(request)
    asset = repo.get_asset(asset_id)
    if asset is None:
        raise HTTPException(status_code=404, detail=f"Asset not found: {asset_id}")
    _enforce_asset_safe_mode(asset)

    original = asset.get("original_path")
    if not original or not Path(original).is_file():
        raise HTTPException(status_code=404, detail="Original media file not found on disk")

    dirs = ensure_studio_dirs(repo.base_dir)
    proxies_dir = dirs["cache_proxies"]
    hash_prefix = (asset.get("content_hash") or asset_id)[:16]

    use_stacked = payload.stacked_alpha if payload.stacked_alpha is not None else bool(asset.get("has_alpha"))
    raw_tiers = payload.tiers if payload.tiers else [payload.profile]
    normalized_tiers: list[str] = []
    for raw_t in raw_tiers:
        t = "540p" if raw_t.strip().lower() == "mobile" else raw_t.strip().lower()
        if t not in PROXY_PROFILES:
            raise HTTPException(status_code=400, detail=f"Unsupported proxy profile: {raw_t!r}")
        if t not in normalized_tiers:
            normalized_tiers.append(t)
    prof_key = normalized_tiers[0]

    try:
        updated = asset
        out_path = proxies_dir / f"{hash_prefix}_{prof_key}.mp4"
        if use_stacked:
            out_path = proxies_dir / f"{hash_prefix}_stacked_alpha.mp4"
            generate_stacked_alpha_proxy(original, out_path, profile=prof_key, base_dir=repo.base_dir)
            updated = repo.update_asset_paths(asset_id, proxy_stacked_alpha_path=str(out_path))
            kind = "proxy_stacked_alpha"
        else:
            kind = PROXY_PROFILES[prof_key]["cache_category"]
            for tier_key in normalized_tiers:
                tier_out = proxies_dir / f"{hash_prefix}_{tier_key}.mp4"
                generate_video_proxy(original, tier_out, profile=tier_key, base_dir=repo.base_dir)
                kwargs: dict[str, Any] = {PROXY_PROFILES[tier_key]["asset_column"]: str(tier_out)}
                updated = repo.update_asset_paths(asset_id, **kwargs)
                if tier_key == prof_key:
                    out_path = tier_out
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc

    return {
        "assetId": asset_id,
        "status": "completed",
        "kind": kind,
        "profile": prof_key,
        "tiers": normalized_tiers,
        "proxyPath": str(out_path),
        "asset": updated,
    }


@media_bin_router.get("/assets/{asset_id}/media")
async def stream_asset_media(
    asset_id: str,
    request: Request,
    prefer_proxy: bool = Query(default=False),
) -> StreamingResponse:
    """Serve the real media file (video, image, or audio) with HTTP Range 206 support."""
    repo = _repo_from_request(request)
    asset = repo.get_asset(asset_id)
    if asset is None:
        raise HTTPException(status_code=404, detail=f"Asset not found: {asset_id}")
    _enforce_asset_safe_mode(asset)

    media_type = str(asset.get("media_type") or "video")
    chosen_path: str | None = None

    if media_type == "image":
        chosen_path = asset.get("derived_image_path") or asset.get("original_path")
    elif media_type == "audio":
        chosen_path = asset.get("original_path") or asset.get("audio_stream_path")
    else:
        proxy_candidate = (
            asset.get("proxy_1080p_path")
            or asset.get("proxy_720p_path")
            or asset.get("proxy_540p_path")
        )
        if prefer_proxy and proxy_candidate and Path(str(proxy_candidate)).is_file():
            chosen_path = str(proxy_candidate)
        elif not asset.get("browser_playable", True) and proxy_candidate and Path(str(proxy_candidate)).is_file():
            chosen_path = str(proxy_candidate)
        else:
            chosen_path = asset.get("original_path") or (str(proxy_candidate) if proxy_candidate else None)

    if not chosen_path:
        raise HTTPException(status_code=404, detail="Media file not available for asset")

    target = Path(str(chosen_path))
    mime = _guess_media_mime(target, media_type=media_type)
    return _stream_leased_file(
        target,
        request=request,
        media_type=mime,
        is_restricted=bool(asset.get("is_restricted")),
    )


@media_bin_router.get("/assets/{asset_id}/thumbnail")
async def get_asset_thumbnail(
    asset_id: str,
    request: Request,
) -> StreamingResponse:
    """Return a real 320px JPEG thumbnail (cached on disk for videos; direct image for photos)."""
    repo = _repo_from_request(request)
    asset = repo.get_asset(asset_id)
    if asset is None:
        raise HTTPException(status_code=404, detail=f"Asset not found: {asset_id}")
    _enforce_asset_safe_mode(asset)

    media_type = str(asset.get("media_type") or "video")
    if media_type == "image":
        img_target = asset.get("derived_image_path") or asset.get("original_path")
        if not img_target:
            raise HTTPException(status_code=404, detail="Image asset file unavailable")
        p_img = Path(str(img_target))
        return _stream_leased_file(
            p_img,
            request=request,
            media_type=_guess_media_mime(p_img, media_type="image"),
            is_restricted=bool(asset.get("is_restricted")),
        )

    if media_type != "video":
        raise HTTPException(status_code=404, detail="Thumbnails are only available for video and image assets")

    src_target = (
        asset.get("proxy_720p_path")
        or asset.get("proxy_540p_path")
        or asset.get("original_path")
    )
    if not src_target or not Path(str(src_target)).is_file():
        raise HTTPException(status_code=404, detail="Source video file not found on disk")

    dirs = ensure_studio_dirs(repo.base_dir)
    thumbs_dir = dirs["cache"] / "thumbnails"
    hash_prefix = (asset.get("content_hash") or asset_id)[:24]
    thumb_path = thumbs_dir / f"{hash_prefix}_320.jpg"

    if not thumb_path.is_file() or thumb_path.stat().st_size == 0:
        ok = _generate_video_thumbnail_jpeg(Path(str(src_target)), thumb_path)
        if not ok:
            raise HTTPException(status_code=500, detail="Failed to generate video thumbnail")

    return _stream_leased_file(
        thumb_path,
        request=request,
        media_type="image/jpeg",
        extra_headers={"Cache-Control": "private, max-age=86400"},
        is_restricted=bool(asset.get("is_restricted")),
    )


@media_bin_router.get("/assets/{asset_id}/proxy")
async def stream_asset_proxy(
    asset_id: str,
    request: Request,
    tier: str = Query(default="720p"),
) -> StreamingResponse:
    repo = _repo_from_request(request)
    asset = repo.get_asset(asset_id)
    if asset is None:
        raise HTTPException(status_code=404, detail=f"Asset not found: {asset_id}")
    _enforce_asset_safe_mode(asset)

    # IND-08: Image assets serve derived_image_path (or original)
    if asset.get("media_type") == "image":
        img_target = asset.get("derived_image_path") or asset.get("original_path")
        if not img_target:
            raise HTTPException(status_code=404, detail="Image asset file unavailable")
        p = Path(img_target)
        mime = "image/webp" if p.suffix.lower() == ".webp" else "image/png" if p.suffix.lower() == ".png" else "image/jpeg"
        return _stream_leased_file(p, request=request, media_type=mime, is_restricted=bool(asset.get("is_restricted")))

    req_tier = tier.strip().lower()
    if req_tier == "mobile":
        req_tier = "540p"

    extra_headers: dict[str, str] = {}
    chosen_path: str | None = None

    # RT-02: Stacked Alpha priority when asset has alpha channel
    if asset.get("has_alpha") and asset.get("proxy_stacked_alpha_path"):
        chosen_path = str(asset["proxy_stacked_alpha_path"])
        extra_headers["X-Studio-Stacked-Alpha"] = "1"
    elif req_tier == "original":
        # RT-01: Mandatory Proxy Lock when browser_playable == False (e.g. 10-bit 4:2:2)
        if not asset.get("browser_playable", True):
            chosen_path = (
                asset.get("proxy_1080p_path")
                or asset.get("proxy_720p_path")
                or asset.get("proxy_540p_path")
                or asset.get("proxy_stacked_alpha_path")
            )
            extra_headers["X-Studio-Proxy-Forced"] = f"incompatible_pix_fmt_{asset.get('pix_fmt', 'unknown')}"
        else:
            chosen_path = asset.get("original_path")
    elif req_tier == "stacked_alpha":
        chosen_path = asset.get("proxy_stacked_alpha_path")
        if chosen_path:
            extra_headers["X-Studio-Stacked-Alpha"] = "1"
    else:
        tier_order = {
            "1080p": ("proxy_1080p_path", "proxy_720p_path", "proxy_540p_path"),
            "720p": ("proxy_720p_path", "proxy_1080p_path", "proxy_540p_path"),
            "540p": ("proxy_540p_path", "proxy_720p_path", "proxy_1080p_path"),
        }.get(req_tier, ("proxy_720p_path", "proxy_1080p_path", "proxy_540p_path"))
        for col in tier_order:
            if asset.get(col):
                chosen_path = str(asset[col])
                break
        if chosen_path is None and asset.get("browser_playable", True):
            chosen_path = asset.get("original_path")

    if not chosen_path:
        raise HTTPException(
            status_code=404,
            detail={"errorCode": "PROXY_NOT_GENERATED", "message": "Requested proxy tier is not available"},
        )

    return _stream_leased_file(
        Path(chosen_path),
        request=request,
        media_type="video/mp4",
        extra_headers=extra_headers,
        is_restricted=bool(asset.get("is_restricted")),
    )


@media_bin_router.get("/assets/{asset_id}/audio-stream")
async def stream_asset_audio(asset_id: str, request: Request) -> StreamingResponse:
    repo = _repo_from_request(request)
    asset = repo.get_asset(asset_id)
    if asset is None:
        raise HTTPException(status_code=404, detail=f"Asset not found: {asset_id}")
    _enforce_asset_safe_mode(asset)

    audio_path_str = asset.get("audio_stream_path")
    if not audio_path_str or not Path(audio_path_str).is_file():
        original = asset.get("original_path")
        if not original or not Path(original).is_file():
            raise HTTPException(status_code=404, detail="Original media file not found on disk")
        dirs = ensure_studio_dirs(repo.base_dir)
        audio_dir = dirs["cache"] / "audio_streams"
        audio_dir.mkdir(parents=True, exist_ok=True)
        hash_prefix = (asset.get("content_hash") or asset_id)[:16]
        out_path = audio_dir / f"{hash_prefix}_48k_stereo.m4a"
        extract_audio_stream(original, out_path, base_dir=repo.base_dir)
        repo.update_asset_paths(asset_id, audio_stream_path=str(out_path))
        audio_path_str = str(out_path)

    return _stream_leased_file(
        Path(audio_path_str),
        request=request,
        media_type="audio/mp4",
        is_restricted=bool(asset.get("is_restricted")),
    )


# ---------------------------------------------------------------------------
# Resumable Chunked Upload Endpoints (RT-08)
# ---------------------------------------------------------------------------


@media_bin_router.post("/uploads/init", status_code=201)
async def uploads_init(payload: UploadInitRequest, request: Request) -> dict[str, Any]:
    mgr = _upload_mgr_from_request(request)
    try:
        session = mgr.init_upload_session(
            project_id=payload.project_id,
            filename=payload.filename,
            total_bytes=payload.total_bytes,
            chunk_size=payload.chunk_size,
            mime_type=payload.mime_type,
            client_fingerprint=payload.client_fingerprint,
            sha256_expected=payload.sha256_expected,
        )
    except UploadSessionError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"errorCode": exc.error_code, "message": str(exc)},
        ) from exc
    return session


@media_bin_router.put("/uploads/{session_id}/chunk")
async def uploads_append_chunk(
    session_id: str,
    request: Request,
    chunk_index: int | None = Query(default=None, ge=0),
) -> dict[str, Any]:
    idx = chunk_index
    if idx is None:
        raw_hdr = request.headers.get("x-chunk-index")
        if raw_hdr is None or not raw_hdr.strip().isdigit():
            raise HTTPException(status_code=400, detail="chunk_index query parameter or X-Chunk-Index header is required")
        idx = int(raw_hdr.strip())

    chunk_sha256 = request.headers.get("x-chunk-sha256")
    body = await request.body()
    mgr = _upload_mgr_from_request(request)
    try:
        return mgr.append_chunk(session_id, idx, body, chunk_sha256=chunk_sha256)
    except UploadSessionError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"errorCode": exc.error_code, "message": str(exc)},
        ) from exc


@media_bin_router.get("/uploads/{session_id}/status")
async def uploads_get_status(session_id: str, request: Request) -> dict[str, Any]:
    mgr = _upload_mgr_from_request(request)
    try:
        return mgr.get_upload_status(session_id)
    except UploadSessionError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"errorCode": exc.error_code, "message": str(exc)},
        ) from exc


@media_bin_router.post("/uploads/{session_id}/complete")
async def uploads_complete(
    session_id: str,
    request: Request,
    payload: UploadCompleteRequest | None = None,
) -> dict[str, Any]:
    mgr = _upload_mgr_from_request(request)
    req = payload or UploadCompleteRequest()
    try:
        completed = mgr.complete_upload_session(
            session_id,
            sha256_expected=req.sha256_expected,
            auto_ingest=req.auto_ingest,
            folder_id=req.folder_id,
        )
        if isinstance(completed, dict) and isinstance(completed.get("asset"), dict):
            completed = dict(completed)
            completed["asset"] = _enrich_asset_display_fields(completed["asset"])
        return completed
    except UploadSessionError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"errorCode": exc.error_code, "message": str(exc)},
        ) from exc


@media_bin_router.delete("/uploads/{session_id}")
async def uploads_abort(session_id: str, request: Request) -> dict[str, Any]:
    mgr = _upload_mgr_from_request(request)
    try:
        return mgr.abort_upload_session(session_id)
    except UploadSessionError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail={"errorCode": exc.error_code, "message": str(exc)},
        ) from exc


# ---------------------------------------------------------------------------
# Read-Only IMAGEX Gallery Import Bridge (data/albums/ is strictly read-only)
# ---------------------------------------------------------------------------

_GALLERY_VIDEO_EXTS = {".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi"}
_GALLERY_IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".heic", ".heif", ".avif", ".gif"}
_GALLERY_AUDIO_EXTS = {".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg"}


class GalleryImportRequest(BaseModel):
    rel_path: str = Field(..., min_length=1, max_length=1024)
    project_id: str | None = Field(default=None, max_length=128)
    folder_id: str | None = Field(default=None, max_length=128)


@media_bin_router.get("/media/gallery-items")
async def list_imagex_gallery_items(
    request: Request,
    q: str | None = Query(default=None),
    media_type: str | None = Query(default=None),
    limit: int = Query(default=60, ge=1, le=200),
) -> dict[str, Any]:
    """Read-only browse of existing IMAGEX Gallery media under data/albums/."""
    repo = _repo_from_request(request)
    albums_root = (repo.base_dir / "data" / "albums").resolve()
    if not albums_root.exists() or not albums_root.is_dir():
        return {"items": [], "total": 0}

    q_norm = (q or "").strip().lower()
    mt_norm = (media_type or "").strip().lower()
    items: list[dict[str, Any]] = []

    for fpath in sorted(albums_root.rglob("*")):
        if not fpath.is_file():
            continue
        ext = fpath.suffix.lower()
        if ext in _GALLERY_VIDEO_EXTS:
            kind = "video"
        elif ext in _GALLERY_IMAGE_EXTS:
            kind = "image"
        elif ext in _GALLERY_AUDIO_EXTS:
            kind = "audio"
        else:
            continue

        if mt_norm and mt_norm != "all" and kind != mt_norm:
            continue

        rel = fpath.relative_to(albums_root).as_posix()
        if q_norm and q_norm not in fpath.name.lower() and q_norm not in rel.lower():
            continue

        album_name = rel.split("/", 1)[0] if "/" in rel else "Biblioteca"
        try:
            size_bytes = fpath.stat().st_size
        except OSError:
            size_bytes = 0

        items.append(
            {
                "rel_path": rel,
                "filename": fpath.name,
                "album": album_name,
                "media_type": kind,
                "size_bytes": size_bytes,
            }
        )
        if len(items) >= limit:
            break

    return {"items": items, "total": len(items)}


@media_bin_router.post("/media/import-gallery", status_code=201)
async def import_from_imagex_gallery(
    payload: GalleryImportRequest,
    request: Request,
) -> dict[str, Any]:
    """Registers an existing IMAGEX Gallery file into Studio Media Bin (read-only on data/albums/)."""
    repo = _repo_from_request(request)
    albums_root = (repo.base_dir / "data" / "albums").resolve()
    candidate = (albums_root / payload.rel_path).resolve()
    try:
        candidate.relative_to(albums_root)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail="Invalid gallery relative path") from exc

    if not candidate.is_file():
        raise HTTPException(status_code=404, detail="Gallery media file not found")

    if payload.project_id:
        from src.server.studio.studio_db import init_studio_db
        init_studio_db(repo.db_path)
        conn = repo._connect()
        try:
            now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            conn.execute(
                """
                INSERT OR IGNORE INTO studio_projects (
                    id, title, width, height, fps_num, fps_den, aspect_ratio,
                    duration_us, safe_mode_tag, thumbnail_path, project_json,
                    revision, created_at, updated_at, deleted_at
                ) VALUES (?, ?, 1920, 1080, 30, 1, '16:9', 0, 'standard', NULL, '{}', 1, ?, ?, NULL);
                """,
                (payload.project_id, payload.project_id, now_iso, now_iso),
            )
            conn.commit()
        finally:
            conn.close()

    ext = candidate.suffix.lower()
    if ext in _GALLERY_VIDEO_EXTS:
        src_kind = "imagex_video"
    elif ext in _GALLERY_AUDIO_EXTS:
        src_kind = "imagex_music"
    else:
        src_kind = "imagex_photo"
    asset = repo.import_local_asset(
        payload.project_id,
        candidate,
        source_kind=src_kind,
        source_ref=payload.rel_path,
        folder_id=payload.folder_id,
    )
    return {"asset": _enrich_asset_display_fields(asset)}
