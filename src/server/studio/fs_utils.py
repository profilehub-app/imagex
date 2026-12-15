"""Windows-resilient filesystem utilities and isolated temp/path helpers for IMAGEX Studio.

Implements:
- RT-05: WinError 32/5 resilient atomic replace, thread-safe ActiveFileLeaseRegistry,
  safe_unlink_or_tombstone (.deleted markers), and sweep_tombstones.
- RT-18: Isolated studio temp directory (data/studio/tmp/) outside system %TEMP%,
  canonical studio directory provisioning, and path-traversal safe resolution.
"""
from __future__ import annotations

from contextlib import contextmanager
import errno
import os
from pathlib import Path
import random
import threading
import time
from typing import Iterator

from src.core.runtime_paths import get_app_base_dir

RETRYABLE_WIN_ERRORS: frozenset[int] = frozenset({5, 32, 33})  # ACCESS_DENIED, SHARING_VIOLATION, LOCK_VIOLATION
RETRYABLE_ERRNOS: frozenset[int] = frozenset({errno.EACCES, errno.EBUSY})
TOMBSTONE_SUFFIX = ".deleted"


def _is_retryable_lock_error(exc: OSError) -> bool:
    """Return True when an OS error looks like a transient file-sharing or lock contention error."""
    if isinstance(exc, PermissionError):
        return True
    winerr = getattr(exc, "winerror", None)
    if winerr in RETRYABLE_WIN_ERRORS:
        return True
    if exc.errno in RETRYABLE_ERRNOS:
        return True
    return False


def atomic_replace_win32(
    src: str | os.PathLike[str],
    dst: str | os.PathLike[str],
    retries: int = 8,
    *,
    base_delay: float = 0.05,
    max_delay: float = 1.0,
) -> Path:
    """Atomically replace ``dst`` with ``src``, retrying transient lock errors with exponential backoff.

    Works on both Windows (WinError 5/32/33 from Defender or concurrent readers) and POSIX.
    """
    src_path = Path(src)
    dst_path = Path(dst)
    dst_path.parent.mkdir(parents=True, exist_ok=True)

    attempts = max(1, int(retries))
    delay = max(0.0, float(base_delay))
    last_exc: OSError | None = None

    for attempt in range(attempts):
        try:
            os.replace(src_path, dst_path)
            return dst_path
        except OSError as exc:
            if not _is_retryable_lock_error(exc) or attempt == attempts - 1:
                raise
            last_exc = exc
            if delay > 0.0:
                jitter = random.uniform(0.0, delay * 0.25)
                time.sleep(delay + jitter)
                delay = min(delay * 2.0, max_delay)

    assert last_exc is not None
    raise last_exc


