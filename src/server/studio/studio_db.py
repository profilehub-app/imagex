"""Canonical SQLite database layer and v1..v9 migration chain for IMAGEX Studio.

Authority: Master Plan v12.0 Section 47 (IND-01, IND-08, IND-11).
Guarantees:
- Structural migration chain v1 -> v9 with automatic ``.bak`` backup before upgrading
  existing databases from an older version.
- Exact 57 ``task_type`` CHECK values in ``studio_ai_jobs`` and 37 ``category`` CHECK
  values in ``studio_cache_entries``.
- 5 new v9 tables (``studio_runtime_capabilities``, ``studio_codec_components``,
  ``studio_upload_sessions``, ``studio_project_locks``, ``studio_project_sidecars``).
- 26 additive columns in ``studio_assets`` (including ``error_code``) + ``diagnostic_json``
  in ``studio_render_jobs`` guarded via ``PRAGMA table_info``.
- Zero wildcard column selects anywhere in this module (explicit column lists only).
- Mandatory WAL, foreign_keys=ON, and busy_timeout=5000 on every connection, plus
  clean shutdown ``wal_checkpoint()`` helper.
"""
from __future__ import annotations

import os
from pathlib import Path
import sqlite3
from typing import Any, Callable

from src.server.studio.fs_utils import atomic_replace_win32, get_studio_root

LATEST_SCHEMA_VERSION = 9

# ---------------------------------------------------------------------------
# Canonical v9 Enums & Table Registries (Section 47.4)
# ---------------------------------------------------------------------------

V1_TASK_TYPES: tuple[str, ...] = (
    "transcribe",
    "beat_detect",
    "cutout",
    "stabilize",
    "auto_reframe",
    "smart_cut",
)

V2_TASK_TYPES: tuple[str, ...] = V1_TASK_TYPES + (
    "motion_track",
    "camera_track",
    "detect_scenes",
    "optical_flow",
    "motion_blur",
    "ai_upscale",
    "restoration_sample",
    "cutout_auto",
    "cutout_custom",
    "cutout_face",
    "face_mesh",
    "body_pose",
    "depth_map",
)

V4_TASK_TYPES: tuple[str, ...] = V2_TASK_TYPES + (
    "tts_synthesize",
    "vocal_isolation",
    "silence_detect",
    "filler_detect",
    "podcast_enhance",
    "lyrics_align",
    "translate_captions",
)

V5_TASK_TYPES: tuple[str, ...] = V4_TASK_TYPES + (
    "editpilot_plan",
    "editpilot_execute",
    "script_to_video",
    "ai_writer",
    "semantic_index",
    "face_cluster",
    "long_to_short",
    "eye_contact_render",
    "inpaint_static",
    "inpaint_dynamic",
)

V6_TASK_TYPES: tuple[str, ...] = V5_TASK_TYPES + (
    "transition_sparse_prerender",
    "design_export_image",
    "design_export_video_meme",
    "design_enhance_single",
    "design_enhance_batch",
    "design_suggest_frames",
)

V7_TASK_TYPES: tuple[str, ...] = V6_TASK_TYPES + (
    "proxy_batch_generate",
    "duplicate_scan",
    "preflight_qc_scan",
    "audio_library_import",
    "preset_package_export",
)

V8_TASK_TYPES: tuple[str, ...] = V7_TASK_TYPES + (
    "multicam_audio_sync",
    "auto_montage_plan",
    "color_match_batch",
    "smart_broll_suggest",
    "privacy_face_blur",
)

V9_TASK_TYPES: tuple[str, ...] = V8_TASK_TYPES + (
    "callout_render",
    "audio_envelope_extract",
    "codec_install",
    "project_package_export",
    "project_package_import",
)

V1_CACHE_CATEGORIES: tuple[str, ...] = (
    "proxy_720p",
    "proxy_540p",
    "filmstrip",
    "waveform",
    "reverse",
    "ai",
)

V2_CACHE_CATEGORIES: tuple[str, ...] = V1_CACHE_CATEGORIES + (
    "optical_flow",
    "motion_blur",
    "restoration",
    "retouch_render",
    "sticker_atlas",
)

V4_CACHE_CATEGORIES: tuple[str, ...] = V2_CACHE_CATEGORIES + (
    "tts_audio",
    "audio_stems",
    "audio_enhanced",
    "transcript",
    "translation",
    "msdf_atlas",
)

V5_CACHE_CATEGORIES: tuple[str, ...] = V4_CACHE_CATEGORIES + (
    "editpilot_cache",
    "search_thumbs",
    "eye_contact",
    "inpaint_patch",
    "proxy_1080p",
    "smart_render",
)

V6_CACHE_CATEGORIES: tuple[str, ...] = V5_CACHE_CATEGORIES + (
    "transition_render",
    "design_frames",
    "design_enhance",
    "design_previews",
)

V7_CACHE_CATEGORIES: tuple[str, ...] = V6_CACHE_CATEGORIES + (
    "export_staging",
    "audio_lib_waveform",
    "qc_temp",
)

V8_CACHE_CATEGORIES: tuple[str, ...] = V7_CACHE_CATEGORIES + (
    "callout_render",
    "audio_envelope",
)

V9_CACHE_CATEGORIES: tuple[str, ...] = V8_CACHE_CATEGORIES + (
    "proxy_stacked_alpha",
    "proxy_edit_intra",
    "audio_stream_aac",
    "image_normalized",
    "package_staging",
)

V9_NEW_TABLES: tuple[str, ...] = (
    "studio_runtime_capabilities",
    "studio_codec_components",
    "studio_upload_sessions",
    "studio_project_locks",
    "studio_project_sidecars",
)

_V5_TEXT_PRESETS_ADDITIVE_COLUMNS: tuple[tuple[str, str], ...] = (
    ("is_favorite", "INTEGER NOT NULL DEFAULT 0"),
    ("usage_count", "INTEGER NOT NULL DEFAULT 0"),
)

_V7_STUDIO_ASSETS_ADDITIVE_COLUMNS: tuple[tuple[str, str], ...] = (
    ("folder_id", "TEXT REFERENCES studio_media_folders(id) ON DELETE SET NULL"),
    ("color_label", "TEXT NOT NULL DEFAULT 'none'"),
    ("is_favorite", "INTEGER NOT NULL DEFAULT 0"),
    ("perceptual_hash", "TEXT"),
    ("proxy_1080p_path", "TEXT"),
)

_V8_STUDIO_ASSETS_ADDITIVE_COLUMNS: tuple[tuple[str, str], ...] = (
    ("display_rotation", "INTEGER NOT NULL DEFAULT 0"),
    ("color_transfer", "TEXT NOT NULL DEFAULT 'unknown'"),
    ("color_primaries", "TEXT NOT NULL DEFAULT 'unknown'"),
    ("color_space", "TEXT NOT NULL DEFAULT 'unknown'"),
    ("is_wide_gamut", "INTEGER NOT NULL DEFAULT 0"),
    ("vfr_detected", "INTEGER NOT NULL DEFAULT 0"),
    ("audio_start_time_us", "INTEGER NOT NULL DEFAULT 0"),
    ("origin", "TEXT NOT NULL DEFAULT 'standard'"),
)

_V9_ONLY_STUDIO_ASSETS_ADDITIVE_COLUMNS: tuple[tuple[str, str], ...] = (
    ("pix_fmt", "TEXT NOT NULL DEFAULT 'unknown'"),
    ("bit_depth", "INTEGER NOT NULL DEFAULT 8"),
    ("chroma_subsampling", "TEXT NOT NULL DEFAULT '4:2:0'"),
    ("has_alpha", "INTEGER NOT NULL DEFAULT 0"),
    ("browser_playable", "INTEGER NOT NULL DEFAULT 1"),
    ("sar", "TEXT NOT NULL DEFAULT '1:1'"),
    ("color_range", "TEXT NOT NULL DEFAULT 'unknown'"),
    ("max_gop_sec", "REAL NOT NULL DEFAULT 0.0"),
    ("channel_layout", "TEXT NOT NULL DEFAULT 'stereo'"),
    ("error_code", "TEXT"),
    ("derived_image_path", "TEXT"),
    ("proxy_stacked_alpha_path", "TEXT"),
    ("audio_stream_path", "TEXT"),
)

