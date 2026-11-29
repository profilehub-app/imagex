"""Windows native OS-level filesystem attribute hiding for Safe Mode.

Applies and restores Win32 HIDDEN / SYSTEM / NOT_CONTENT_INDEXED attributes in place
via kernel32 ctypes calls (zero subprocesses, zero path breakage) and guards managed
writes against Windows PermissionError when overwriting hidden/system files.
On non-Windows platforms, all attribute operations act as clean no-ops.
"""
from __future__ import annotations

import ctypes
from pathlib import Path
import sys
import threading
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from .content_safety_service import ContentSafetyService

FILE_ATTRIBUTE_HIDDEN = 0x02
FILE_ATTRIBUTE_SYSTEM = 0x04
FILE_ATTRIBUTE_NOT_CONTENT_INDEXED = 0x2000
_INVALID_FILE_ATTRIBUTES = 0xFFFFFFFF

_ATTR_LOCK = threading.RLock()

if sys.platform == "win32":
    from ctypes import wintypes

    _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    _GetFileAttributesW = _kernel32.GetFileAttributesW
    _GetFileAttributesW.argtypes = [wintypes.LPCWSTR]
    _GetFileAttributesW.restype = wintypes.DWORD
    _SetFileAttributesW = _kernel32.SetFileAttributesW
    _SetFileAttributesW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD]
    _SetFileAttributesW.restype = wintypes.BOOL
else:
    _GetFileAttributesW = None
    _SetFileAttributesW = None


def is_os_hiding_supported() -> bool:
    return sys.platform == "win32"


def get_win_attributes(path: str | Path) -> int | None:
    if not is_os_hiding_supported() or _GetFileAttributesW is None:
        return None
    attrs = int(_GetFileAttributesW(str(path)))
    if attrs == _INVALID_FILE_ATTRIBUTES:
        return None
    return attrs


def _set_win_attributes(path: str | Path, attrs: int) -> bool:
    if not is_os_hiding_supported() or _SetFileAttributesW is None:
        return False
    return bool(_SetFileAttributesW(str(path), int(attrs)))


def _target_bits_for_mode(mode: str) -> int:
    if mode == "hidden_and_system":
        return FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM | FILE_ATTRIBUTE_NOT_CONTENT_INDEXED
    if mode == "hidden_only":
        return FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_NOT_CONTENT_INDEXED
    return 0


def apply_os_hide(path: str | Path, mode: str) -> int:
    """Apply configured OS attributes to `path`; return only newly added attribute bits."""
    target_bits = _target_bits_for_mode(mode)
    if not target_bits or not is_os_hiding_supported():
        return 0
    with _ATTR_LOCK:
        cur = get_win_attributes(path)
        if cur is None:
            return 0
        added = target_bits & ~cur
        if added:
            if not _set_win_attributes(path, cur | target_bits):
                return 0
        return added


def apply_os_unhide(path: str | Path, added_bits: int) -> bool:
    """Clear only `added_bits` previously recorded for `path`."""
    if not is_os_hiding_supported():
        return False
    bits = int(added_bits or 0)
    if bits <= 0:
        return True
    with _ATTR_LOCK:
        cur = get_win_attributes(path)
        if cur is None:
            return False
        new_attrs = cur & ~bits
        if new_attrs == cur:
            return True
        return _set_win_attributes(path, new_attrs)


def clear_os_hidden_before_write(path: str | Path) -> int:
    """Strip HIDDEN | SYSTEM before overwriting, replacing, or deleting a file on Windows."""
    if not is_os_hiding_supported():
        return 0
    with _ATTR_LOCK:
        cur = get_win_attributes(path)
        if cur is None:
            return 0
        strip = cur & (FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM)
        if not strip:
            return 0
        _set_win_attributes(path, cur & ~strip)
        return strip


