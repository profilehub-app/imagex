"""ASCII-safe short path staging and FFmpeg filter path escaping for IMAGEX Studio.

Implements Master Plan v12.0:
- RT-04: Hostile path resilience (Windows MAX_PATH > 240, Unicode/accents, emojis,
  spaces, quotes, brackets, colons, commas, semicolons).
- IND-07: Two-layer sanitization strategy:
  - Layer 1: Short 100% ASCII staging under ``data/studio/tmp/stage/<hash16><ext>``
    using zero-copy hardlinks (``os.link``) with automatic fallback to atomic copy
    (``shutil.copy2``) or symlink (``os.symlink``).
  - Layer 2: Canonical ``escape_ffmpeg_filter_path()`` escaping ``:``, ``'``, ``,``,
    ``;``, ``[``, ``]`` after POSIX slash normalization.
"""
from __future__ import annotations

import hashlib
import os
from pathlib import Path
import re
import shutil
import sys
import time
import uuid

from src.server.studio.fs_utils import (
    DEFAULT_FILE_LEASES,
    ActiveFileLeaseRegistry,
    atomic_replace_win32,
    get_studio_root,
    safe_unlink_or_tombstone,
)

_SAFE_EXT_RE = re.compile(r"^[.][a-z0-9]{1,10}$")
_HOSTILE_CHARS: frozenset[str] = frozenset({" ", "'", '"', "[", "]", ",", ";", "(", ")", "{", "}", "%", "!"})
_FFMPEG_FILTER_ESCAPE_CHARS: tuple[str, ...] = (":", "'", ",", ";", "[", "]")
MAX_SAFE_PATH_LEN = 240


def sanitize_ascii_extension(path: str | os.PathLike[str], default: str = ".bin") -> str:
    """Return a clean lowercase ASCII extension (e.g. ``.mp4``) safe for FFmpeg and NTFS."""
    suffix = Path(path).suffix.lower()
    if _SAFE_EXT_RE.fullmatch(suffix):
        return suffix
    cleaned = "".join(ch for ch in suffix if ch.isascii() and ch.isalnum())[:10]
    if cleaned:
        return f".{cleaned}"
    return default


def needs_staging(path: str | os.PathLike[str], *, max_length: int = MAX_SAFE_PATH_LEN) -> bool:
    """Return True if ``path`` contains hostile characters, non-ASCII, or exceeds safe length."""
    raw = str(path)
    if len(raw) > max_length:
        return True
    if not raw.isascii():
        return True
    if any(ch in _HOSTILE_CHARS for ch in raw):
        return True
    # Colon is only safe as a Windows drive letter at index 1 (e.g. C:\...)
    colon_positions = [idx for idx, ch in enumerate(raw) if ch == ":"]
    if any(pos != 1 for pos in colon_positions):
        return True
    return False


def escape_ffmpeg_filter_path(path: str | os.PathLike[str]) -> str:
    """Escape a filesystem path for FFmpeg libavfilter option values (IND-07 Layer 2).

    Normalizes Windows backslashes to forward slashes first to avoid double-escaping,
    then escapes ``:``, ``'``, ``,``, ``;``, ``[``, ``]``.
    """
    normalized = str(Path(path).resolve()).replace("\\", "/")
    escaped = normalized
    for ch in _FFMPEG_FILTER_ESCAPE_CHARS:
        escaped = escaped.replace(ch, f"\\{ch}")
    return escaped


# Canonical alias matching Master Plan v12.0 RT-04 / IND-07
escape_ffmpeg_filter_value = escape_ffmpeg_filter_path


def win32_short_path(path: str | os.PathLike[str]) -> Path:
    """Return Windows 8.3 short path when available on Win32; passthrough on POSIX."""
    resolved = Path(path)
    if sys.platform != "win32" or not resolved.exists():
        return resolved
    try:
        import ctypes

        GetShortPathNameW = ctypes.windll.kernel32.GetShortPathNameW
        GetShortPathNameW.argtypes = [ctypes.c_wchar_p, ctypes.c_wchar_p, ctypes.c_uint]
        GetShortPathNameW.restype = ctypes.c_uint

        raw = str(resolved)
        buf_len = GetShortPathNameW(raw, None, 0)
        if buf_len <= 0:
            return resolved
        buf = ctypes.create_unicode_buffer(buf_len)
        written = GetShortPathNameW(raw, buf, buf_len)
        if written > 0:
            return Path(buf.value)
    except Exception:
        pass
    return resolved