V9_STUDIO_ASSETS_ADDITIVE_COLUMNS: tuple[tuple[str, str], ...] = (
    _V7_STUDIO_ASSETS_ADDITIVE_COLUMNS
    + _V8_STUDIO_ASSETS_ADDITIVE_COLUMNS
    + _V9_ONLY_STUDIO_ASSETS_ADDITIVE_COLUMNS
)

V9_RENDER_JOBS_ADDITIVE_COLUMNS: tuple[tuple[str, str], ...] = (
    ("diagnostic_json", "TEXT"),
)

_AI_JOBS_V2_PLUS_COLUMNS = (
    "id, project_id, asset_id, content_hash, task_type, model_id, params_hash, "
    "status, progress, result_json, error_code, error_message, pid, created_at, finished_at"
)

_CACHE_ENTRIES_V2_PLUS_COLUMNS = (
    "cache_key, category, rel_path, size_bytes, last_accessed_at, pinned_until, created_at"
)

_VALID_CHECKPOINT_MODES: frozenset[str] = frozenset({"PASSIVE", "FULL", "RESTART", "TRUNCATE"})


# ---------------------------------------------------------------------------
# Path & Connection Helpers
# ---------------------------------------------------------------------------

def get_studio_db_path(base_dir: str | os.PathLike[str] | None = None) -> Path:
    """Return the canonical IMAGEX Studio SQLite path: ``<BASE_DIR>/data/studio/studio.db``."""
    return get_studio_root(base_dir) / "studio.db"


def _apply_connection_pragmas(conn: sqlite3.Connection) -> None:
    conn.execute("PRAGMA journal_mode = WAL;")
    conn.execute("PRAGMA synchronous = NORMAL;")
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.execute("PRAGMA busy_timeout = 5000;")
    conn.execute("PRAGMA temp_store = MEMORY;")


def open_studio_connection(
    db_path: str | os.PathLike[str] | None = None,
    *,
    autocommit: bool = False,
) -> sqlite3.Connection:
    """Open a configured SQLite connection to the Studio database."""
    target = Path(db_path) if db_path is not None else get_studio_db_path()
    target.parent.mkdir(parents=True, exist_ok=True)
    isolation_level = None if autocommit else ""
    conn = sqlite3.connect(str(target), timeout=5.0, isolation_level=isolation_level)
    conn.row_factory = sqlite3.Row
    _apply_connection_pragmas(conn)
    return conn


def wal_checkpoint(
    db_path: str | os.PathLike[str] | None = None,
    mode: str = "TRUNCATE",
) -> tuple[int, int, int]:
    """Run ``PRAGMA wal_checkpoint(<mode>)`` for clean shutdown or periodic WAL hygiene."""
    normalized_mode = mode.strip().upper()
    if normalized_mode not in _VALID_CHECKPOINT_MODES:
        raise ValueError(f"Unsupported WAL checkpoint mode: {mode!r}")

    target = Path(db_path) if db_path is not None else get_studio_db_path()
    if not target.exists():
        return (0, 0, 0)

    conn = open_studio_connection(target, autocommit=True)
    try:
        row = conn.execute(f"PRAGMA wal_checkpoint({normalized_mode});").fetchone()
        if row is None:
            return (0, 0, 0)
        return (int(row[0]), int(row[1]), int(row[2]))
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# Internal DDL & Migration Helpers
# ---------------------------------------------------------------------------

def _sql_in_list(values: tuple[str, ...]) -> str:
    return ", ".join(f"'{val}'" for val in values)


def _ensure_additive_columns(
    conn: sqlite3.Connection,
    table_name: str,
    specs: tuple[tuple[str, str], ...],
) -> None:
    existing = {row[1] for row in conn.execute(f"PRAGMA table_info({table_name})").fetchall()}
    for col_name, col_def in specs:
        if col_name not in existing:
            conn.execute(f"ALTER TABLE {table_name} ADD COLUMN {col_name} {col_def};")


def _rebuild_studio_ai_jobs(
    conn: sqlite3.Connection,
    version_tag: str,
    task_types: tuple[str, ...],
    *,
    from_v1: bool = False,
) -> None:
    tmp_table = f"studio_ai_jobs_{version_tag}"
    conn.execute(f"DROP TABLE IF EXISTS {tmp_table};")
    conn.execute(
        f"""
        CREATE TABLE {tmp_table} (
            id              TEXT PRIMARY KEY,
            project_id      TEXT REFERENCES studio_projects(id) ON DELETE CASCADE,
            asset_id        TEXT REFERENCES studio_assets(id) ON DELETE CASCADE,
            content_hash    TEXT,
            task_type       TEXT NOT NULL CHECK (task_type IN ({_sql_in_list(task_types)})),
            model_id        TEXT,
            params_hash     TEXT NOT NULL,
            status          TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'cancelled', 'failed')),
            progress        REAL NOT NULL DEFAULT 0.0 CHECK (progress >= 0.0 AND progress <= 1.0),
            result_json     TEXT,
            error_code      TEXT,
            error_message   TEXT,
            pid             INTEGER,
            created_at      TEXT NOT NULL,
            finished_at     TEXT
        );
        """
    )
    if from_v1:
        select_cols = (
            "id, project_id, asset_id, content_hash, task_type, NULL, params_hash, "
            "status, progress, result_json, error_code, error_message, pid, created_at, finished_at"
        )
    else:
        select_cols = _AI_JOBS_V2_PLUS_COLUMNS

    conn.execute(
        f"""
        INSERT INTO {tmp_table} ({_AI_JOBS_V2_PLUS_COLUMNS})
        SELECT {select_cols}
        FROM studio_ai_jobs;
        """
    )
    conn.execute("DROP TABLE studio_ai_jobs;")
    conn.execute(f"ALTER TABLE {tmp_table} RENAME TO studio_ai_jobs;")
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_studio_ai_jobs_cache "
        "ON studio_ai_jobs (content_hash, task_type, params_hash, status);"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_studio_ai_jobs_project "
        "ON studio_ai_jobs (project_id, created_at DESC);"
    )


def _rebuild_studio_cache_entries(
    conn: sqlite3.Connection,
    version_tag: str,
    categories: tuple[str, ...],
    *,
    from_v1: bool = False,
) -> None:
    tmp_table = f"studio_cache_entries_{version_tag}"
    conn.execute(f"DROP TABLE IF EXISTS {tmp_table};")
    conn.execute(
        f"""
        CREATE TABLE {tmp_table} (
            cache_key           TEXT PRIMARY KEY,
            category            TEXT NOT NULL CHECK (category IN ({_sql_in_list(categories)})),
            rel_path            TEXT NOT NULL UNIQUE,
            size_bytes          INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
            last_accessed_at    TEXT NOT NULL,
            pinned_until        TEXT,
            created_at          TEXT NOT NULL
        );
        """
    )
    if from_v1:
        select_cols = "cache_key, category, rel_path, size_bytes, last_accessed_at, NULL, created_at"
    else:
        select_cols = _CACHE_ENTRIES_V2_PLUS_COLUMNS

    conn.execute(
        f"""
        INSERT INTO {tmp_table} ({_CACHE_ENTRIES_V2_PLUS_COLUMNS})
        SELECT {select_cols}
        FROM studio_cache_entries;
        """
    )
    conn.execute("DROP TABLE studio_cache_entries;")
    conn.execute(f"ALTER TABLE {tmp_table} RENAME TO studio_cache_entries;")
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_studio_cache_lru "
        "ON studio_cache_entries (last_accessed_at ASC);"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_studio_cache_cat "
        "ON studio_cache_entries (category, last_accessed_at ASC);"
    )


def _record_schema_version(conn: sqlite3.Connection, version: int, app_version: str) -> None:
    conn.execute(
        """
        INSERT OR REPLACE INTO studio_schema_meta (version, applied_at, app_version)
        VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?);
        """,
        (version, app_version),
    )


def _get_current_schema_version(conn: sqlite3.Connection) -> int:
    row = conn.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'studio_schema_meta';"
    ).fetchone()
    if row is None:
        return 0
    ver_row = conn.execute("SELECT COALESCE(MAX(version), 0) FROM studio_schema_meta;").fetchone()
    return int(ver_row[0]) if ver_row is not None else 0


