"""Shared writable base-directory resolution for source checkouts and PyInstaller executables."""
from __future__ import annotations

import json
import logging
import os
from pathlib import Path
import sys
import tempfile
from threading import RLock
import time
from typing import Any

INSTALLED_MARKER_FILENAME = ".imagex-installed"
WINDOWS_APP_USER_MODEL_ID = "IMAGEX.MediaSuite.Desktop"
# Intentionally excludes `local_profile_examples.json` so old demo profiles
# (e.g. "Lara Monteiro") are never resurrected in the new user data directory.
LEGACY_PROFILE_HUB_MIGRATION_MARKER = ".legacy_profile_hub_migrated.json"
LEGACY_PROFILE_HUB_DATA_FILES: tuple[str, ...] = (
    "favorite_profiles.json",
    "profile_hub_watch_history.json",
    "profile_hub_liked_videos.json",
    "profile_hub_favorite_media.json",
    "profile_hub_playlists.json",
    "saved_profile_directories.json",
    "favorite_profile_videos.json",
)

_logger = logging.getLogger(__name__)
_migration_lock = RLock()


def is_installed_app() -> bool:
    """Return True when running from an installed desktop directory rather than a portable binary."""
    if not getattr(sys, "frozen", False):
        return False
    try:
        exe_dir = Path(sys.executable).resolve().parent
        return (exe_dir / INSTALLED_MARKER_FILENAME).is_file()
    except OSError:
        return False


def get_installed_data_dir() -> Path:
    """Return the per-user writable data directory for installed IMAGEX builds."""
    if sys.platform == "win32" or os.name == "nt":
        local_app_data = os.environ.get("LOCALAPPDATA")
        base = Path(local_app_data) if local_app_data else (Path.home() / "AppData" / "Local")
        return (base / "IMAGEX").resolve()
    xdg_data_home = os.environ.get("XDG_DATA_HOME")
    base = Path(xdg_data_home) if xdg_data_home else (Path.home() / ".local" / "share")
    return (base / "IMAGEX").resolve()


def get_app_base_dir() -> Path:
    """Return the writable application root directory.

    Resolution order:
    1. Explicit ``IMAGEX_DATA_DIR`` environment variable override.
    2. Installed desktop build (marked by ``.imagex-installed`` next to the executable):
       uses the per-user ``%LOCALAPPDATA%\\IMAGEX`` folder so program binaries stay
       separate from persistent user data.
    3. Portable frozen PyInstaller executable: returns the executable's directory
       (or its parent if inside a ``dist/`` folder).
    4. Source checkout: returns the repository root.
    """
    override = (os.environ.get("IMAGEX_DATA_DIR") or "").strip()
    if override:
        target = Path(override).expanduser().resolve()
        if getattr(sys, "frozen", False):
            target.mkdir(parents=True, exist_ok=True)
        return target

    if is_installed_app():
        target = get_installed_data_dir()
        target.mkdir(parents=True, exist_ok=True)
        return target

    if getattr(sys, "frozen", False):
        base = Path(sys.executable).resolve().parent
        if base.name.lower() == "dist":
            base = base.parent
        return base
    return Path(__file__).resolve().parents[2]


def _write_bytes_atomic(target: Path, payload: bytes, prefix: str) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(dir=target.parent, prefix=prefix, suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, target)
    except Exception:
        if os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
        raise


def _parse_json_list_bytes(raw_bytes: bytes) -> list[Any]:
    parsed = json.loads(raw_bytes.decode("utf-8-sig"))
    if not isinstance(parsed, list):
        raise ValueError("Expected top-level JSON list")
    return parsed


def _remove_legacy_file(path: Path) -> bool:
    try:
        path.unlink()
        return True
    except OSError as exc:
        _logger.warning("[Migration] Could not remove legacy file %s: %s", path.name, exc)
        return False


