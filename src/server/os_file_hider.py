"""Cross-platform OS-level filesystem hiding for Safe Mode.

Supports Windows (Win32 HIDDEN / SYSTEM / NOT_CONTENT_INDEXED attributes), Linux
(freedesktop `.hidden` directory manifests + `.nomedia` media-indexer markers +
optional reversible dotfile hiding), and Android (`.nomedia` MediaStore markers +
reversible dotfile hiding for file managers). Only iOS and unknown platforms act
as no-ops.

Every state transition is stored cleanly in `osHiddenPaths` keyed by the canonical
(un-prefixed) path with bitmask flags so writes, moves, and unlocks remain lossless.
"""
from __future__ import annotations

import ctypes
import os
from pathlib import Path
import sys
import threading
from typing import TYPE_CHECKING, Any

from .connector_registry import use_connector_bundle

if TYPE_CHECKING:
    from .content_safety_service import ContentSafetyService

FILE_ATTRIBUTE_HIDDEN = 0x02
FILE_ATTRIBUTE_SYSTEM = 0x04
FILE_ATTRIBUTE_NOT_CONTENT_INDEXED = 0x2000
_INVALID_FILE_ATTRIBUTES = 0xFFFFFFFF

# POSIX bitmask flags stored inside osHiddenPaths alongside Win32 bits
POSIX_BIT_HIDDEN_LIST = 0x10000
POSIX_BIT_NOMEDIA = 0x20000
POSIX_BIT_DOT_PREFIX = 0x40000

# Strict leaf lock: protects ONLY low-level OS filesystem attribute/rename
# mutations. MUST NEVER be held while calling into ContentSafetyService or
# acquiring any other lock.
_ATTR_LOCK = threading.RLock()
# Normalized canonical path keys cleared by clear_os_hidden_before_write() so
# the next Windows reconcile re-applies hiding even if the path is already in
# prev_hidden. Protected strictly by _ATTR_LOCK.
_CLEARED_PATHS: set[str] = set()
# Outer lock serializing full reconcile_os_hidden_files runs without blocking
# concurrent ContentSafetyService._save() -> clear_os_hidden_before_write().
_RECONCILE_LOCK = threading.RLock()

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


def get_os_platform_kind() -> str:
    """Detect runtime OS platform for OS-level file hiding ('windows'|'linux'|'android'|'ios'|'macos'|'unknown')."""
    if sys.platform == "win32":
        return "windows"
    if sys.platform == "ios":
        return "ios"
    if (
        sys.platform == "android"
        or hasattr(sys, "getandroidapilevel")
        or bool(os.environ.get("ANDROID_ROOT") or os.environ.get("ANDROID_DATA"))
        or "com.termux" in os.environ.get("PREFIX", "")
        or (sys.platform.startswith("linux") and os.path.exists("/system/build.prop"))
    ):
        return "android"
    if sys.platform.startswith("linux"):
        return "linux"
    if sys.platform == "darwin":
        return "macos"
    return "unknown"


def is_os_hiding_supported() -> bool:
    """Return True on Windows, Linux, and Android; iOS remains excluded."""
    return get_os_platform_kind() in ("windows", "linux", "android")


def get_win_attributes(path: str | Path) -> int | None:
    if get_os_platform_kind() != "windows" or _GetFileAttributesW is None:
        return None
    attrs = int(_GetFileAttributesW(str(path)))
    if attrs == _INVALID_FILE_ATTRIBUTES:
        return None
    return attrs


def _set_win_attributes(path: str | Path, attrs: int) -> bool:
    if get_os_platform_kind() != "windows" or _SetFileAttributesW is None:
        return False
    return bool(_SetFileAttributesW(str(path), int(attrs)))


def _win_target_bits_for_mode(mode: str) -> int:
    if mode == "hidden_and_system":
        return FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM | FILE_ATTRIBUTE_NOT_CONTENT_INDEXED
    if mode == "hidden_only":
        return FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_NOT_CONTENT_INDEXED
    return 0


def _win_bits_satisfy_mode(stored_bits: int, mode: str) -> bool:
    target_bits = _win_target_bits_for_mode(mode)
    if not target_bits:
        return False
    return (int(stored_bits) & target_bits) == target_bits