def _create_migration_backup(
    conn: sqlite3.Connection,
    db_file: Path,
    current_version: int,
) -> Path:
    """Create a consistent SQLite backup ending in ``.bak`` before upgrading an existing DB."""
    backup_path = db_file.with_name(f"{db_file.name}.v{current_version}.bak")
    tmp_backup = db_file.with_name(f"{db_file.name}.v{current_version}.bak.tmp")
    dst_conn = sqlite3.connect(str(tmp_backup))
    try:
        conn.backup(dst_conn)
    finally:
        dst_conn.close()
    atomic_replace_win32(tmp_backup, backup_path)
    return backup_path


# ---------------------------------------------------------------------------
# Migrations v1 -> v9
# ---------------------------------------------------------------------------

def _migrate_v1(conn: sqlite3.Connection) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_schema_meta (
            version         INTEGER PRIMARY KEY,
            applied_at      TEXT NOT NULL,
            app_version     TEXT NOT NULL
        );
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_projects (
            id                  TEXT PRIMARY KEY,
            title               TEXT NOT NULL CHECK (length(trim(title)) > 0),
            width               INTEGER NOT NULL CHECK (width BETWEEN 128 AND 7680),
            height              INTEGER NOT NULL CHECK (height BETWEEN 128 AND 4320),
            fps_num             INTEGER NOT NULL CHECK (fps_num > 0),
            fps_den             INTEGER NOT NULL CHECK (fps_den > 0),
            aspect_ratio        TEXT NOT NULL DEFAULT '9:16',
            duration_us         INTEGER NOT NULL DEFAULT 0 CHECK (duration_us >= 0),
            safe_mode_tag       TEXT NOT NULL DEFAULT 'standard' CHECK (safe_mode_tag IN ('standard', 'restricted')),
            thumbnail_path      TEXT,
            project_json        TEXT NOT NULL,
            revision            INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
            created_at          TEXT NOT NULL,
            updated_at          TEXT NOT NULL,
            deleted_at          TEXT
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_studio_projects_active "
        "ON studio_projects (deleted_at, safe_mode_tag, updated_at DESC);"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_assets (
            id                  TEXT PRIMARY KEY,
            project_id          TEXT NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
            source_kind         TEXT NOT NULL CHECK (source_kind IN (
                                    'imagex_video', 'imagex_photo', 'imagex_music',
                                    'local_upload', 'timeline_import', 'generated_ai'
                                )),
            source_ref          TEXT NOT NULL,
            content_hash        TEXT,
            original_path       TEXT,
            proxy_720p_path     TEXT,
            proxy_540p_path     TEXT,
            filmstrip_path      TEXT,
            waveform_path       TEXT,
            media_type          TEXT NOT NULL CHECK (media_type IN ('video', 'image', 'audio', 'subtitle')),
            width               INTEGER DEFAULT 0,
            height              INTEGER DEFAULT 0,
            duration_us         INTEGER DEFAULT 0,
            fps_num             INTEGER DEFAULT 0,
            fps_den             INTEGER DEFAULT 1,
            is_vfr              INTEGER NOT NULL DEFAULT 0,
            is_hdr              INTEGER NOT NULL DEFAULT 0,
            rotation_deg        INTEGER NOT NULL DEFAULT 0,
            audio_channels      INTEGER DEFAULT 0,
            sample_rate         INTEGER DEFAULT 0,
            has_audio           INTEGER NOT NULL DEFAULT 0,
            is_restricted       INTEGER NOT NULL DEFAULT 0,
            metadata_json       TEXT NOT NULL DEFAULT '{}',
            status              TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'probing', 'proxying', 'ready', 'error')),
            error_message       TEXT,
            created_at          TEXT NOT NULL,
            updated_at          TEXT NOT NULL
        );
        """
    )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_studio_assets_project ON studio_assets (project_id, status);")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_studio_assets_hash ON studio_assets (content_hash);")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_render_jobs (
            id                  TEXT PRIMARY KEY,
            project_id          TEXT NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
            idempotency_key     TEXT UNIQUE,
            status              TEXT NOT NULL CHECK (status IN ('queued', 'preparing', 'rendering', 'finalizing', 'completed', 'cancelled', 'failed')),
            preset_json         TEXT NOT NULL,
            project_revision    INTEGER NOT NULL,
            progress            REAL NOT NULL DEFAULT 0.0 CHECK (progress >= 0.0 AND progress <= 1.0),
            current_stage       TEXT NOT NULL DEFAULT 'queued',
            fps_current         REAL DEFAULT 0.0,
            speed_ratio         REAL DEFAULT 0.0,
            eta_seconds         INTEGER,
            output_path         TEXT,
            output_size_bytes   INTEGER DEFAULT 0,
            exported_video_id   TEXT,
            error_code          TEXT,
            error_message       TEXT,
            pid                 INTEGER,
            created_at          TEXT NOT NULL,
            started_at          TEXT,
            finished_at         TEXT
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_studio_render_jobs_project "
        "ON studio_render_jobs (project_id, created_at DESC);"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_studio_render_jobs_status "
        "ON studio_render_jobs (status, created_at ASC);"
    )
    conn.execute(
        f"""
        CREATE TABLE IF NOT EXISTS studio_ai_jobs (
            id                  TEXT PRIMARY KEY,
            project_id          TEXT REFERENCES studio_projects(id) ON DELETE CASCADE,
            asset_id            TEXT REFERENCES studio_assets(id) ON DELETE CASCADE,
            content_hash        TEXT,
            task_type           TEXT NOT NULL CHECK (task_type IN ({_sql_in_list(V1_TASK_TYPES)})),
            params_hash         TEXT NOT NULL,
            status              TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'cancelled', 'failed')),
            progress            REAL NOT NULL DEFAULT 0.0,
            result_json         TEXT,
            error_code          TEXT,
            error_message       TEXT,
            pid                 INTEGER,
            created_at          TEXT NOT NULL,
            finished_at         TEXT
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_studio_ai_jobs_cache "
        "ON studio_ai_jobs (content_hash, task_type, params_hash, status);"
    )
    conn.execute(
        f"""
        CREATE TABLE IF NOT EXISTS studio_cache_entries (
            cache_key           TEXT PRIMARY KEY,
            category            TEXT NOT NULL CHECK (category IN ({_sql_in_list(V1_CACHE_CATEGORIES)})),
            rel_path            TEXT NOT NULL UNIQUE,
            size_bytes          INTEGER NOT NULL DEFAULT 0,
            last_accessed_at    TEXT NOT NULL,
            created_at          TEXT NOT NULL
        );
        """
    )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_studio_cache_lru ON studio_cache_entries (last_accessed_at ASC);")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_templates (
            id                  TEXT PRIMARY KEY,
            title               TEXT NOT NULL,
            category            TEXT NOT NULL DEFAULT 'general',
            aspect_ratio        TEXT NOT NULL DEFAULT '9:16',
            template_json       TEXT NOT NULL,
            preview_path        TEXT,
            is_builtin          INTEGER NOT NULL DEFAULT 0,
            created_at          TEXT NOT NULL
        );
        """
    )
    _record_schema_version(conn, 1, "studio-v1.0")


def _migrate_v2(conn: sqlite3.Connection) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_color_presets (
            id              TEXT PRIMARY KEY,
            name            TEXT NOT NULL CHECK (length(trim(name)) > 0),
            category        TEXT NOT NULL DEFAULT 'user' CHECK (category IN ('builtin', 'user')),
            color_json      TEXT NOT NULL,
            cube_rel_path   TEXT,
            thumbnail_blob  BLOB,
            is_restricted   INTEGER NOT NULL DEFAULT 0,
            created_at      TEXT NOT NULL,
            updated_at      TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_studio_color_presets_cat "
        "ON studio_color_presets (category, is_restricted, updated_at DESC);"
    )
    _rebuild_studio_ai_jobs(conn, "v2", V2_TASK_TYPES, from_v1=True)
    _rebuild_studio_cache_entries(conn, "v2", V2_CACHE_CATEGORIES, from_v1=True)
    _record_schema_version(conn, 2, "studio-v6.1")


def _migrate_v3(conn: sqlite3.Connection) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_stickers (
            id                  TEXT PRIMARY KEY,
            pack_id             TEXT NOT NULL,
            source_kind         TEXT NOT NULL CHECK (source_kind IN ('builtin_pack', 'user_custom', 'imagex_gif_library')),
            format              TEXT NOT NULL CHECK (format IN ('webp_anim', 'apng', 'gif', 'lottie_json', 'static_png')),
            title_pt            TEXT NOT NULL CHECK (length(trim(title_pt)) > 0),
            title_en            TEXT NOT NULL CHECK (length(trim(title_en)) > 0),
            tags_json           TEXT NOT NULL DEFAULT '[]',
            file_rel_path       TEXT NOT NULL,
            thumb_rel_path      TEXT,
            width               INTEGER NOT NULL CHECK (width > 0),
            height              INTEGER NOT NULL CHECK (height > 0),
            frame_count         INTEGER NOT NULL DEFAULT 1 CHECK (frame_count >= 1),
            natural_duration_us INTEGER NOT NULL DEFAULT 0 CHECK (natural_duration_us >= 0),
            file_size_bytes     INTEGER NOT NULL CHECK (file_size_bytes >= 0),
            sha256              TEXT NOT NULL,
            is_restricted       INTEGER NOT NULL DEFAULT 0,
            created_at          TEXT NOT NULL,
            updated_at          TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_studio_stickers_pack "
        "ON studio_stickers (pack_id, is_restricted, updated_at DESC);"
    )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_studio_stickers_sha ON studio_stickers (sha256);")
    _record_schema_version(conn, 3, "studio-v6.1")


def _migrate_v4(conn: sqlite3.Connection) -> None:
    _rebuild_studio_ai_jobs(conn, "v4", V4_TASK_TYPES)
    _rebuild_studio_cache_entries(conn, "v4", V4_CACHE_CATEGORIES)
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_voice_fx_presets (
            id              TEXT PRIMARY KEY,
            name            TEXT NOT NULL CHECK (length(trim(name)) > 0),
            category        TEXT NOT NULL DEFAULT 'user' CHECK (category IN ('builtin', 'user')),
            params_json     TEXT NOT NULL,
            is_restricted   INTEGER NOT NULL DEFAULT 0,
            created_at      TEXT NOT NULL,
            updated_at      TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_studio_voice_fx_presets_cat "
        "ON studio_voice_fx_presets (category, is_restricted, updated_at DESC);"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_fonts (
            id                  TEXT PRIMARY KEY,
            family_name         TEXT NOT NULL CHECK (length(trim(family_name)) > 0),
            weight              INTEGER NOT NULL DEFAULT 700,
            style               TEXT NOT NULL DEFAULT 'normal' CHECK (style IN ('normal', 'italic')),
            source_kind         TEXT NOT NULL CHECK (source_kind IN ('builtin_ofl', 'user_custom')),
            license_spdx        TEXT NOT NULL DEFAULT 'OFL-1.1',
            ttf_rel_path        TEXT NOT NULL,
            has_msdf_atlas      INTEGER NOT NULL DEFAULT 0,
            msdf_png_rel_path   TEXT,
            msdf_json_rel_path  TEXT,
            sha256              TEXT NOT NULL,
            file_size_bytes     INTEGER NOT NULL CHECK (file_size_bytes >= 0),
            is_restricted       INTEGER NOT NULL DEFAULT 0,
            created_at          TEXT NOT NULL,
            updated_at          TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_studio_fonts_kind "
        "ON studio_fonts (source_kind, is_restricted, family_name);"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_text_presets (
            id                  TEXT PRIMARY KEY,
            name_pt             TEXT NOT NULL CHECK (length(trim(name_pt)) > 0),
            name_en             TEXT NOT NULL CHECK (length(trim(name_en)) > 0),
            category            TEXT NOT NULL CHECK (category IN ('viral_captions', 'karaoke', 'bilingual', 'title_3d', 'lower_third', 'user')),
            style_json          TEXT NOT NULL,
            is_builtin          INTEGER NOT NULL DEFAULT 0,
            is_restricted       INTEGER NOT NULL DEFAULT 0,
            created_at          TEXT NOT NULL,
            updated_at          TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_studio_text_presets_cat "
        "ON studio_text_presets (category, is_restricted, updated_at DESC);"
    )
    _record_schema_version(conn, 4, "studio-v6.6")


def _migrate_v5(conn: sqlite3.Connection) -> None:
    _rebuild_studio_ai_jobs(conn, "v5", V5_TASK_TYPES)
    _rebuild_studio_cache_entries(conn, "v5", V5_CACHE_CATEGORIES)
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_settings (
            key                 TEXT PRIMARY KEY,
            value_json          TEXT NOT NULL,
            updated_at          TEXT NOT NULL
        );
        """
    )
    _ensure_additive_columns(conn, "studio_text_presets", _V5_TEXT_PRESETS_ADDITIVE_COLUMNS)
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_editpilot_sessions (
            id                      TEXT PRIMARY KEY,
            project_id              TEXT NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
            provider                TEXT NOT NULL CHECK (provider IN ('gemini', 'ollama')),
            model_id                TEXT NOT NULL,
            quality_profile         TEXT NOT NULL CHECK (quality_profile IN ('ultra', 'high', 'balanced', 'performance', 'custom')),
            prompt_text             TEXT NOT NULL CHECK (length(trim(prompt_text)) > 0),
            plan_json               TEXT NOT NULL,
            status                  TEXT NOT NULL CHECK (status IN ('planned', 'applying', 'applied', 'reverted', 'failed', 'cancelled')),
            applied_action_ids_json TEXT NOT NULL DEFAULT '[]',
            job_id                  TEXT REFERENCES studio_ai_jobs(id) ON DELETE SET NULL,
            is_restricted           INTEGER NOT NULL DEFAULT 0,
            created_at              TEXT NOT NULL,
            updated_at              TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_studio_editpilot_proj "
        "ON studio_editpilot_sessions (project_id, is_restricted, created_at DESC);"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_ai_writer_docs (
            id                      TEXT PRIMARY KEY,
            project_id              TEXT REFERENCES studio_projects(id) ON DELETE CASCADE,
            doc_kind                TEXT NOT NULL CHECK (doc_kind IN (
                                        'script_short', 'script_long', 'viral_hooks',
                                        'social_metadata', 'auto_chapters', 'script_to_video_storyboard'
                                    )),
            title                   TEXT NOT NULL CHECK (length(trim(title)) > 0),
            language                TEXT NOT NULL DEFAULT 'pt-BR',
            provider                TEXT NOT NULL CHECK (provider IN ('gemini', 'ollama', 'user_manual')),
            model_id                TEXT,
            content_json            TEXT NOT NULL,
            is_restricted           INTEGER NOT NULL DEFAULT 0,
            created_at              TEXT NOT NULL,
            updated_at              TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_studio_ai_writer_proj "
        "ON studio_ai_writer_docs (project_id, doc_kind, is_restricted, updated_at DESC);"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_search_index_meta (
            embedding_space         TEXT PRIMARY KEY,
            vector_dim              INTEGER NOT NULL CHECK (vector_dim > 0),
            dtype                   TEXT NOT NULL CHECK (dtype IN ('float16', 'int8')),
            generation              INTEGER NOT NULL DEFAULT 0,
            total_rows              INTEGER NOT NULL DEFAULT 0,
            tombstone_rows          INTEGER NOT NULL DEFAULT 0,
            npy_rel_path            TEXT NOT NULL,
            updated_at              TEXT NOT NULL
        );
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_search_media_index (
            content_hash            TEXT PRIMARY KEY,
            source_kind             TEXT NOT NULL CHECK (source_kind IN ('video_library', 'album_photo', 'studio_asset')),
            source_id               TEXT NOT NULL,
            media_type              TEXT NOT NULL CHECK (media_type IN ('video', 'photo')),
            title                   TEXT NOT NULL DEFAULT '',
            folder_name             TEXT NOT NULL DEFAULT '',
            album_id                TEXT,
            duration_us             INTEGER NOT NULL DEFAULT 0 CHECK (duration_us >= 0),
            embedding_space         TEXT,
            visual_status           TEXT NOT NULL DEFAULT 'pending' CHECK (visual_status IN ('pending', 'indexing', 'ready', 'failed', 'skipped')),
            speech_status           TEXT NOT NULL DEFAULT 'pending' CHECK (speech_status IN ('pending', 'ready', 'no_audio', 'failed', 'skipped')),
            face_status             TEXT NOT NULL DEFAULT 'disabled' CHECK (face_status IN ('disabled', 'pending', 'ready', 'failed', 'skipped')),
            is_restricted           INTEGER NOT NULL DEFAULT 0,
            error_message           TEXT,
            media_created_at        TEXT,
            indexed_at              TEXT,
            updated_at              TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_search_media_filter "
        "ON studio_search_media_index (is_restricted, media_type, visual_status, folder_name);"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_search_media_source "
        "ON studio_search_media_index (source_kind, source_id);"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_search_visual_frames (
            id                      INTEGER PRIMARY KEY AUTOINCREMENT,
            content_hash            TEXT NOT NULL REFERENCES studio_search_media_index(content_hash) ON DELETE CASCADE,
            embedding_space         TEXT NOT NULL,
            vector_row_id           INTEGER NOT NULL CHECK (vector_row_id >= 0),
            timestamp_us            INTEGER NOT NULL DEFAULT 0 CHECK (timestamp_us >= 0),
            scene_score             REAL NOT NULL DEFAULT 0.0,
            thumb_key               TEXT,
            is_deleted              INTEGER NOT NULL DEFAULT 0
        );
        """
    )
    conn.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_visual_frames_space_row "
        "ON studio_search_visual_frames (embedding_space, vector_row_id);"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_visual_frames_hash "
        "ON studio_search_visual_frames (content_hash, timestamp_us);"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_search_speech_segments (
            id                      INTEGER PRIMARY KEY AUTOINCREMENT,
            content_hash            TEXT NOT NULL REFERENCES studio_search_media_index(content_hash) ON DELETE CASCADE,
            transcript_cache_key    TEXT NOT NULL,
            language                TEXT NOT NULL DEFAULT 'pt',
            start_us                INTEGER NOT NULL CHECK (start_us >= 0),
            end_us                  INTEGER NOT NULL CHECK (end_us >= start_us),
            text_plain              TEXT NOT NULL,
            word_timings_json       TEXT NOT NULL,
            is_restricted           INTEGER NOT NULL DEFAULT 0
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_speech_seg_hash "
        "ON studio_search_speech_segments (content_hash, start_us);"
    )
    conn.execute(
        """
        CREATE VIRTUAL TABLE IF NOT EXISTS studio_search_speech_fts USING fts5(
            text_plain,
            content='studio_search_speech_segments',
            content_rowid='id',
            tokenize='unicode61 remove_diacritics 2'
        );
        """
    )
    conn.execute(
        """
        CREATE TRIGGER IF NOT EXISTS trg_speech_seg_ai AFTER INSERT ON studio_search_speech_segments BEGIN
            INSERT INTO studio_search_speech_fts(rowid, text_plain) VALUES (new.id, new.text_plain);
        END;
        """
    )
    conn.execute(
        """
        CREATE TRIGGER IF NOT EXISTS trg_speech_seg_ad AFTER DELETE ON studio_search_speech_segments BEGIN
            INSERT INTO studio_search_speech_fts(studio_search_speech_fts, rowid, text_plain) VALUES ('delete', old.id, old.text_plain);
        END;
        """
    )
    conn.execute(
        """
        CREATE TRIGGER IF NOT EXISTS trg_speech_seg_au AFTER UPDATE OF text_plain ON studio_search_speech_segments BEGIN
            INSERT INTO studio_search_speech_fts(studio_search_speech_fts, rowid, text_plain) VALUES ('delete', old.id, old.text_plain);
            INSERT INTO studio_search_speech_fts(rowid, text_plain) VALUES (new.id, new.text_plain);
        END;
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_face_clusters (
            id                      TEXT PRIMARY KEY,
            label                   TEXT,
            encoder_model_id        TEXT NOT NULL,
            centroid_blob           BLOB NOT NULL,
            face_count              INTEGER NOT NULL DEFAULT 1,
            safe_face_count         INTEGER NOT NULL DEFAULT 0,
            cover_thumb_rel_path    TEXT,
            safe_cover_thumb_path   TEXT,
            is_hidden               INTEGER NOT NULL DEFAULT 0,
            is_restricted           INTEGER NOT NULL DEFAULT 0,
            created_at              TEXT NOT NULL,
            updated_at              TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_face_clusters_safe "
        "ON studio_face_clusters (is_restricted, is_hidden, face_count DESC);"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_face_occurrences (
            id                      INTEGER PRIMARY KEY AUTOINCREMENT,
            cluster_id              TEXT NOT NULL REFERENCES studio_face_clusters(id) ON DELETE CASCADE,
            content_hash            TEXT NOT NULL REFERENCES studio_search_media_index(content_hash) ON DELETE CASCADE,
            timestamp_us            INTEGER NOT NULL DEFAULT 0,
            bbox_json               TEXT NOT NULL,
            confidence              REAL NOT NULL,
            embedding_blob          BLOB NOT NULL,
            is_restricted           INTEGER NOT NULL DEFAULT 0
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_face_occ_cluster "
        "ON studio_face_occurrences (cluster_id, is_restricted, content_hash);"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_face_occ_hash "
        "ON studio_face_occurrences (content_hash, timestamp_us);"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_long_to_short_runs (
            id                      TEXT PRIMARY KEY,
            source_kind             TEXT NOT NULL CHECK (source_kind IN ('video_library', 'studio_asset')),
            source_id               TEXT NOT NULL,
            content_hash            TEXT NOT NULL,
            params_hash             TEXT NOT NULL,
            config_json             TEXT NOT NULL,
            transcript_cache_key    TEXT,
            smart_shorts_used       INTEGER NOT NULL DEFAULT 0,
            llm_engine_used         TEXT NOT NULL,
            status                  TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'cancelled', 'failed')),
            is_restricted           INTEGER NOT NULL DEFAULT 0,
            created_at              TEXT NOT NULL,
            finished_at             TEXT
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_l2s_runs_hash "
        "ON studio_long_to_short_runs (content_hash, params_hash, status);"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_long_to_short_candidates (
            id                      TEXT PRIMARY KEY,
            run_id                  TEXT NOT NULL REFERENCES studio_long_to_short_runs(id) ON DELETE CASCADE,
            rank_order              INTEGER NOT NULL CHECK (rank_order >= 1),
            start_us                INTEGER NOT NULL CHECK (start_us >= 0),
            end_us                  INTEGER NOT NULL CHECK (end_us > start_us),
            overall_score           REAL NOT NULL,
            hook_score              REAL NOT NULL,
            clarity_score           REAL NOT NULL,
            pacing_score            REAL NOT NULL,
            energy_score            REAL NOT NULL,
            suggested_title         TEXT NOT NULL,
            hook_quote              TEXT NOT NULL DEFAULT '',
            rationale               TEXT NOT NULL DEFAULT '',
            signals_json            TEXT NOT NULL DEFAULT '[]',
            smart_shorts_anchor     TEXT,
            materialized_project_id TEXT REFERENCES studio_projects(id) ON DELETE SET NULL,
            created_at              TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_l2s_cands_run "
        "ON studio_long_to_short_candidates (run_id, rank_order ASC);"
    )
    _record_schema_version(conn, 5, "studio-v7.1")


def _migrate_v6(conn: sqlite3.Connection) -> None:
    _rebuild_studio_ai_jobs(conn, "v6", V6_TASK_TYPES)
    _rebuild_studio_cache_entries(conn, "v6", V6_CACHE_CATEGORIES)
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_easing_presets (
            id              TEXT PRIMARY KEY,
            name            TEXT NOT NULL CHECK (length(trim(name)) > 0),
            category        TEXT NOT NULL CHECK (category IN ('basic', 'cinematic', 'impact', 'spring', 'user')),
            mode            TEXT NOT NULL CHECK (mode IN ('linear', 'hold', 'bezier', 'spring', 'rebound', 'elastic', 'bounce')),
            params_json     TEXT NOT NULL,
            is_builtin      INTEGER NOT NULL DEFAULT 0 CHECK (is_builtin IN (0, 1)),
            is_favorite     INTEGER NOT NULL DEFAULT 0 CHECK (is_favorite IN (0, 1)),
            usage_count     INTEGER NOT NULL DEFAULT 0 CHECK (usage_count >= 0),
            is_restricted   INTEGER NOT NULL DEFAULT 0 CHECK (is_restricted IN (0, 1)),
            created_at      TEXT NOT NULL,
            updated_at      TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_easing_presets_list "
        "ON studio_easing_presets (is_restricted, is_favorite DESC, category, usage_count DESC);"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_animation_favorites (
            animation_id    TEXT PRIMARY KEY,
            category        TEXT NOT NULL CHECK (category IN ('in', 'out', 'combo')),
            is_favorite     INTEGER NOT NULL DEFAULT 0 CHECK (is_favorite IN (0, 1)),
            usage_count     INTEGER NOT NULL DEFAULT 0 CHECK (usage_count >= 0),
            last_used_at    TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_anim_fav_cat "
        "ON studio_animation_favorites (category, is_favorite DESC, usage_count DESC);"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_transition_favorites (
            transition_id               TEXT PRIMARY KEY,
            is_favorite                 INTEGER NOT NULL DEFAULT 1 CHECK (is_favorite IN (0, 1)),
            usage_count                 INTEGER NOT NULL DEFAULT 0 CHECK (usage_count >= 0),
            default_duration_us         INTEGER CHECK (default_duration_us IS NULL OR (default_duration_us >= 100000 AND default_duration_us <= 3000000)),
            default_easing              TEXT CHECK (default_easing IS NULL OR default_easing IN (
                                            'linear', 'ease_in', 'ease_out', 'ease_in_out',
                                            'bezier', 'rebound', 'spring', 'elastic', 'bounce'
                                        )),
            default_bezier_json         TEXT,
            default_easing_preset_id    TEXT REFERENCES studio_easing_presets(id) ON DELETE SET NULL,
            default_params_json         TEXT NOT NULL DEFAULT '{}',
            default_audio_crossfade     TEXT NOT NULL DEFAULT 'equal_power' CHECK (default_audio_crossfade IN ('equal_power', 'linear', 'none')),
            updated_at                  TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_studio_trans_fav_sort "
        "ON studio_transition_favorites (is_favorite DESC, usage_count DESC, updated_at DESC);"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_splitscreen_presets (
            id                          TEXT PRIMARY KEY,
            name                        TEXT NOT NULL CHECK (length(trim(name)) > 0),
            category                    TEXT NOT NULL CHECK (category IN ('2up', '3up', 'multicam', 'pip', 'device_frame', 'user')),
            slot_count                  INTEGER NOT NULL CHECK (slot_count >= 2 AND slot_count <= 6),
            layout_json                 TEXT NOT NULL,
            is_builtin                  INTEGER NOT NULL DEFAULT 0 CHECK (is_builtin IN (0, 1)),
            is_favorite                 INTEGER NOT NULL DEFAULT 0 CHECK (is_favorite IN (0, 1)),
            usage_count                 INTEGER NOT NULL DEFAULT 0 CHECK (usage_count >= 0),
            is_restricted               INTEGER NOT NULL DEFAULT 0 CHECK (is_restricted IN (0, 1)),
            created_at                  TEXT NOT NULL,
            updated_at                  TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_studio_split_presets_cat "
        "ON studio_splitscreen_presets (category, is_restricted, is_favorite DESC, usage_count DESC);"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_design_documents (
            id                  TEXT PRIMARY KEY,
            linked_project_id   TEXT REFERENCES studio_projects(id) ON DELETE SET NULL,
            mode                TEXT NOT NULL CHECK (mode IN ('thumbnail', 'meme', 'enhance', 'collage')),
            title               TEXT NOT NULL CHECK (length(trim(title)) > 0),
            canvas_preset_id    TEXT NOT NULL,
            width               INTEGER NOT NULL CHECK (width BETWEEN 256 AND 8192),
            height              INTEGER NOT NULL CHECK (height BETWEEN 256 AND 8192),
            spec_json           TEXT NOT NULL,
            thumbnail_rel_path  TEXT,
            is_restricted       INTEGER NOT NULL DEFAULT 0 CHECK (is_restricted IN (0, 1)),
            revision            INTEGER NOT NULL DEFAULT 1,
            created_at          TEXT NOT NULL,
            updated_at          TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_design_docs_list "
        "ON studio_design_documents (is_restricted, mode, updated_at DESC);"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_design_docs_project "
        "ON studio_design_documents (linked_project_id, updated_at DESC);"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_design_templates (
            id                  TEXT PRIMARY KEY,
            mode                TEXT NOT NULL CHECK (mode IN ('thumbnail', 'meme', 'collage')),
            category            TEXT NOT NULL,
            name_pt             TEXT NOT NULL,
            name_en             TEXT NOT NULL,
            source_kind         TEXT NOT NULL CHECK (source_kind IN ('builtin', 'user_custom')),
            spec_template_json  TEXT NOT NULL,
            preview_rel_path    TEXT,
            is_favorite         INTEGER NOT NULL DEFAULT 0 CHECK (is_favorite IN (0, 1)),
            usage_count         INTEGER NOT NULL DEFAULT 0 CHECK (usage_count >= 0),
            is_restricted       INTEGER NOT NULL DEFAULT 0 CHECK (is_restricted IN (0, 1)),
            created_at          TEXT NOT NULL,
            updated_at          TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_design_templates_cat "
        "ON studio_design_templates (mode, is_restricted, is_favorite DESC, usage_count DESC);"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_design_exports (
            id                  TEXT PRIMARY KEY,
            design_doc_id       TEXT REFERENCES studio_design_documents(id) ON DELETE SET NULL,
            job_id              TEXT REFERENCES studio_ai_jobs(id) ON DELETE SET NULL,
            format              TEXT NOT NULL CHECK (format IN ('png', 'jpg', 'webp', 'mp4', 'gif', 'zip')),
            width               INTEGER NOT NULL CHECK (width > 0),
            height              INTEGER NOT NULL CHECK (height > 0),
            size_bytes          INTEGER NOT NULL CHECK (size_bytes >= 0),
            fit_youtube_2mb     INTEGER NOT NULL DEFAULT 0 CHECK (fit_youtube_2mb IN (0, 1)),
            output_rel_path     TEXT NOT NULL,
            is_restricted       INTEGER NOT NULL DEFAULT 0 CHECK (is_restricted IN (0, 1)),
            created_at          TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_design_exports_doc "
        "ON studio_design_exports (design_doc_id, is_restricted, created_at DESC);"
    )
    _record_schema_version(conn, 6, "studio-v8.1")


def _migrate_v7(conn: sqlite3.Connection) -> None:
    _rebuild_studio_ai_jobs(conn, "v7", V7_TASK_TYPES)
    _rebuild_studio_cache_entries(conn, "v7", V7_CACHE_CATEGORIES)
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_export_queue (
            id                  TEXT PRIMARY KEY,
            batch_id            TEXT,
            project_id          TEXT NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
            sequence_id         TEXT NOT NULL DEFAULT 'seq_main',
            job_id              TEXT NOT NULL UNIQUE,
            idempotency_key     TEXT,
            export_kind         TEXT NOT NULL CHECK (export_kind IN (
                                    'video', 'gif_pro', 'audio_only', 'subtitle_standalone', 'nle_interchange'
                                )),
            preset_label        TEXT NOT NULL,
            request_json        TEXT NOT NULL,
            priority            INTEGER NOT NULL DEFAULT 100,
            status              TEXT NOT NULL CHECK (status IN (
                                    'queued', 'paused', 'running', 'completed', 'cancelled', 'failed'
                                )),
            progress            REAL NOT NULL DEFAULT 0.0 CHECK (progress >= 0.0 AND progress <= 1.0),
            fps                 REAL,
            speed               REAL,
            eta_seconds         INTEGER,
            output_rel_path     TEXT,
            output_size_bytes   INTEGER CHECK (output_size_bytes IS NULL OR output_size_bytes >= 0),
            exported_video_id   TEXT,
            compatibility_json  TEXT,
            error_code          TEXT,
            error_message       TEXT,
            pid                 INTEGER,
            is_restricted       INTEGER NOT NULL DEFAULT 0 CHECK (is_restricted IN (0, 1)),
            created_at          TEXT NOT NULL,
            started_at          TEXT,
            finished_at         TEXT
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_export_queue_order "
        "ON studio_export_queue (status, priority ASC, created_at ASC);"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_export_queue_batch "
        "ON studio_export_queue (batch_id, created_at ASC);"
    )
    conn.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_export_queue_idempotency "
        "ON studio_export_queue (idempotency_key) WHERE idempotency_key IS NOT NULL;"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_media_folders (
            id              TEXT PRIMARY KEY,
            project_id      TEXT NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
            parent_id       TEXT REFERENCES studio_media_folders(id) ON DELETE CASCADE,
            name            TEXT NOT NULL CHECK (length(trim(name)) > 0),
            color_label     TEXT NOT NULL DEFAULT 'none' CHECK (color_label IN ('none','red','orange','yellow','green','cyan','blue','purple')),
            sort_order      INTEGER NOT NULL DEFAULT 0,
            created_at      TEXT NOT NULL,
            updated_at      TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_media_folders_proj "
        "ON studio_media_folders (project_id, parent_id, sort_order);"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_media_tags (
            id              TEXT PRIMARY KEY,
            project_id      TEXT REFERENCES studio_projects(id) ON DELETE CASCADE,
            name            TEXT NOT NULL CHECK (length(trim(name)) > 0),
            color_label     TEXT NOT NULL DEFAULT 'blue' CHECK (color_label IN ('none','red','orange','yellow','green','cyan','blue','purple')),
            created_at      TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_media_tags_unique "
        "ON studio_media_tags (COALESCE(project_id, '__global__'), lower(name));"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_asset_tags (
            asset_id        TEXT NOT NULL REFERENCES studio_assets(id) ON DELETE CASCADE,
            tag_id          TEXT NOT NULL REFERENCES studio_media_tags(id) ON DELETE CASCADE,
            created_at      TEXT NOT NULL,
            PRIMARY KEY (asset_id, tag_id)
        );
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_smart_folders (
            id              TEXT PRIMARY KEY,
            project_id      TEXT REFERENCES studio_projects(id) ON DELETE CASCADE,
            name            TEXT NOT NULL CHECK (length(trim(name)) > 0),
            preset_kind     TEXT NOT NULL DEFAULT 'custom',
            rules_json      TEXT NOT NULL,
            is_builtin      INTEGER NOT NULL DEFAULT 0 CHECK (is_builtin IN (0, 1)),
            sort_order      INTEGER NOT NULL DEFAULT 0,
            created_at      TEXT NOT NULL,
            updated_at      TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_smart_folders_proj "
        "ON studio_smart_folders (project_id, sort_order);"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_project_snapshots (
            id                  TEXT PRIMARY KEY,
            project_id          TEXT NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
            label               TEXT NOT NULL,
            trigger_kind        TEXT NOT NULL CHECK (trigger_kind IN ('manual', 'auto_interval', 'pre_sync_restore', 'pre_rollback')),
            base_revision       INTEGER NOT NULL,
            device_id           TEXT NOT NULL DEFAULT 'desktop',
            spec_json           TEXT NOT NULL,
            diff_summary_json   TEXT NOT NULL DEFAULT '{}',
            is_restricted       INTEGER NOT NULL DEFAULT 0 CHECK (is_restricted IN (0, 1)),
            created_at          TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_project_snapshots_proj "
        "ON studio_project_snapshots (project_id, created_at DESC);"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_audio_library_items (
            id                  TEXT PRIMARY KEY,
            title               TEXT NOT NULL CHECK (length(trim(title)) > 0),
            category            TEXT NOT NULL CHECK (category IN ('whoosh', 'riser', 'impact', 'ui', 'foley', 'ambience', 'music')),
            source_kind         TEXT NOT NULL CHECK (source_kind IN ('builtin', 'user_pack')),
            pack_name           TEXT,
            rel_path            TEXT NOT NULL,
            content_hash        TEXT NOT NULL UNIQUE,
            duration_us         INTEGER NOT NULL CHECK (duration_us > 0),
            sample_rate         INTEGER NOT NULL DEFAULT 48000,
            channels            INTEGER NOT NULL DEFAULT 2,
            bpm                 REAL,
            waveform_peaks_blob BLOB,
            tags_json           TEXT NOT NULL DEFAULT '[]',
            license_tier        TEXT NOT NULL DEFAULT 'royalty_free_builtin'
                                CHECK (license_tier IN ('royalty_free_builtin', 'user_imported', 'music_hub_personal', 'licensed_commercial')),
            license_note        TEXT,
            is_favorite         INTEGER NOT NULL DEFAULT 0 CHECK (is_favorite IN (0, 1)),
            usage_count         INTEGER NOT NULL DEFAULT 0 CHECK (usage_count >= 0),
            is_restricted       INTEGER NOT NULL DEFAULT 0 CHECK (is_restricted IN (0, 1)),
            created_at          TEXT NOT NULL,
            updated_at          TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_audio_lib_cat "
        "ON studio_audio_library_items (category, is_restricted, is_favorite DESC, usage_count DESC);"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_preflight_reports (
            id                  TEXT PRIMARY KEY,
            project_id          TEXT NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
            job_id              TEXT REFERENCES studio_ai_jobs(id) ON DELETE SET NULL,
            status              TEXT NOT NULL CHECK (status IN ('passed', 'warnings', 'critical')),
            integrated_lufs     REAL,
            lra_lu              REAL,
            true_peak_dbtp      REAL,
            issues_json         TEXT NOT NULL,
            privacy_scrubber    TEXT NOT NULL DEFAULT 'strip_all' CHECK (privacy_scrubber IN ('strip_all', 'clean_inject', 'preserve')),
            created_at          TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_qc_reports_proj "
        "ON studio_preflight_reports (project_id, created_at DESC);"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_user_presets (
            id                  TEXT PRIMARY KEY,
            name                TEXT NOT NULL CHECK (length(trim(name)) > 0),
            preset_type         TEXT NOT NULL CHECK (preset_type IN (
                                    'export_profile', 'animation_combo', 'transition_bundle',
                                    'color_lut', 'text_style', 'design_template'
                                )),
            source_table        TEXT,
            source_preset_id    TEXT,
            category            TEXT NOT NULL DEFAULT 'user',
            payload_json        TEXT NOT NULL DEFAULT '{}',
            preview_rel_path    TEXT,
            is_favorite         INTEGER NOT NULL DEFAULT 0 CHECK (is_favorite IN (0, 1)),
            usage_count         INTEGER NOT NULL DEFAULT 0 CHECK (usage_count >= 0),
            is_restricted       INTEGER NOT NULL DEFAULT 0 CHECK (is_restricted IN (0, 1)),
            created_at          TEXT NOT NULL,
            updated_at          TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_user_presets_type "
        "ON studio_user_presets (preset_type, is_restricted, is_favorite DESC, usage_count DESC);"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_brand_kits (
            id                          TEXT PRIMARY KEY,
            name                        TEXT NOT NULL CHECK (length(trim(name)) > 0),
            colors_json                 TEXT NOT NULL,
            fonts_json                  TEXT NOT NULL,
            logo_asset_id               TEXT REFERENCES studio_assets(id) ON DELETE SET NULL,
            watermark_config_json       TEXT NOT NULL DEFAULT '{}',
            default_lut_preset_id       TEXT REFERENCES studio_color_presets(id) ON DELETE SET NULL,
            default_export_preset_id    TEXT REFERENCES studio_user_presets(id) ON DELETE SET NULL,
            linked_design_template_id   TEXT REFERENCES studio_design_templates(id) ON DELETE SET NULL,
            is_default                  INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
            is_restricted               INTEGER NOT NULL DEFAULT 0 CHECK (is_restricted IN (0, 1)),
            created_at                  TEXT NOT NULL,
            updated_at                  TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_brand_kits_default "
        "ON studio_brand_kits (is_restricted, is_default DESC, updated_at DESC);"
    )
    _ensure_additive_columns(conn, "studio_assets", _V7_STUDIO_ASSETS_ADDITIVE_COLUMNS)
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_studio_assets_phash "
        "ON studio_assets (project_id, perceptual_hash);"
    )
    _record_schema_version(conn, 7, "studio-v10.0")


def _migrate_v8(conn: sqlite3.Connection) -> None:
    _rebuild_studio_ai_jobs(conn, "v8", V8_TASK_TYPES)
    _rebuild_studio_cache_entries(conn, "v8", V8_CACHE_CATEGORIES)
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_hook_variations (
            id                  TEXT PRIMARY KEY,
            project_id          TEXT NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
            sequence_id         TEXT NOT NULL DEFAULT 'seq_main',
            label               TEXT NOT NULL CHECK (length(trim(label)) > 0),
            hook_window_end_us  INTEGER NOT NULL DEFAULT 3000000 CHECK (hook_window_end_us > 0),
            override_json       TEXT NOT NULL,
            cover_template_id   TEXT REFERENCES studio_design_templates(id) ON DELETE SET NULL,
            last_batch_id       TEXT,
            sort_order          INTEGER NOT NULL DEFAULT 0,
            is_restricted       INTEGER NOT NULL DEFAULT 0 CHECK (is_restricted IN (0, 1)),
            created_at          TEXT NOT NULL,
            updated_at          TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_hook_variations_proj "
        "ON studio_hook_variations (project_id, sequence_id, sort_order);"
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_multicam_groups (
            id                  TEXT PRIMARY KEY,
            project_id          TEXT NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
            sequence_id         TEXT NOT NULL DEFAULT 'seq_main',
            split_group_id      TEXT,
            reference_clip_id   TEXT NOT NULL,
            offsets_json        TEXT NOT NULL,
            sync_method         TEXT NOT NULL DEFAULT 'gcc_phat_8khz' CHECK (sync_method IN ('gcc_phat_8khz', 'manual')),
            created_at          TEXT NOT NULL,
            updated_at          TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_multicam_groups_proj "
        "ON studio_multicam_groups (project_id, sequence_id);"
    )
    _ensure_additive_columns(conn, "studio_assets", _V8_STUDIO_ASSETS_ADDITIVE_COLUMNS)
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_studio_assets_origin "
        "ON studio_assets (project_id, origin);"
    )
    _record_schema_version(conn, 8, "studio-v11.0")


def _migrate_v9(conn: sqlite3.Connection) -> None:
    _ensure_additive_columns(conn, "studio_assets", V9_STUDIO_ASSETS_ADDITIVE_COLUMNS)
    _ensure_additive_columns(conn, "studio_render_jobs", V9_RENDER_JOBS_ADDITIVE_COLUMNS)
    _rebuild_studio_ai_jobs(conn, "v9", V9_TASK_TYPES)
    _rebuild_studio_cache_entries(conn, "v9", V9_CACHE_CATEGORIES)

    # 1/5: Sec 44 + RT-07 persistent capability probe cache
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_runtime_capabilities (
            probe_fingerprint   TEXT PRIMARY KEY,
            ffmpeg_profile      TEXT NOT NULL CHECK (ffmpeg_profile IN ('bundled_essentials', 'ffmpeg_full', 'env', 'system_path', 'imageio_ffmpeg')),
            ffmpeg_version      TEXT NOT NULL,
            ffmpeg_bin_sha256   TEXT NOT NULL,
            gpu_signature       TEXT NOT NULL DEFAULT '',
            capabilities_json   TEXT NOT NULL,
            probe_duration_ms   INTEGER NOT NULL DEFAULT 0,
            probed_at           TEXT NOT NULL
        );
        """
    )
    # 2/5: Sec 44 CodecInstallCenter managed components
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_codec_components (
            component_id        TEXT PRIMARY KEY,
            version             TEXT NOT NULL,
            status              TEXT NOT NULL CHECK (status IN ('not_installed', 'installing', 'installed', 'active', 'failed', 'pending_removal')),
            install_dir         TEXT,
            archive_sha256      TEXT NOT NULL,
            size_bytes          INTEGER NOT NULL DEFAULT 0,
            last_error          TEXT,
            installed_at        TEXT,
            updated_at          TEXT NOT NULL
        );
        """
    )
    # 3/5: RT-08 resumable chunked upload sessions (up to 32 GB)
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_upload_sessions (
            id                  TEXT PRIMARY KEY,
            project_id          TEXT NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
            client_fingerprint  TEXT NOT NULL,
            filename            TEXT NOT NULL,
            mime_type           TEXT NOT NULL DEFAULT 'application/octet-stream',
            total_bytes         INTEGER NOT NULL CHECK (total_bytes > 0),
            chunk_size          INTEGER NOT NULL CHECK (chunk_size >= 1048576),
            total_chunks        INTEGER NOT NULL CHECK (total_chunks > 0),
            received_bitmap_hex TEXT NOT NULL DEFAULT '',
            part_path           TEXT NOT NULL,
            sha256_expected     TEXT,
            status              TEXT NOT NULL DEFAULT 'in_progress'
                                CHECK (status IN ('in_progress', 'completing', 'completed', 'aborted', 'expired')),
            expires_at          TEXT NOT NULL,
            created_at          TEXT NOT NULL,
            updated_at          TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_upload_sessions_proj "
        "ON studio_upload_sessions (project_id, client_fingerprint, status);"
    )
    # 4/5: RT-08 multi-device / multi-tab soft lease locks (TTL 45s)
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_project_locks (
            project_id          TEXT PRIMARY KEY REFERENCES studio_projects(id) ON DELETE CASCADE,
            device_id           TEXT NOT NULL,
            device_label        TEXT NOT NULL,
            tab_id              TEXT NOT NULL,
            acquired_at         TEXT NOT NULL,
            expires_at          TEXT NOT NULL
        );
        """
    )
    # 5/5: RT-12 dense blob sidecars (keeps project.json < 250 KB)
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS studio_project_sidecars (
            id                  TEXT PRIMARY KEY,
            project_id          TEXT NOT NULL REFERENCES studio_projects(id) ON DELETE CASCADE,
            kind                TEXT NOT NULL CHECK (kind IN ('word_timings', 'motion_track', 'face_mesh', 'audio_envelope', 'depth_meta')),
            rel_path            TEXT NOT NULL UNIQUE,
            size_bytes          INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
            updated_at          TEXT NOT NULL
        );
        """
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_project_sidecars_proj "
        "ON studio_project_sidecars (project_id, kind);"
    )
    # Additive indexes on studio_assets
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_studio_assets_phash "
        "ON studio_assets (project_id, perceptual_hash);"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_studio_assets_origin "
        "ON studio_assets (project_id, origin);"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_studio_assets_playable "
        "ON studio_assets (project_id, browser_playable, has_alpha);"
    )
    _record_schema_version(conn, 9, "studio-v12.0")


_MIGRATION_STEPS: dict[int, Callable[[sqlite3.Connection], None]] = {
    1: _migrate_v1,
    2: _migrate_v2,
    3: _migrate_v3,
    4: _migrate_v4,
    5: _migrate_v5,
    6: _migrate_v6,
    7: _migrate_v7,
    8: _migrate_v8,
    9: _migrate_v9,
}

_FK_REBUILD_VERSIONS: frozenset[int] = frozenset({2, 4, 5, 6, 7, 8, 9})


def init_studio_db(
    db_path: str | os.PathLike[str] | None = None,
    *,
    target_version: int = LATEST_SCHEMA_VERSION,
) -> dict[str, Any]:
    """Initialize and migrate the IMAGEX Studio SQLite database idempotently up to ``target_version``.

    Creates an automatic ``.bak`` backup before upgrading an existing database from an older version.
    """
    if target_version < 1 or target_version > LATEST_SCHEMA_VERSION:
        raise ValueError(f"target_version must be between 1 and {LATEST_SCHEMA_VERSION}, got {target_version}")

    db_file = Path(db_path) if db_path is not None else get_studio_db_path()
    existed_before = db_file.exists() and db_file.stat().st_size > 0
    db_file.parent.mkdir(parents=True, exist_ok=True)

    conn = open_studio_connection(db_file, autocommit=True)
    backup_path: Path | None = None
    applied_versions: list[int] = []

    try:
        current_version = _get_current_schema_version(conn)
        if existed_before and 0 < current_version < target_version:
            backup_path = _create_migration_backup(conn, db_file, current_version)

        for next_version in range(current_version + 1, target_version + 1):
            step = _MIGRATION_STEPS[next_version]
            disable_fk = next_version in _FK_REBUILD_VERSIONS
            if disable_fk:
                conn.execute("PRAGMA foreign_keys = OFF;")
            conn.execute("BEGIN IMMEDIATE;")
            try:
                step(conn)
                conn.execute("COMMIT;")
            except Exception:
                conn.execute("ROLLBACK;")
                raise
            finally:
                if disable_fk:
                    conn.execute("PRAGMA foreign_keys = ON;")

            fk_violations = conn.execute("PRAGMA foreign_key_check;").fetchall()
            if fk_violations:
                raise sqlite3.IntegrityError(
                    f"Foreign key check failed after migration v{next_version}: {fk_violations}"
                )
            applied_versions.append(next_version)

        final_version = _get_current_schema_version(conn)
        journal_row = conn.execute("PRAGMA journal_mode;").fetchone()
        journal_mode = str(journal_row[0]).lower() if journal_row is not None else "unknown"

        return {
            "status": "migrated" if applied_versions else "up_to_date",
            "db_path": str(db_file),
            "previous_version": current_version,
            "schema_version": final_version,
            "applied_versions": applied_versions,
            "backup_path": str(backup_path) if backup_path is not None else None,
            "journal_mode": journal_mode,
        }
    finally:
        conn.close()