def migrate_legacy_profile_hub_data() -> dict[str, Any]:
    """One-time migration of legacy Profile Hub JSON files from `<exe_dir>/data` to `<installed_data_dir>/data`.

    Runs only for installed desktop builds without an explicit ``IMAGEX_DATA_DIR`` override.
    Once completed, writes a completion marker so future startups return immediately on a
    single ``exists()`` check without inspecting the legacy program directory again.
    """
    with _migration_lock:
        if not is_installed_app():
            return {"status": "skipped_not_installed", "migrated": [], "kept_existing": [], "removed": [], "remove_failed": [], "skipped_errors": [], "errors": []}
        if (os.environ.get("IMAGEX_DATA_DIR") or "").strip():
            return {"status": "skipped_data_dir_override", "migrated": [], "kept_existing": [], "removed": [], "remove_failed": [], "skipped_errors": [], "errors": []}

        target_data_dir = (get_installed_data_dir() / "data").resolve()
        marker_path = target_data_dir / LEGACY_PROFILE_HUB_MIGRATION_MARKER
        if marker_path.exists():
            return {"status": "already_migrated", "migrated": [], "kept_existing": [], "removed": [], "remove_failed": [], "skipped_errors": [], "errors": []}

        legacy_data_dir = (Path(sys.executable).resolve().parent / "data").resolve()
        if legacy_data_dir == target_data_dir:
            return {"status": "skipped_same_dir", "migrated": [], "kept_existing": [], "removed": [], "remove_failed": [], "skipped_errors": [], "errors": []}

        migrated: list[str] = []
        kept_existing: list[str] = []
        removed: list[str] = []
        remove_failed: list[str] = []
        skipped_errors: list[str] = []  # Terminal issues (corrupt source/dest) that must not cause infinite startup retries
        transient_errors: list[str] = []

        if legacy_data_dir.is_dir():
            for filename in LEGACY_PROFILE_HUB_DATA_FILES:
                src = legacy_data_dir / filename
                if not src.is_file():
                    continue
                dst = target_data_dir / filename
                try:
                    raw_bytes = src.read_bytes()
                    src_data = _parse_json_list_bytes(raw_bytes)
                    clean_bytes = raw_bytes.removeprefix(b"\xef\xbb\xbf")
                except Exception as exc:
                    _logger.warning("[Migration] Skipping invalid legacy JSON %s: %s", filename, exc)
                    skipped_errors.append(f"{filename}:invalid_source")
                    continue

                dst_valid = False
                dst_non_empty = False
                if dst.is_file():
                    try:
                        dst_raw = dst.read_bytes()
                        if len(dst_raw) == 0:
                            # Treat 0-byte truncated destination as empty so valid legacy data can restore it
                            dst_valid = True
                            dst_non_empty = False
                        else:
                            dst_data = _parse_json_list_bytes(dst_raw)
                            dst_valid = True
                            dst_non_empty = len(dst_data) > 0
                    except Exception:
                        dst_valid = False

                should_copy = (not dst.is_file()) or (
                    dst_valid and not dst_non_empty and len(src_data) > 0
                )

                if should_copy:
                    try:
                        _write_bytes_atomic(dst, clean_bytes, prefix="mig_ph_")
                        verified = _parse_json_list_bytes(dst.read_bytes())
                        if verified != src_data:
                            raise ValueError("Destination JSON verification mismatch")
                        migrated.append(filename)
                        if _remove_legacy_file(src):
                            removed.append(filename)
                        else:
                            remove_failed.append(filename)
                    except Exception as exc:
                        _logger.warning("[Migration] Failed migrating %s: %s", filename, exc)
                        transient_errors.append(f"{filename}:copy_failed")
                elif dst_valid:
                    kept_existing.append(filename)
                    if _remove_legacy_file(src):
                        removed.append(filename)
                    else:
                        remove_failed.append(filename)
                else:
                    _logger.warning("[Migration] Destination %s is unreadable; keeping legacy file intact", filename)
                    skipped_errors.append(f"{filename}:unreadable_destination")

        if not transient_errors:
            marker_payload = json.dumps(
                {
                    "version": 1,
                    "completed": True,
                    "completedAt": int(time.time()),
                    "migrated": migrated,
                    "keptExisting": kept_existing,
                    "removed": removed,
                    "removeFailed": remove_failed,
                    "skippedErrors": skipped_errors,
                },
                ensure_ascii=False,
                indent=2,
            ).encode("utf-8")
            try:
                _write_bytes_atomic(marker_path, marker_payload, prefix="mig_mark_")
            except OSError as exc:
                _logger.warning("[Migration] Could not persist completion marker: %s", exc)
                transient_errors.append("marker:write_failed")

        all_errors = [*transient_errors, *skipped_errors]
        status = "completed" if not all_errors else ("completed_with_skipped" if not transient_errors else "completed_with_errors")
        if migrated or removed or all_errors:
            _logger.info(
                "[Migration] Profile Hub legacy migration %s (migrated=%d, kept=%d, removed=%d, remove_failed=%d, errors=%d)",
                status,
                len(migrated),
                len(kept_existing),
                len(removed),
                len(remove_failed),
                len(all_errors),
            )
        return {
            "status": status,
            "migrated": migrated,
            "kept_existing": kept_existing,
            "removed": removed,
            "remove_failed": remove_failed,
            "skipped_errors": skipped_errors,
            "errors": all_errors,
        }