class AsciiSafeStaging:
    """Creates short 100% ASCII staged file paths under ``data/studio/tmp/stage/<hash16><ext>``.

    Tracks every staged path created during its lifetime and cleans them up safely on
    ``cleanup()`` or context-manager exit without ever modifying the original source files.
    """

    def __init__(
        self,
        *,
        base_dir: str | os.PathLike[str] | None = None,
        stage_dir: str | os.PathLike[str] | None = None,
        lease_registry: ActiveFileLeaseRegistry | None = None,
        auto_cleanup: bool = True,
    ) -> None:
        if stage_dir is not None:
            self.stage_dir = Path(stage_dir).resolve()
        else:
            self.stage_dir = (get_studio_root(base_dir) / "tmp" / "stage").resolve()
        self.stage_dir.mkdir(parents=True, exist_ok=True)
        self._leases = lease_registry if lease_registry is not None else DEFAULT_FILE_LEASES
        self._auto_cleanup = auto_cleanup
        self._staged_paths: list[Path] = []
        self._stage_map: dict[Path, Path] = {}
        self._instance_salt = uuid.uuid4().hex[:8]

    def __enter__(self) -> AsciiSafeStaging:
        return self

    def __exit__(self, exc_type: object, exc_val: object, exc_tb: object) -> None:
        if self._auto_cleanup:
            self.cleanup()

    def _compute_stage_filename(self, src: Path, *, unique_per_instance: bool = True) -> str:
        ext = sanitize_ascii_extension(src)
        try:
            st = src.stat()
            sig = f"{src.resolve()}|{st.st_size}|{st.st_mtime_ns}"
        except OSError:
            sig = str(src)
        if unique_per_instance:
            sig = f"{sig}|{self._instance_salt}"
        hash16 = hashlib.sha256(sig.encode("utf-8", errors="surrogateescape")).hexdigest()[:16]
        return f"{hash16}{ext}"

    def stage_file(
        self,
        src_path: str | os.PathLike[str],
        *,
        force: bool = True,
        unique_per_instance: bool = True,
    ) -> Path:
        """Stage ``src_path`` to ``data/studio/tmp/stage/<hash16><ext>``.

        Strategy:
        1. Hardlink (``os.link``) — zero extra disk space, instant.
        2. Atomic copy fallback (``shutil.copy2`` + ``atomic_replace_win32``) — cross-volume safe.
        3. Symlink fallback (``os.symlink``) — last resort if copy fails.
        """
        src = Path(src_path)
        if not src.exists() or not src.is_file():
            raise FileNotFoundError(f"Source file does not exist for staging: {src}")

        resolved_src = src.resolve()
        if resolved_src in self._stage_map and self._stage_map[resolved_src].exists():
            return self._stage_map[resolved_src]

        if not force and not needs_staging(resolved_src):
            return resolved_src

        self.stage_dir.mkdir(parents=True, exist_ok=True)
        stage_name = self._compute_stage_filename(resolved_src, unique_per_instance=unique_per_instance)
        dst = self.stage_dir / stage_name

        if dst.exists():
            try:
                if os.path.samefile(resolved_src, dst):
                    self._track(resolved_src, dst)
                    return dst
            except OSError:
                pass
            # Avoid colliding with an active file from another job
            alt_hash = hashlib.sha256(f"{stage_name}|{uuid.uuid4().hex}".encode("ascii")).hexdigest()[:16]
            dst = self.stage_dir / f"{alt_hash}{sanitize_ascii_extension(resolved_src)}"

        linked = False
        # 1. Hardlink (zero-copy, same volume)
        try:
            os.link(resolved_src, dst)
            linked = True
        except OSError:
            linked = False

        # 2. Fallback: copy into temp file and atomically replace
        if not linked:
            tmp_copy = self.stage_dir / f".copy_{uuid.uuid4().hex[:10]}.tmp"
            try:
                shutil.copy2(resolved_src, tmp_copy)
                atomic_replace_win32(tmp_copy, dst)
                linked = True
            except OSError:
                try:
                    tmp_copy.unlink(missing_ok=True)
                except OSError:
                    pass
                linked = False

        # 3. Last-resort fallback: symlink
        if not linked:
            os.symlink(resolved_src, dst)

        self._track(resolved_src, dst)
        return dst

    def _track(self, src: Path, dst: Path) -> None:
        self._stage_map[src] = dst
        if dst not in self._staged_paths:
            self._staged_paths.append(dst)

    @property
    def staged_paths(self) -> tuple[Path, ...]:
        """Return all staged paths created by this instance."""
        return tuple(self._staged_paths)

    def cleanup(self) -> dict[str, int]:
        """Safely remove all staged paths created by this instance (never touches source files)."""
        stats = {"removed": 0, "deferred": 0, "errors": 0}
        remaining: list[Path] = []
        for path in self._staged_paths:
            try:
                if path.is_symlink():
                    path.unlink(missing_ok=True)
                    stats["removed"] += 1
                else:
                    deleted = safe_unlink_or_tombstone(path, lease_registry=self._leases)
                    if deleted:
                        stats["removed"] += 1
                    else:
                        stats["deferred"] += 1
                        remaining.append(path)
            except OSError:
                stats["errors"] += 1
                remaining.append(path)
        self._staged_paths = remaining
        self._stage_map = {k: v for k, v in self._stage_map.items() if v in remaining}
        return stats

    def cleanup_stale(self, *, max_age_seconds: float = 3600.0) -> int:
        """Remove stale staged files older than ``max_age_seconds`` from ``stage_dir``."""
        if not self.stage_dir.exists():
            return 0
        now = time.time()
        removed = 0
        for entry in self.stage_dir.iterdir():
            if not entry.is_file() and not entry.is_symlink():
                continue
            if entry.name.endswith(".deleted"):
                continue
            try:
                age = now - entry.stat().st_mtime
                if age >= max_age_seconds:
                    if safe_unlink_or_tombstone(entry, lease_registry=self._leases):
                        removed += 1
            except OSError:
                continue
        return removed
