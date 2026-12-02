"""HTTP sub-router for /api/music/local-folders/* (Phase 2).

Allows configuring local music directories on the desktop host ("Mostrar músicas de...").
Security guarantees:
  - Mutations (POST/PATCH/DELETE/scan) are strictly loopback-only (403 desktop_host_required on LAN).
  - Blocks symlinks and any path overlapping data/albums or data/videos (A9 isolation).
  - DELETE removes only the SQLite record, never touching files on disk.
"""
from __future__ import annotations

from pathlib import Path
from time import time

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from .music_catalog_router import MusicRouterDeps
from .music_sources.local import AudioProbeUnavailable, InvalidAudio, LocalMusicImport

_HEADERS = {"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}
_AUDIO_EXTS = frozenset({".mp3", ".flac", ".wav", ".m4a", ".opus", ".ogg"})
_MAX_SCAN_FILES = 2000


class AddLocalFolderInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    path: str = Field(min_length=1, max_length=1024)


class PatchLocalFolderInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: bool


def _is_forbidden_media_dir(candidate: Path, data_dir: Path) -> bool:
    """Block any path overlapping IMAGEX's data/albums or data/videos (A9)."""
    resolved = candidate.resolve()
    parts_lower = [p.lower() for p in resolved.parts]
    for idx in range(len(parts_lower) - 1):
        if parts_lower[idx] == "data" and parts_lower[idx + 1] in ("albums", "videos"):
            return True
    # Also check sibling albums/videos dirs relative to music data parent if present
    for base in (data_dir.parent, Path.cwd() / "data"):
        for forbidden_name in ("albums", "videos"):
            forbidden = (base / forbidden_name).resolve()
            if resolved == forbidden or resolved.is_relative_to(forbidden) or forbidden.is_relative_to(resolved):
                return True
    return False


def _validate_local_folder_path(raw_path: str, data_dir: Path) -> Path:
    p = Path(raw_path.strip())
    if not p.is_absolute():
        raise HTTPException(422, "folder_path_must_be_absolute", headers=_HEADERS)
    if p.is_symlink():
        raise HTTPException(422, "folder_symlink_forbidden", headers=_HEADERS)
    if not p.exists() or not p.is_dir():
        raise HTTPException(422, "folder_not_found", headers=_HEADERS)
    # Check symlink components along the path up to root
    cur = p
    while True:
        if cur.is_symlink():
            raise HTTPException(422, "folder_symlink_forbidden", headers=_HEADERS)
        if cur.parent == cur:
            break
        cur = cur.parent
    resolved = p.resolve()
    if _is_forbidden_media_dir(resolved, data_dir):
        raise HTTPException(422, "forbidden_media_directory", headers=_HEADERS)
    return resolved


def create_music_local_folders_router(deps: MusicRouterDeps) -> APIRouter:
    router = APIRouter(prefix="/local-folders", include_in_schema=False)

    def _require_desktop_host(request: Request) -> None:
        deps.guard(request)
        if not deps.is_loopback_request(request):
            raise HTTPException(403, "desktop_host_required", headers=_HEADERS)

    @router.get("")
    def list_folders(request: Request):
        deps.guard(request)
        return JSONResponse({"folders": deps.library().list_local_folders()}, headers=_HEADERS)

    @router.post("", status_code=201)
    def add_folder(payload: AddLocalFolderInput, request: Request):
        _require_desktop_host(request)
        resolved = _validate_local_folder_path(payload.path, deps.data)
        folder = deps.library().add_local_folder(str(resolved))
        deps.guard(request)
        return JSONResponse(folder, status_code=201, headers=_HEADERS)

    @router.patch("/{folder_id}")
    def patch_folder(folder_id: str, payload: PatchLocalFolderInput, request: Request):
        _require_desktop_host(request)
        try:
            updated = deps.library().update_local_folder(folder_id, enabled=payload.enabled)
        except KeyError:
            raise HTTPException(404, "folder_not_found", headers=_HEADERS) from None
        deps.guard(request)
        return JSONResponse(updated, headers=_HEADERS)

    @router.post("/{folder_id}/scan")
    def scan_folder(folder_id: str, request: Request):
        _require_desktop_host(request)
        lib = deps.library()
        folder = lib.get_local_folder(folder_id)
        if folder is None:
            raise HTTPException(404, "folder_not_found", headers=_HEADERS)
        if not folder["enabled"]:
            raise HTTPException(409, "folder_disabled", headers=_HEADERS)
        folder_path = _validate_local_folder_path(folder["path"], deps.data)

        importer = LocalMusicImport(lib, deps.data / "blobs", ffprobe=deps.ffprobe)
        imported = 0
        skipped = 0
        scanned = 0
        for item in sorted(folder_path.rglob("*")):
            if scanned >= _MAX_SCAN_FILES:
                break
            if deps.safe_mode_enabled():
                raise HTTPException(403, "music_unclassified_in_safe_mode", headers=_HEADERS)
            if item.is_symlink() or not item.is_file():
                continue
            if item.suffix.lower() not in _AUDIO_EXTS:
                continue
            scanned += 1
            try:
                with item.open("rb") as fh:
                    importer.import_audio(item.name, fh)
                imported += 1
            except (InvalidAudio, AudioProbeUnavailable, OSError, ValueError):
                skipped += 1

        updated = lib.update_local_folder(folder_id, last_scan_at=time(), track_count=imported)
        deps.guard(request)
        return JSONResponse(
            {"folder": updated, "imported": imported, "skipped": skipped},
            headers=_HEADERS,
        )

    @router.delete("/{folder_id}")
    def delete_folder(folder_id: str, request: Request):
        _require_desktop_host(request)
        deleted = deps.library().delete_local_folder(folder_id)
        if not deleted:
            raise HTTPException(404, "folder_not_found", headers=_HEADERS)
        deps.guard(request)
        return JSONResponse({"deleted": True, "folder_id": folder_id}, headers=_HEADERS)

    return router


__all__ = ["create_music_local_folders_router"]