class ActiveFileLeaseRegistry:
    """Thread-safe in-memory registry tracking files currently in use by FFmpeg or streaming."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._leases: dict[str, int] = {}

    @staticmethod
    def normalize_key(target: str | os.PathLike[str]) -> str:
        """Normalize paths to canonical resolved strings while keeping logical cache keys intact."""
        if isinstance(target, Path):
            return str(target.resolve())
        raw = os.fspath(target)
        if not isinstance(raw, str):
            raw = str(raw)
        if os.path.isabs(raw) or "/" in raw or "\\" in raw:
            return str(Path(raw).resolve())
        return raw

    def acquire_lease(self, target: str | os.PathLike[str]) -> str:
        """Increment the active lease count for ``target`` and return its normalized key."""
        key = self.normalize_key(target)
        with self._lock:
            self._leases[key] = self._leases.get(key, 0) + 1
        return key

    def release_lease(self, target: str | os.PathLike[str]) -> None:
        """Decrement the active lease count for ``target`` (no-op if already released)."""
        key = self.normalize_key(target)
        with self._lock:
            current = self._leases.get(key, 0)
            if current <= 1:
                self._leases.pop(key, None)
            else:
                self._leases[key] = current - 1

    @contextmanager
    def acquire(self, target: str | os.PathLike[str]) -> Iterator[str]:
        """Context manager guaranteeing lease release even on cancellation or exception."""
        key = self.acquire_lease(target)
        try:
            yield key
        finally:
            self.release_lease(key)

    def is_leased(self, target: str | os.PathLike[str]) -> bool:
        """Return True if ``target`` currently has at least one active lease."""
        key = self.normalize_key(target)
        with self._lock:
            return self._leases.get(key, 0) > 0

    def lease_count(self, target: str | os.PathLike[str]) -> int:
        """Return the current reference count for ``target``."""
        key = self.normalize_key(target)
        with self._lock:
            return self._leases.get(key, 0)

    def active_keys(self) -> frozenset[str]:
        """Return an immutable snapshot of all currently leased keys/paths."""
        with self._lock:
            return frozenset(self._leases.keys())


DEFAULT_FILE_LEASES = ActiveFileLeaseRegistry()


def tombstone_path_for(path: str | os.PathLike[str]) -> Path:
    """Return the companion ``.deleted`` tombstone path for ``path``."""
    target = Path(path)
    if target.name.endswith(TOMBSTONE_SUFFIX):
        return target
    return target.with_name(f"{target.name}{TOMBSTONE_SUFFIX}")


def _write_tombstone(target: Path, reason: str) -> Path:
    marker = tombstone_path_for(target)
    marker.parent.mkdir(parents=True, exist_ok=True)
    payload = f"target={target.name}\nreason={reason}\ntimestamp={time.time():.6f}\n"
    marker.write_text(payload, encoding="utf-8")
    return marker


def safe_unlink_or_tombstone(
    path: str | os.PathLike[str],
    lease_registry: ActiveFileLeaseRegistry | None = None,
    *,
    retries: int = 3,
    base_delay: float = 0.05,
) -> bool:
    """Delete ``path`` safely, or create a ``.deleted`` tombstone if leased or locked.

    Returns ``True`` if the file was deleted (or did not exist), ``False`` if deferred via tombstone.
    """
    target = Path(path)
    marker = tombstone_path_for(target)

    if lease_registry is not None and lease_registry.is_leased(target):
        if target.exists():
            _write_tombstone(target, reason="active_lease")
            return False
        return True

    if not target.exists():
        try:
            marker.unlink(missing_ok=True)
        except OSError:
            pass
        return True

    attempts = max(1, int(retries))
    delay = max(0.0, float(base_delay))
    for attempt in range(attempts):
        try:
            target.unlink()
            try:
                marker.unlink(missing_ok=True)
            except OSError:
                pass
            return True
        except FileNotFoundError:
            try:
                marker.unlink(missing_ok=True)
            except OSError:
                pass
            return True
        except OSError as exc:
            if not _is_retryable_lock_error(exc):
                raise
            if attempt < attempts - 1 and delay > 0.0:
                time.sleep(delay)
                delay *= 2.0

    _write_tombstone(target, reason="locked")
    return False


def sweep_tombstones(
    root_dir: str | os.PathLike[str],
    lease_registry: ActiveFileLeaseRegistry | None = None,
) -> dict[str, int]:
    """Sweep ``*.deleted`` tombstones under ``root_dir``, deleting targets no longer leased or locked."""
    root = Path(root_dir)
    stats = {"removed": 0, "skipped_leased": 0, "failed": 0}
    if not root.exists():
        return stats

    for marker in sorted(root.rglob(f"*{TOMBSTONE_SUFFIX}")):
        if not marker.is_file():
            continue
        target_name = marker.name[: -len(TOMBSTONE_SUFFIX)]
        if not target_name:
            continue
        target = marker.with_name(target_name)

        if lease_registry is not None and lease_registry.is_leased(target):
            stats["skipped_leased"] += 1
            continue

        try:
            if target.exists():
                target.unlink()
            marker.unlink(missing_ok=True)
            stats["removed"] += 1
        except OSError:
            stats["failed"] += 1

    return stats


def get_studio_root(base_dir: str | os.PathLike[str] | None = None) -> Path:
    """Return ``<BASE_DIR>/data/studio`` aligned with ImageX ``runtime_paths.get_app_base_dir()``."""
    base = Path(base_dir).resolve() if base_dir is not None else get_app_base_dir()
    return base / "data" / "studio"


def get_studio_temp_dir(
    base_dir: str | os.PathLike[str] | None = None,
    job_id: str | None = None,
) -> Path:
    """Create and return an isolated Studio temp directory under ``data/studio/tmp/`` (RT-18)."""
    tmp_root = get_studio_root(base_dir) / "tmp"
    if job_id:
        safe_job = "".join(ch for ch in job_id if ch.isalnum() or ch in ("_", "-"))[:16] or "job"
        target = tmp_root / f"j_{safe_job}"
    else:
        target = tmp_root
    target.mkdir(parents=True, exist_ok=True)
    return target


def build_isolated_subprocess_env(
    base_dir: str | os.PathLike[str] | None = None,
    job_id: str | None = None,
    base_env: dict[str, str] | None = None,
) -> dict[str, str]:
    """Build subprocess environment with TEMP/TMP/TMPDIR isolated inside ``data/studio/tmp/``."""
    env = dict(os.environ if base_env is None else base_env)
    tmp_dir = str(get_studio_temp_dir(base_dir=base_dir, job_id=job_id))
    env["TEMP"] = tmp_dir
    env["TMP"] = tmp_dir
    env["TMPDIR"] = tmp_dir
    return env


def ensure_studio_dirs(base_dir: str | os.PathLike[str] | None = None) -> dict[str, Path]:
    """Create the canonical isolated ``data/studio/`` directory layout and return its paths."""
    root = get_studio_root(base_dir)
    cache_root = root / "cache"
    dirs: dict[str, Path] = {
        "root": root,
        "tmp": root / "tmp",
        "trash": root / "tmp" / ".trash",
        "fonts": root / "fonts",
        "luts": root / "luts",
        "projects": root / "projects",
        "exports": root / "exports",
        "exports_design": root / "exports" / "design",
        "templates": root / "templates",
        "models": root / "models",
        "index": root / "index",
        "audio_library": root / "audio_library",
        "presets": root / "presets",
        "stickers": root / "stickers",
        "cache": cache_root,
        "cache_proxies": cache_root / "proxies",
        "cache_filmstrips": cache_root / "filmstrips",
        "cache_waveforms": cache_root / "waveforms",
        "cache_reverse": cache_root / "reverse",
        "cache_ai": cache_root / "ai",
    }
    for directory in dirs.values():
        directory.mkdir(parents=True, exist_ok=True)
    return dirs


def safe_resolve_under(
    root: str | os.PathLike[str],
    rel_path: str | os.PathLike[str],
) -> Path:
    """Resolve ``rel_path`` strictly beneath ``root``, rejecting traversal and absolute paths."""
    raw = os.fspath(rel_path)
    if not isinstance(raw, str):
        raw = str(raw)
    if not raw or not raw.strip():
        raise ValueError("Relative path must not be empty.")
    if "\x00" in raw:
        raise ValueError("Relative path must not contain null bytes.")

    # Reject POSIX absolute paths, Windows UNC/backslash roots, and Windows drive prefixes (e.g. C:\foo)
    if raw.startswith(("/", "\\")) or (len(raw) >= 2 and raw[1] == ":"):
        raise ValueError(f"Absolute path is not allowed: {raw!r}")

    candidate_rel = Path(raw)
    if candidate_rel.is_absolute():
        raise ValueError(f"Absolute path is not allowed: {raw!r}")

    root_resolved = Path(root).resolve()
    resolved = (root_resolved / candidate_rel).resolve()

    try:
        resolved.relative_to(root_resolved)
    except ValueError as exc:
        raise ValueError(f"Path traversal blocked: {raw!r} escapes {str(root_resolved)!r}") from exc

    if resolved == root_resolved:
        raise ValueError("Resolved path must point to a subpath under root, not root itself.")

    return resolved