def _build_root_normalizers(
    data_dir: Path,
    config_dir: Path,
    videos_dir: Path | None = None,
) -> tuple[tuple[str, str], ...]:
    """Resolve root dirs once and return `(prefix, resolved_prefix)` pairs for fast child key building."""
    raw_roots = [Path(data_dir), Path(config_dir)]
    raw_videos = Path(videos_dir) if videos_dir is not None else (Path(data_dir) / "videos")
    raw_roots.append(raw_videos)
    pairs: list[tuple[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for root in raw_roots:
        resolved = str(root.resolve())
        norm_raw = os.path.normpath(str(root))
        for src in (norm_raw, resolved):
            key = (src, resolved)
            if key not in seen:
                seen.add(key)
                pairs.append(key)
    # Longest prefix first so videos_dir matches before data_dir when nested
    pairs.sort(key=lambda kv: len(kv[0]), reverse=True)
    return tuple(pairs)


def _fast_resolved_key(p: Path, root_pairs: tuple[tuple[str, str], ...]) -> str:
    norm = os.path.normpath(str(p))
    norm_cmp = norm.casefold() if os.name == "nt" else norm
    sep = os.sep
    for src, resolved in root_pairs:
        src_cmp = src.casefold() if os.name == "nt" else src
        if norm_cmp == src_cmp:
            return resolved
        prefix_cmp = src_cmp if src_cmp.endswith(sep) else (src_cmp + sep)
        if norm_cmp.startswith(prefix_cmp):
            rel = norm[len(src):].lstrip(sep)
            return os.path.join(resolved, rel) if rel else resolved
    return str(p.resolve())


def resolve_existing_os_path(path: str | Path) -> Path:
    """Return `path` if present on disk, or its reversible `.`-prefixed hidden counterpart."""
    p = Path(path)
    if p.exists():
        return p
    if p.name and not p.name.startswith("."):
        dot_leaf = p.with_name("." + p.name)
        if dot_leaf.exists():
            return dot_leaf
    # Also check one parent segment dot-prefixed (e.g., CreatorNSFW/clip.mp4 -> .CreatorNSFW/clip.mp4)
    parent = p.parent
    if parent != p and parent.name and not parent.name.startswith("."):
        dot_parent_leaf = parent.with_name("." + parent.name) / p.name
        if dot_parent_leaf.exists():
            return dot_parent_leaf
        if p.name and not p.name.startswith("."):
            both_dotted = parent.with_name("." + parent.name) / ("." + p.name)
            if both_dotted.exists():
                return both_dotted
    return p


def _add_to_hidden_manifest(parent_dir: Path, entry_name: str) -> int:
    if not parent_dir.is_dir() or not entry_name:
        return 0
    manifest = parent_dir / ".hidden"
    try:
        existing_lines = (
            manifest.read_text(encoding="utf-8").splitlines() if manifest.is_file() else []
        )
    except OSError:
        existing_lines = []
    if entry_name in existing_lines:
        return POSIX_BIT_HIDDEN_LIST
    updated = [*existing_lines, entry_name]
    try:
        manifest.write_text("\n".join(updated) + "\n", encoding="utf-8")
        return POSIX_BIT_HIDDEN_LIST
    except OSError:
        return 0


def _remove_from_hidden_manifest(parent_dir: Path, entry_name: str) -> bool:
    manifest = parent_dir / ".hidden"
    if not manifest.is_file():
        return False
    try:
        lines = manifest.read_text(encoding="utf-8").splitlines()
    except OSError:
        return False
    if entry_name not in lines:
        return True
    remaining = [line for line in lines if line != entry_name and line.strip() != ""]
    try:
        if remaining:
            manifest.write_text("\n".join(remaining) + "\n", encoding="utf-8")
        else:
            manifest.unlink()
        return True
    except OSError:
        return False


def _ensure_nomedia_marker(target_dir: Path) -> tuple[int, bool]:
    """Create `.nomedia` in `target_dir`. Returns (POSIX_BIT_NOMEDIA or 0, created_new)."""
    if not target_dir.is_dir():
        return 0, False
    marker = target_dir / ".nomedia"
    if marker.exists():
        return 0, False
    try:
        marker.write_text("", encoding="utf-8")
        return POSIX_BIT_NOMEDIA, True
    except OSError:
        return 0, False


def _remove_nomedia_marker(target_dir: Path) -> bool:
    marker = target_dir / ".nomedia"
    if not marker.exists():
        return True
    try:
        marker.unlink()
        return True
    except OSError:
        return False


def _apply_dot_prefix(canonical: Path) -> int:
    if not canonical.name or canonical.name.startswith("."):
        return 0
    dot_path = canonical.with_name("." + canonical.name)
    if dot_path.exists() and not canonical.exists():
        return POSIX_BIT_DOT_PREFIX
    if canonical.exists() and not dot_path.exists():
        try:
            canonical.rename(dot_path)
            return POSIX_BIT_DOT_PREFIX
        except OSError:
            return 0
    return 0


def _remove_dot_prefix(canonical: Path) -> bool:
    if not canonical.name or canonical.name.startswith("."):
        return False
    dot_path = canonical.with_name("." + canonical.name)
    if not dot_path.exists():
        return canonical.exists()
    if canonical.exists():
        return False  # Never overwrite conflicting visible file
    try:
        dot_path.rename(canonical)
        return True
    except OSError:
        return False


def apply_os_hide(path: str | Path, mode: str) -> int:
    """Apply configured OS attributes/mechanisms to `path`; return bitmask of applied changes."""
    platform_kind = get_os_platform_kind()
    if platform_kind == "windows":
        target_bits = _win_target_bits_for_mode(mode)
        if not target_bits:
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

    if platform_kind in ("linux", "android") and mode != "off":
        p = Path(path)
        applied = 0
        with _ATTR_LOCK:
            cur_p = resolve_existing_os_path(p)
            if cur_p.is_dir():
                nomedia_bit, _ = _ensure_nomedia_marker(cur_p)
                applied |= nomedia_bit
            if platform_kind == "linux":
                applied |= _add_to_hidden_manifest(p.parent, p.name)
            if mode == "hidden_and_system" or (platform_kind == "android" and cur_p.is_file()):
                applied |= _apply_dot_prefix(p)
        return applied

    return 0


def apply_os_unhide(path: str | Path, added_bits: int) -> bool:
    """Restore only the OS hiding mechanisms recorded in `added_bits` for `path`."""
    platform_kind = get_os_platform_kind()
    bits = int(added_bits or 0)
    if bits <= 0:
        return True

    if platform_kind == "windows":
        with _ATTR_LOCK:
            cur = get_win_attributes(path)
            if cur is None:
                return False
            new_attrs = cur & ~bits
            if new_attrs == cur:
                return True
            return _set_win_attributes(path, new_attrs)

    if platform_kind in ("linux", "android"):
        p = Path(path)
        ok = True
        with _ATTR_LOCK:
            if bits & POSIX_BIT_DOT_PREFIX:
                ok = _remove_dot_prefix(p) and ok
            if bits & POSIX_BIT_NOMEDIA:
                dir_target = resolve_existing_os_path(p)
                if dir_target.is_dir():
                    ok = _remove_nomedia_marker(dir_target) and ok
            if bits & POSIX_BIT_HIDDEN_LIST:
                _remove_from_hidden_manifest(p.parent, p.name)
        return ok

    return False


def clear_os_hidden_before_write(path: str | Path) -> int:
    """Prepare a possibly hidden path on Windows/Linux/Android before overwriting or moving it."""
    platform_kind = get_os_platform_kind()
    if platform_kind == "windows":
        with _ATTR_LOCK:
            cur = get_win_attributes(path)
            if cur is None:
                return 0
            strip = cur & (FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM)
            if not strip:
                return 0
            _set_win_attributes(path, cur & ~strip)
            try:
                _CLEARED_PATHS.add(str(Path(path).resolve()))
            except OSError:
                _CLEARED_PATHS.add(os.path.normpath(str(path)))
            return strip

    if platform_kind in ("linux", "android"):
        p = Path(path)
        cleared = 0
        with _ATTR_LOCK:
            if p.name and not p.name.startswith("."):
                dot_leaf = p.with_name("." + p.name)
                if dot_leaf.exists() and not p.exists():
                    try:
                        dot_leaf.rename(p)
                        cleared |= POSIX_BIT_DOT_PREFIX
                    except OSError:
                        pass
            if _remove_from_hidden_manifest(p.parent, p.name):
                cleared |= POSIX_BIT_HIDDEN_LIST
            if cleared:
                try:
                    _CLEARED_PATHS.add(str(p.resolve()))
                except OSError:
                    _CLEARED_PATHS.add(os.path.normpath(str(p)))
        return cleared

    return 0


def _collect_nsfw_disk_targets(
    service: ContentSafetyService,
    *,
    data_dir: Path,
    config_dir: Path,
    videos_dir: Path | None = None,
    albums: list[dict[str, Any]],
    videos: list[dict[str, Any]],
    trash_items: list[dict[str, Any]],
    favorite_profiles: list[dict[str, Any]],
    creator_folder_map: dict[str, str],
) -> tuple[set[Path], set[Path], set[Path]]:
    """Return `(all_targets, keep_canonical_name_targets, nomedia_dir_targets)` with canonical Paths."""
    targets: set[Path] = set()
    keep_canonical_name: set[Path] = set()
    nomedia_dirs: set[Path] = set()

    def _add_path_and_children(canon_dir: Path, *, allow_dotprefix_dir: bool = True) -> None:
        actual = resolve_existing_os_path(canon_dir)
        if not actual.exists():
            return
        targets.add(canon_dir)
        if not allow_dotprefix_dir:
            keep_canonical_name.add(canon_dir)
        if actual.is_dir():
            nomedia_dirs.add(canon_dir)
            try:
                for child in actual.rglob("*"):
                    if child.name in (".nomedia", ".hidden"):
                        continue
                    rel = child.relative_to(actual)
                    canon_child = canon_dir / rel
                    targets.add(canon_child)
                    if not allow_dotprefix_dir:
                        keep_canonical_name.add(canon_child)
                    if child.is_dir():
                        nomedia_dirs.add(canon_child)
            except OSError:
                pass

    videos_dir = Path(videos_dir) if videos_dir is not None else (data_dir / "videos")
    thumbs_dir = videos_dir / ".thumbnails"
    nsfw_creators = service.build_nsfw_creator_folder_set(favorite_profiles)
    nsfw_video_folders = service.find_nsfw_dedicated_folders(
        videos,
        kind="video",
        creator_folder_map=creator_folder_map,
        nsfw_creator_folders=nsfw_creators,
    )
    nsfw_album_folders = service.find_nsfw_dedicated_folders(
        albums,
        kind="album",
        nsfw_creator_folders=nsfw_creators,
    )

    # 1. Video folders (group videos by folder once in O(V), then scan canonical & dot-prefixed subfolders)
    videos_by_folder: dict[str, list[dict[str, Any]]] = {}
    for vid in videos or []:
        if isinstance(vid, dict):
            fk = str(vid.get("folder") or "Extraídos").strip().casefold()
            videos_by_folder.setdefault(fk, []).append(vid)

    if videos_dir.is_dir():
        try:
            for sub in videos_dir.iterdir():
                if not sub.is_dir() or sub.name in (".thumbnails", "__pycache__"):
                    continue
                canon_name = sub.name[1:] if sub.name.startswith(".") else sub.name
                v_folder = service.classify_video_folder(
                    canon_name,
                    videos_by_folder.get(canon_name.strip().casefold(), []),
                    creator_folder_map=creator_folder_map,
                    favorite_profiles=favorite_profiles,
                    nsfw_creator_folders=nsfw_creators,
                )
                if v_folder.is_nsfw:
                    _add_path_and_children(videos_dir / canon_name)
        except OSError:
            pass

    if thumbs_dir.is_dir():
        nomedia_dirs.add(thumbs_dir)

    # 2. Individual NSFW videos (including inside mixed folders) and thumbnails
    for vid in videos or []:
        if not isinstance(vid, dict):
            continue
        if not service.classify_video(
            vid,
            creator_folder_map=creator_folder_map,
            nsfw_creator_folders=nsfw_creators,
            nsfw_dedicated_folders=nsfw_video_folders,
        ).is_nsfw:
            continue
        full_p = vid.get("full_path")
        rel_p = str(vid.get("rel_path") or "").replace("\\", "/")
        canon_vid = (videos_dir / rel_p) if rel_p else (Path(full_p) if full_p else None)
        if canon_vid is not None:
            # Normalize any previously dot-prefixed rel segment back to canonical path
            if rel_p:
                parts = [part[1:] if part.startswith(".") and part != ".thumbnails" else part for part in rel_p.split("/")]
                canon_vid = videos_dir.joinpath(*parts)
            if resolve_existing_os_path(canon_vid).exists():
                targets.add(canon_vid)
        vid_id = str(vid.get("id") or "").strip()
        if vid_id and thumbs_dir.is_dir():
            for ext in (".jpg", ".jpeg", ".png", ".webp"):
                tp = thumbs_dir / f"{vid_id}{ext}"
                if resolve_existing_os_path(tp).exists():
                    targets.add(tp)

    # 3. NSFW albums JSON + local album media directories
    albums_dir = data_dir / "albums"
    for alb in albums or []:
        if not isinstance(alb, dict):
            continue
        if not service.classify_album(
            alb,
            nsfw_creator_folders=nsfw_creators,
            nsfw_dedicated_folders=nsfw_album_folders,
        ).is_nsfw:
            continue
        sid = str(alb.get("session_id") or alb.get("album_id") or "").strip()
        if not sid:
            continue
        alb_json = albums_dir / f"{sid}.json"
        if resolve_existing_os_path(alb_json).exists():
            targets.add(alb_json)
        alb_media_dir = albums_dir / sid
        if resolve_existing_os_path(alb_media_dir).exists():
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
                if resolve_existing_os_path(vp).exists():
                    targets.add(vp)
            orig_id = str(meta.get("original_video_id") or "").strip()
            if orig_id and thumbs_dir.is_dir():
                for ext in (".jpg", ".jpeg", ".png", ".webp"):
                    tp = thumbs_dir / f"{orig_id}{ext}"
                    if resolve_existing_os_path(tp).exists():
                        targets.add(tp)
        elif item_type == "album":
            sid = str(meta.get("session_id") or "").strip()
            if sid:
                ap = trash_albums_dir / f"{sid}.json"
                if resolve_existing_os_path(ap).exists():
                    targets.add(ap)
                adir = trash_albums_dir / sid
                if resolve_existing_os_path(adir).exists():
                    _add_path_and_children(adir)

    # 5. Media cache directories (keep canonical directory names so SFW caching keeps working)
    for cache_sub in ("images", "muxed_videos", "animations"):
        cpath = data_dir / "cache" / cache_sub
        if cpath.exists():
            targets.add(cpath)
            keep_canonical_name.add(cpath)
            nomedia_dirs.add(cpath)

    # 6. Learned domain knowledge files whose domain is classified NSFW
    kdir = data_dir / "knowledge"
    if kdir.is_dir():
        try:
            for kfile in kdir.iterdir():
                if not kfile.is_file() or kfile.name in (".hidden", ".nomedia"):
                    continue
                canon_kname = kfile.name[1:] if kfile.name.startswith(".") else kfile.name
                domain_guess = Path(canon_kname).stem
                if domain_guess and "." in domain_guess:
                    if service.classify_url(f"https://{domain_guess}/").is_nsfw:
                        targets.add(kdir / canon_kname)
        except OSError:
            pass

    # 7. Local connector configs (keep canonical filenames so connector_registry stays active when locked)
    for cfg_name in ("connectors.local.json", "connectors.adapters.local.json"):
        cfg_file = config_dir / cfg_name
        if cfg_file.exists():
            targets.add(cfg_file)
            keep_canonical_name.add(cfg_file)

    return targets, keep_canonical_name, nomedia_dirs


def _posix_desired_bits_for_path(
    p: Path,
    *,
    platform_kind: str,
    mode: str,
    is_dir: bool,
    keep_canonical: bool,
    has_dotprefix_ancestor: bool,
    wants_nomedia: bool,
) -> int:
    bits = 0
    if platform_kind == "linux":
        bits |= POSIX_BIT_HIDDEN_LIST
    if wants_nomedia and is_dir:
        bits |= POSIX_BIT_NOMEDIA
    if not keep_canonical and not has_dotprefix_ancestor:
        if mode == "hidden_and_system":
            bits |= POSIX_BIT_DOT_PREFIX
        elif platform_kind == "android" and not is_dir and not wants_nomedia:
            # Mixed-folder individual files & Android unindexed items use reversible dotfile hiding
            bits |= POSIX_BIT_DOT_PREFIX
    return bits


def reconcile_os_hidden_files(
    service: ContentSafetyService,
    *,
    data_dir: Path,
    config_dir: Path,
    videos_dir: Path | None = None,
    albums: list[dict[str, Any]],
    videos: list[dict[str, Any]],
    trash_items: list[dict[str, Any]],
    favorite_profiles: list[dict[str, Any]],
    creator_folder_map: dict[str, str],
) -> dict[str, int]:
    """Reconcile OS-level hiding mechanisms across Windows, Linux, and Android in place."""
    if not is_os_hiding_supported():
        return {"hidden": 0, "unhidden": 0, "supported": 0}

    platform_kind = get_os_platform_kind()
    data_dir_path = Path(data_dir)
    config_dir_path = Path(config_dir)
    videos_dir_path = Path(videos_dir) if videos_dir is not None else (data_dir_path / "videos")
    root_pairs = _build_root_normalizers(data_dir_path, config_dir_path, videos_dir_path)

    with _RECONCILE_LOCK:
        prev_hidden = service.get_os_hidden_paths()
        mode = service.get_policies().os_file_hiding_mode
        enabled = service.is_enabled()
        with _ATTR_LOCK:
            cleared_paths = set(_CLEARED_PATHS)
            _CLEARED_PATHS.clear()

        desired_paths: set[Path] = set()
        keep_canonical_paths: set[Path] = set()
        nomedia_dirs: set[Path] = set()
        if enabled and mode != "off":
            with use_connector_bundle():
                desired_paths, keep_canonical_paths, nomedia_dirs = _collect_nsfw_disk_targets(
                    service,
                    data_dir=data_dir_path,
                    config_dir=config_dir_path,
                    videos_dir=videos_dir_path,
                    albums=albums,
                    videos=videos,
                    trash_items=trash_items,
                    favorite_profiles=favorite_profiles,
                    creator_folder_map=creator_folder_map,
                )

        # Include `.thumbnails` etc. when POSIX `.nomedia` is desired even if not hidden on Windows
        if platform_kind in ("linux", "android"):
            desired_paths = desired_paths | nomedia_dirs

        desired_keys = {_fast_resolved_key(p, root_pairs): p for p in desired_paths}
        keep_canonical_keys = {_fast_resolved_key(p, root_pairs) for p in keep_canonical_paths}
        nomedia_keys = {_fast_resolved_key(p, root_pairs) for p in nomedia_dirs}

        if platform_kind == "windows":
            new_hidden: dict[str, int] = {}
            unhidden_count = 0
            hidden_count = 0
            target_bits = _win_target_bits_for_mode(mode)

            for path_str, old_bits in prev_hidden.items():
                if path_str not in desired_keys:
                    if apply_os_unhide(path_str, old_bits):
                        unhidden_count += 1
                elif target_bits and (old_bits & ~target_bits):
                    apply_os_unhide(path_str, old_bits & ~target_bits)
                    kept = old_bits & target_bits
                    if kept:
                        new_hidden[path_str] = kept

            if enabled and mode != "off":
                for path_str, p_obj in desired_keys.items():
                    prev_bits = prev_hidden.get(path_str, 0)
                    if (
                        path_str in prev_hidden
                        and path_str not in cleared_paths
                        and _win_bits_satisfy_mode(prev_bits, mode)
                    ):
                        kept = new_hidden.get(path_str, prev_bits & target_bits)
                        if kept > 0:
                            new_hidden[path_str] = kept
                            hidden_count += 1
                        continue
                    newly_added = apply_os_hide(p_obj, mode)
                    prior = new_hidden.get(path_str, prev_bits & target_bits)
                    combined = prior | newly_added
                    if combined > 0:
                        new_hidden[path_str] = combined
                        hidden_count += 1

            service.set_os_hidden_paths(new_hidden)
            return {"hidden": hidden_count, "unhidden": unhidden_count, "supported": 1}

        # POSIX (Linux / Android): unhide shallowest paths first so dot-prefixed dirs unlock before children
        new_hidden = {}
        unhidden_count = 0
        hidden_count = 0

        # Compute desired POSIX bits per key (checking parent directories first for dotprefix inheritance)
        sorted_desired = sorted(desired_keys.items(), key=lambda kv: len(kv[1].parts))
        dotprefixed_dirs: set[Path] = set()
        desired_bits_map: dict[str, int] = {}

        if enabled and mode != "off":
            for path_str, p_obj in sorted_desired:
                actual = resolve_existing_os_path(p_obj)
                is_dir = actual.is_dir()
                has_dot_anc = any(anc in dotprefixed_dirs for anc in p_obj.parents)
                bits = _posix_desired_bits_for_path(
                    p_obj,
                    platform_kind=platform_kind,
                    mode=mode,
                    is_dir=is_dir,
                    keep_canonical=path_str in keep_canonical_keys or p_obj.name.startswith("."),
                    has_dotprefix_ancestor=has_dot_anc,
                    wants_nomedia=path_str in nomedia_keys,
                )
                desired_bits_map[path_str] = bits
                if is_dir and (bits & POSIX_BIT_DOT_PREFIX):
                    dotprefixed_dirs.add(p_obj)

        # Unhide obsolete paths or stripped bits (parents before children so children live inside restored dir)
        for path_str, old_bits in sorted(prev_hidden.items(), key=lambda kv: len(Path(kv[0]).parts)):
            want_bits = desired_bits_map.get(path_str, 0)
            drop_bits = old_bits & ~want_bits
            if path_str not in desired_keys:
                if apply_os_unhide(path_str, old_bits):
                    unhidden_count += 1
            else:
                if drop_bits:
                    apply_os_unhide(path_str, drop_bits)
                kept = old_bits & want_bits
                if kept:
                    new_hidden[path_str] = kept

        # Apply desired POSIX hiding mechanisms: children/markers BEFORE parent dir dot-prefix rename!
        if enabled and mode != "off":
            # Phase A: .hidden manifest and .nomedia inside target directories while canonical paths exist
            for path_str, p_obj in sorted_desired:
                want = desired_bits_map.get(path_str, 0)
                if not want:
                    continue
                prior = new_hidden.get(path_str, 0)
                actual = resolve_existing_os_path(p_obj)
                with _ATTR_LOCK:
                    if (want & POSIX_BIT_NOMEDIA) and actual.is_dir():
                        if not (prior & POSIX_BIT_NOMEDIA):
                            nbit, created_new = _ensure_nomedia_marker(actual)
                            if created_new:
                                prior |= nbit
                    if want & POSIX_BIT_HIDDEN_LIST:
                        # Only write .hidden if parent wasn't dot-prefixed away
                        if p_obj.parent.exists():
                            prior |= _add_to_hidden_manifest(p_obj.parent, p_obj.name)
                if prior:
                    new_hidden[path_str] = prior

            # Phase B: reversible dot-prefixing deepest-safe or topmost-only (directories without dot-ancestors)
            for path_str, p_obj in sorted(desired_keys.items(), key=lambda kv: len(kv[1].parts), reverse=True):
                want = desired_bits_map.get(path_str, 0)
                if not (want & POSIX_BIT_DOT_PREFIX):
                    continue
                prior = new_hidden.get(path_str, 0)
                with _ATTR_LOCK:
                    dot_bit = _apply_dot_prefix(p_obj)
                if dot_bit:
                    prior |= dot_bit
                    new_hidden[path_str] = prior

            hidden_count = sum(1 for v in new_hidden.values() if v > 0)

        service.set_os_hidden_paths(new_hidden)
        return {"hidden": hidden_count, "unhidden": unhidden_count, "supported": 1}


def reconcile_os_hidden_targets(
    service: ContentSafetyService,
    *,
    data_dir: Path,
    config_dir: Path,
    videos_dir: Path | None = None,
    entity_type: str,
    entity_ids: list[str],
    albums: list[dict[str, Any]] | None = None,
    videos: list[dict[str, Any]] | None = None,
    trash_items: list[dict[str, Any]] | None = None,
    favorite_profiles: list[dict[str, Any]] | None = None,
    creator_folder_map: dict[str, str] | None = None,
) -> dict[str, int]:
    """Surgically reconcile OS hiding for up to 50 video/album targets in generic unhidden folders.

    Aborts and escalates to full `reconcile_os_hidden_files(...)` if any target belongs to a
    dedicated folder (`not is_generic_folder(folder)`) or its parent directory is already hidden
    or dot-prefixed, or if the target batch exceeds the surgical safety limits.
    """
    if not is_os_hiding_supported():
        return {"hidden": 0, "unhidden": 0, "supported": 0, "escalated": 0}

    from .content_safety_service import is_generic_folder

    data_dir_path = Path(data_dir)
    config_dir_path = Path(config_dir)
    videos_dir_path = Path(videos_dir) if videos_dir is not None else (data_dir_path / "videos")
    clean_ids = [str(eid).strip() for eid in (entity_ids or []) if str(eid).strip()]

    def _escalate() -> dict[str, int]:
        res = reconcile_os_hidden_files(
            service,
            data_dir=data_dir_path,
            config_dir=config_dir_path,
            videos_dir=videos_dir_path,
            albums=list(albums or []),
            videos=list(videos or []),
            trash_items=list(trash_items or []),
            favorite_profiles=list(favorite_profiles or []),
            creator_folder_map=dict(creator_folder_map or {}),
        )
        return {**res, "escalated": 1}

    platform_kind = get_os_platform_kind()
    root_pairs = _build_root_normalizers(data_dir_path, config_dir_path, videos_dir_path)

    with _RECONCILE_LOCK:
        enabled = service.is_enabled()
        mode = service.get_policies().os_file_hiding_mode
        if not enabled or mode == "off":
            return {"hidden": 0, "unhidden": 0, "supported": 1, "escalated": 0}

        if entity_type not in ("videos", "albums") or not clean_ids or len(clean_ids) > 50:
            return _escalate()

        source_list = videos if entity_type == "videos" else albums
        if source_list is None:
            return _escalate()

        prev_hidden = service.get_os_hidden_paths()
        id_set = set(clean_ids)
        thumbs_dir = videos_dir_path / ".thumbnails"
        albums_dir = data_dir_path / "albums"
        videos_root_key = _fast_resolved_key(videos_dir_path, root_pairs)

        hide_targets: dict[str, Path] = {}
        unhide_keys: set[str] = set()
        nomedia_dirs: set[str] = set()

        with use_connector_bundle():
            if entity_type == "videos":
                by_id = {
                    str(v.get("id") or "").strip(): v
                    for v in source_list
                    if isinstance(v, dict) and str(v.get("id") or "").strip() in id_set
                }
                for vid_id in clean_ids:
                    vid = by_id.get(vid_id)
                    if vid is None:
                        continue
                    folder = str(vid.get("folder") or "").strip()
                    if folder and not is_generic_folder(folder):
                        return _escalate()

                    storage_loc = str(vid.get("storage_location") or "").strip().lower()
                    rel_p = str(vid.get("rel_path") or "").replace("\\", "/")
                    full_p = vid.get("full_path")
                    is_nsfw = service.classify_video(vid).is_nsfw

                    is_remote_stream = (storage_loc == "stream_url") or (
                        bool(rel_p) and Path(rel_p).name.startswith("remote_")
                    )
                    if not is_remote_stream:
                        canon_vid: Path | None = None
                        if rel_p:
                            parts = [
                                part[1:] if part.startswith(".") and part != ".thumbnails" else part
                                for part in rel_p.split("/")
                            ]
                            canon_vid = videos_dir_path.joinpath(*parts)
                        elif full_p:
                            canon_vid = Path(full_p)
                        if canon_vid is not None:
                            parent_dir = canon_vid.parent
                            parent_key = _fast_resolved_key(parent_dir, root_pairs)
                            parent_name = parent_dir.name
                            if parent_key in prev_hidden:
                                return _escalate()
                            if parent_name.startswith(".") and parent_name != ".thumbnails":
                                return _escalate()
                            if parent_key != videos_root_key and not is_generic_folder(parent_name):
                                return _escalate()
                            if resolve_existing_os_path(parent_dir).name.startswith(".") and parent_name != ".thumbnails":
                                return _escalate()
                            if resolve_existing_os_path(canon_vid).exists():
                                vkey = _fast_resolved_key(canon_vid, root_pairs)
                                if is_nsfw:
                                    hide_targets[vkey] = canon_vid
                                else:
                                    unhide_keys.add(vkey)

                    if thumbs_dir.is_dir():
                        for ext in (".jpg", ".jpeg", ".png", ".webp"):
                            tp = thumbs_dir / f"{vid_id}{ext}"
                            if resolve_existing_os_path(tp).exists():
                                tkey = _fast_resolved_key(tp, root_pairs)
                                if is_nsfw:
                                    hide_targets[tkey] = tp
                                else:
                                    unhide_keys.add(tkey)
            else:
                albums_root_key = _fast_resolved_key(albums_dir, root_pairs)
                if albums_root_key in prev_hidden or (albums_dir.name.startswith(".")):
                    return _escalate()
                by_id = {}
                for alb in source_list:
                    if not isinstance(alb, dict):
                        continue
                    sid = str(alb.get("session_id") or alb.get("album_id") or alb.get("id") or "").strip()
                    if sid in id_set:
                        by_id[sid] = alb
                for sid in clean_ids:
                    alb = by_id.get(sid)
                    if alb is None:
                        continue
                    folder = str(alb.get("folder") or "").strip()
                    if folder and not is_generic_folder(folder):
                        return _escalate()
                    is_nsfw = service.classify_album(alb).is_nsfw

                    alb_json = albums_dir / f"{sid}.json"
                    if resolve_existing_os_path(alb_json).exists():
                        jkey = _fast_resolved_key(alb_json, root_pairs)
                        if is_nsfw:
                            hide_targets[jkey] = alb_json
                        else:
                            unhide_keys.add(jkey)

                    alb_media_dir = albums_dir / sid
                    actual_dir = resolve_existing_os_path(alb_media_dir)
                    if actual_dir.exists():
                        dkey = _fast_resolved_key(alb_media_dir, root_pairs)
                        if is_nsfw:
                            hide_targets[dkey] = alb_media_dir
                            if actual_dir.is_dir():
                                nomedia_dirs.add(dkey)
                                try:
                                    for child in actual_dir.rglob("*"):
                                        if child.name in (".nomedia", ".hidden"):
                                            continue
                                        rel = child.relative_to(actual_dir)
                                        canon_child = alb_media_dir / rel
                                        ckey = _fast_resolved_key(canon_child, root_pairs)
                                        hide_targets[ckey] = canon_child
                                        if child.is_dir():
                                            nomedia_dirs.add(ckey)
                                except OSError:
                                    pass
                        else:
                            unhide_keys.add(dkey)
                            if actual_dir.is_dir():
                                try:
                                    for child in actual_dir.rglob("*"):
                                        if child.name in (".nomedia", ".hidden"):
                                            continue
                                        rel = child.relative_to(actual_dir)
                                        unhide_keys.add(_fast_resolved_key(alb_media_dir / rel, root_pairs))
                                except OSError:
                                    pass

        new_hidden = dict(prev_hidden)
        hidden_count = 0
        unhidden_count = 0

        if platform_kind == "windows":
            target_bits = _win_target_bits_for_mode(mode)
            for path_str in unhide_keys:
                old_bits = new_hidden.get(path_str)
                if old_bits and apply_os_unhide(path_str, old_bits):
                    new_hidden.pop(path_str, None)
                    unhidden_count += 1
            for path_str, p_obj in hide_targets.items():
                old_bits = new_hidden.get(path_str, 0)
                if old_bits and (old_bits & ~target_bits):
                    apply_os_unhide(path_str, old_bits & ~target_bits)
                    old_bits &= target_bits
                newly_added = apply_os_hide(p_obj, mode)
                combined = old_bits | newly_added
                if combined > 0:
                    new_hidden[path_str] = combined
                    hidden_count += 1
            if hide_targets:
                with _ATTR_LOCK:
                    _CLEARED_PATHS.difference_update(hide_targets.keys())
            service.set_os_hidden_paths(new_hidden)
            return {"hidden": hidden_count, "unhidden": unhidden_count, "supported": 1, "escalated": 0}

        # POSIX surgical update: unhide shallowest first, hide Phase A (.nomedia/.hidden) then Phase B (dot-prefix)
        for path_str in sorted(unhide_keys, key=lambda k: len(Path(k).parts)):
            old_bits = new_hidden.get(path_str)
            if old_bits and apply_os_unhide(path_str, old_bits):
                new_hidden.pop(path_str, None)
                unhidden_count += 1

        sorted_hide = sorted(hide_targets.items(), key=lambda kv: len(kv[1].parts))
        dotprefixed_dirs: set[Path] = set()
        desired_bits_map: dict[str, int] = {}
        for path_str, p_obj in sorted_hide:
            actual = resolve_existing_os_path(p_obj)
            is_dir = actual.is_dir()
            has_dot_anc = any(anc in dotprefixed_dirs for anc in p_obj.parents)
            bits = _posix_desired_bits_for_path(
                p_obj,
                platform_kind=platform_kind,
                mode=mode,
                is_dir=is_dir,
                keep_canonical=p_obj.name.startswith("."),
                has_dotprefix_ancestor=has_dot_anc,
                wants_nomedia=path_str in nomedia_dirs,
            )
            desired_bits_map[path_str] = bits
            if is_dir and (bits & POSIX_BIT_DOT_PREFIX):
                dotprefixed_dirs.add(p_obj)

        for path_str, p_obj in sorted_hide:
            want = desired_bits_map.get(path_str, 0)
            if not want:
                continue
            prior = new_hidden.get(path_str, 0)
            actual = resolve_existing_os_path(p_obj)
            with _ATTR_LOCK:
                if (want & POSIX_BIT_NOMEDIA) and actual.is_dir() and not (prior & POSIX_BIT_NOMEDIA):
                    nbit, created_new = _ensure_nomedia_marker(actual)
                    if created_new:
                        prior |= nbit
                if (want & POSIX_BIT_HIDDEN_LIST) and p_obj.parent.exists():
                    prior |= _add_to_hidden_manifest(p_obj.parent, p_obj.name)
            if prior:
                new_hidden[path_str] = prior

        for path_str, p_obj in sorted(hide_targets.items(), key=lambda kv: len(kv[1].parts), reverse=True):
            want = desired_bits_map.get(path_str, 0)
            if not (want & POSIX_BIT_DOT_PREFIX):
                continue
            prior = new_hidden.get(path_str, 0)
            with _ATTR_LOCK:
                dot_bit = _apply_dot_prefix(p_obj)
            if dot_bit:
                prior |= dot_bit
                new_hidden[path_str] = prior

        if hide_targets:
            with _ATTR_LOCK:
                _CLEARED_PATHS.difference_update(hide_targets.keys())
        hidden_count = sum(1 for k in hide_targets if new_hidden.get(k, 0) > 0)
        service.set_os_hidden_paths(new_hidden)
        return {"hidden": hidden_count, "unhidden": unhidden_count, "supported": 1, "escalated": 0}