def _collect_nsfw_disk_targets(
    service: ContentSafetyService,
    *,
    data_dir: Path,
    config_dir: Path,
    albums: list[dict[str, Any]],
    videos: list[dict[str, Any]],
    trash_items: list[dict[str, Any]],
    favorite_profiles: list[dict[str, Any]],
    creator_folder_map: dict[str, str],
) -> set[Path]:
    targets: set[Path] = set()

    def _add_path_and_children(p: Path) -> None:
        if not p.exists():
            return
        targets.add(p)
        if p.is_dir():
            try:
                for child in p.rglob("*"):
                    targets.add(child)
            except OSError:
                pass

    videos_dir = data_dir / "videos"
    thumbs_dir = videos_dir / ".thumbnails"

    # 1. Video folders (scan physical subdirectories AND metadata)
    if videos_dir.is_dir():
        try:
            for sub in videos_dir.iterdir():
                if not sub.is_dir() or sub.name.startswith(".") or sub.name == "__pycache__":
                    continue
                v_folder = service.classify_video_folder(
                    sub.name,
                    videos,
                    creator_folder_map=creator_folder_map,
                    favorite_profiles=favorite_profiles,
                )
                if v_folder.is_nsfw:
                    _add_path_and_children(sub)
        except OSError:
            pass

    # 2. Individual NSFW videos (including inside mixed folders) and thumbnails
    for vid in videos or []:
        if not isinstance(vid, dict):
            continue
        if not service.classify_video(vid, creator_folder_map=creator_folder_map).is_nsfw:
            continue
        full_p = vid.get("full_path")
        rel_p = str(vid.get("rel_path") or "").replace("\\", "/")
        cand = Path(full_p) if full_p else (videos_dir / rel_p if rel_p else None)
        if cand is not None and cand.exists():
            targets.add(cand)
        vid_id = str(vid.get("id") or "").strip()
        if vid_id and thumbs_dir.is_dir():
            for ext in (".jpg", ".jpeg", ".png", ".webp"):
                tp = thumbs_dir / f"{vid_id}{ext}"
                if tp.exists():
                    targets.add(tp)

    # 3. NSFW albums JSON + local album media directories
    albums_dir = data_dir / "albums"
    for alb in albums or []:
        if not isinstance(alb, dict):
            continue
        if not service.classify_album(alb).is_nsfw:
            continue
        sid = str(alb.get("session_id") or alb.get("album_id") or "").strip()
        if not sid:
            continue
        alb_json = albums_dir / f"{sid}.json"
        if alb_json.exists():
            targets.add(alb_json)
        alb_media_dir = albums_dir / sid
        if alb_media_dir.exists():
            _add_path_and_children(alb_media_dir)

    # 4. NSFW trash items (trashed video files, trashed album files/dirs, thumbnails)
    trash_videos_dir = data_dir / "trash" / "videos"
    trash_albums_dir = data_dir / "trash" / "albums"
    for entry in trash_items or []:
        if not isinstance(entry, dict):
            continue
        if not service.classify_trash_item(entry, trash_albums_dir=trash_albums_dir).is_nsfw:
            continue
        meta = entry.get("metadata") if isinstance(entry.get("metadata"), dict) else {}
        item_type = str(entry.get("type") or "").strip().lower()
        if item_type == "video":
            tf = str(meta.get("trash_filename") or "").strip()
            if tf:
                vp = trash_videos_dir / tf
                if vp.exists():
                    targets.add(vp)
            orig_id = str(meta.get("original_video_id") or "").strip()
            if orig_id and thumbs_dir.is_dir():
                for ext in (".jpg", ".jpeg", ".png", ".webp"):
                    tp = thumbs_dir / f"{orig_id}{ext}"
                    if tp.exists():
                        targets.add(tp)
        elif item_type == "album":
            sid = str(meta.get("session_id") or "").strip()
            if sid:
                ap = trash_albums_dir / f"{sid}.json"
                if ap.exists():
                    targets.add(ap)
                adir = trash_albums_dir / sid
                if adir.exists():
                    _add_path_and_children(adir)

    # 5. Media cache directories (O(1) directory-level hide)
    for cache_sub in ("images", "muxed_videos", "animations"):
        cpath = data_dir / "cache" / cache_sub
        if cpath.exists():
            targets.add(cpath)

    # 6. Learned domain knowledge files whose domain is classified NSFW
    kdir = data_dir / "knowledge"
    if kdir.is_dir():
        try:
            for kfile in kdir.iterdir():
                if not kfile.is_file():
                    continue
                domain_guess = kfile.stem
                if domain_guess and "." in domain_guess:
                    if service.classify_url(f"https://{domain_guess}/").is_nsfw:
                        targets.add(kfile)
        except OSError:
            pass

    # 7. Local connector configs (never expose adult domains in Explorer)
    for cfg_name in ("connectors.local.json", "connectors.adapters.local.json"):
        cfg_file = config_dir / cfg_name
        if cfg_file.exists():
            targets.add(cfg_file)

    return targets


def reconcile_os_hidden_files(
    service: ContentSafetyService,
    *,
    data_dir: Path,
    config_dir: Path,
    albums: list[dict[str, Any]],
    videos: list[dict[str, Any]],
    trash_items: list[dict[str, Any]],
    favorite_profiles: list[dict[str, Any]],
    creator_folder_map: dict[str, str],
) -> dict[str, int]:
    """Reconcile Windows filesystem attributes for NSFW data in place."""
    if not is_os_hiding_supported():
        return {"hidden": 0, "unhidden": 0, "supported": 0}

    with _ATTR_LOCK:
        prev_hidden = service.get_os_hidden_paths()
        mode = service.get_policies().os_file_hiding_mode
        enabled = service.is_enabled()

        desired_paths: set[Path] = set()
        if enabled and mode != "off":
            desired_paths = _collect_nsfw_disk_targets(
                service,
                data_dir=Path(data_dir),
                config_dir=Path(config_dir),
                albums=albums,
                videos=videos,
                trash_items=trash_items,
                favorite_profiles=favorite_profiles,
                creator_folder_map=creator_folder_map,
            )

        desired_keys = {str(p.resolve()): p for p in desired_paths}
        new_hidden: dict[str, int] = {}
        unhidden_count = 0
        hidden_count = 0
        target_bits = _target_bits_for_mode(mode)

        # Unhide any path no longer desired (or if target mode bits shrank, e.g. system bit removed)
        for path_str, old_bits in prev_hidden.items():
            if path_str not in desired_keys:
                if apply_os_unhide(path_str, old_bits):
                    unhidden_count += 1
            elif target_bits and (old_bits & ~target_bits):
                # Mode changed from hidden_and_system -> hidden_only: clear old bits before re-applying
                apply_os_unhide(path_str, old_bits & ~target_bits)
                kept = old_bits & target_bits
                if kept:
                    new_hidden[path_str] = kept

        if enabled and mode != "off":
            for path_str, p_obj in desired_keys.items():
                newly_added = apply_os_hide(p_obj, mode)
                prior = new_hidden.get(path_str, prev_hidden.get(path_str, 0) & target_bits)
                combined = prior | newly_added
                if combined > 0:
                    new_hidden[path_str] = combined
                    hidden_count += 1

        service.set_os_hidden_paths(new_hidden)
        return {"hidden": hidden_count, "unhidden": unhidden_count, "supported": 1}
