"""IMAGEX Studio backend package (Database, Storage & Filesystem Resilience)."""
from __future__ import annotations

from src.server.studio.fs_utils import (
    DEFAULT_FILE_LEASES,
    ActiveFileLeaseRegistry,
    atomic_replace_win32,
    build_isolated_subprocess_env,
    ensure_studio_dirs,
    get_studio_root,
    get_studio_temp_dir,
    safe_resolve_under,
    safe_unlink_or_tombstone,
    sweep_tombstones,
)
from src.server.studio.studio_db import (
    LATEST_SCHEMA_VERSION,
    V9_CACHE_CATEGORIES,
    V9_NEW_TABLES,
    V9_RENDER_JOBS_ADDITIVE_COLUMNS,
    V9_STUDIO_ASSETS_ADDITIVE_COLUMNS,
    V9_TASK_TYPES,
    get_studio_db_path,
    init_studio_db,
    open_studio_connection,
    wal_checkpoint,
)

__all__ = [
    "ActiveFileLeaseRegistry",
    "DEFAULT_FILE_LEASES",
    "LATEST_SCHEMA_VERSION",
    "V9_CACHE_CATEGORIES",
    "V9_NEW_TABLES",
    "V9_RENDER_JOBS_ADDITIVE_COLUMNS",
    "V9_STUDIO_ASSETS_ADDITIVE_COLUMNS",
    "V9_TASK_TYPES",
    "atomic_replace_win32",
    "build_isolated_subprocess_env",
    "ensure_studio_dirs",
    "get_studio_db_path",
    "get_studio_root",
    "get_studio_temp_dir",
    "init_studio_db",
    "open_studio_connection",
    "safe_resolve_under",
    "safe_unlink_or_tombstone",
    "sweep_tombstones",
    "wal_checkpoint",
]
