"""Read-only Media Bridge between IMAGEX Studio and existing IMAGEX libraries (albums/photos).

Enforces:
- Strictly read-only access to `data/albums/` (never mutates album manifests or files).
- `BASE_DIR` alignment with `src/core/runtime_paths.get_app_base_dir()` and `server.py` (FOR-02).
- Exact 2-argument invocation of `ContentSafetyService.classify_album_folder(folder_name, albums)` (FOR-01).
- Strict path containment & symlink rejection when resolving local album files.
"""
from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any

from src.core.runtime_paths import get_app_base_dir
from src.server.content_safety_service import (
    ContentSafetyService,
    SafetyVerdict,
    get_content_safety_service,
)

logger = logging.getLogger(__name__)


def resolve_base_dir() -> Path:
    """Resolve the canonical writable application base dir aligned with runtime_paths and server.py (FOR-02)."""
    return get_app_base_dir().resolve()


def resolve_albums_dir(base_dir: Path | str | None = None) -> Path:
    """Resolve `data/albums` strictly under the aligned base directory."""
    root = Path(base_dir).resolve() if base_dir is not None else resolve_base_dir()
    return (root / "data" / "albums").resolve()


class StudioMediaBridge:
    """Strictly read-only bridge to `data/albums/` integrated with ContentSafetyService."""

    def __init__(
        self,
        *,
        base_dir: Path | str | None = None,
        albums_dir: Path | str | None = None,
        safety_service: ContentSafetyService | None = None,
    ) -> None:
        self.base_dir = Path(base_dir).resolve() if base_dir is not None else resolve_base_dir()
        self.albums_dir = (
            Path(albums_dir).resolve()
            if albums_dir is not None
            else resolve_albums_dir(self.base_dir)
        )
        self._safety = safety_service

    @property
    def safety(self) -> ContentSafetyService:
        if self._safety is None:
            self._safety = get_content_safety_service()
        return self._safety

    def classify_album_folder(
        self,
        folder_name: str,
        albums: list[dict[str, Any]],
    ) -> SafetyVerdict:
        """Invoke ContentSafetyService.classify_album_folder with its real 2-arg signature (FOR-01)."""
        return self.safety.classify_album_folder(folder_name, albums)

    def _load_album_manifests_readonly(self) -> list[dict[str, Any]]:
        """Read album JSON manifests under `self.albums_dir` without modifying disk."""
        if not self.albums_dir.is_dir():
            return []

        manifests: list[dict[str, Any]] = []
        root_resolved = self.albums_dir.resolve()
        for entry in sorted(self.albums_dir.glob("*.json")):
            try:
                if entry.is_symlink():
                    continue
                resolved = entry.resolve(strict=True)
                if not resolved.is_relative_to(root_resolved):
                    continue
                raw = json.loads(resolved.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    raw.setdefault("session_id", entry.stem)
                    raw.setdefault("folder", "Geral")
                    manifests.append(raw)
            except Exception as exc:
                logger.debug("Skipping unreadable album manifest %s: %s", entry.name, exc)
        return manifests

    def list_albums(
        self,
        *,
        folder: str | None = None,
        query: str | None = None,
    ) -> list[dict[str, Any]]:
        """List albums read-only, enforcing Safe Mode via classify_album_folder(folder_name, albums)."""
        all_albums = self._load_album_manifests_readonly()
        if not all_albums:
            return []

        by_folder: dict[str, list[dict[str, Any]]] = {}
        for album in all_albums:
            fname = str(album.get("folder") or "Geral").strip() or "Geral"
            by_folder.setdefault(fname, []).append(album)

        safe_mode_on = self.safety.is_enabled()
        folder_filter = (folder or "").strip().casefold()
        q_filter = (query or "").strip().casefold()

        folder_verdicts: dict[str, SafetyVerdict] = {}
        for fname, folder_albums in by_folder.items():
            # FOR-01: pass both folder_name and albums list
            folder_verdicts[fname] = self.classify_album_folder(fname, folder_albums)

        results: list[dict[str, Any]] = []
        for album in all_albums:
            fname = str(album.get("folder") or "Geral").strip() or "Geral"
            if folder_filter and fname.casefold() != folder_filter:
                continue

            title = str(album.get("title") or album.get("session_id") or "").strip()
            if q_filter and q_filter not in title.casefold() and q_filter not in fname.casefold():
                continue

            folder_verdict = folder_verdicts[fname]
            album_verdict = self.safety.classify_album(album)
            is_restricted = bool(folder_verdict.is_nsfw or album_verdict.is_nsfw)

            if safe_mode_on and is_restricted:
                continue

            images = album.get("images") if isinstance(album.get("images"), list) else []
            requires_local_download = any(
                isinstance(img, dict) and not img.get("local_path") and bool(img.get("url"))
                for img in images
            )

            results.append(
                {
                    "sessionId": str(album.get("session_id") or ""),
                    "title": title,
                    "folder": fname,
                    "imageCount": len(images),
                    "isRestricted": is_restricted,
                    "requiresLocalDownload": requires_local_download,
                }
            )
        return results

    def resolve_album_file(self, rel_path: str) -> Path:
        """Resolve a local file strictly within `self.albums_dir` (read-only, no traversal/symlinks)."""
        if not rel_path or not isinstance(rel_path, str):
            raise ValueError("rel_path must be a non-empty string")
        if "\x00" in rel_path or ".." in Path(rel_path).parts:
            raise ValueError("Invalid album relative path")

        root_resolved = self.albums_dir.resolve()
        candidate = self.albums_dir / rel_path
        if candidate.is_symlink():
            raise PermissionError("Symlinks are not allowed in StudioMediaBridge")
        resolved = candidate.resolve(strict=True)
        if not resolved.is_relative_to(root_resolved):
            raise PermissionError("Path escapes albums_dir")
        if not resolved.is_file():
            raise FileNotFoundError(f"Album file not found: {rel_path}")
        return resolved
