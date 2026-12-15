"""Tests for IMAGEX Studio SQLite migrations v1..v9 (IND-01) and filesystem resilience (RT-05, RT-18)."""
from __future__ import annotations

import os
from pathlib import Path
import re
import sqlite3
import tempfile
import threading
import pytest

from src.server.studio.fs_utils import (
    ActiveFileLeaseRegistry,
    atomic_replace_win32,
    build_isolated_subprocess_env,
    ensure_studio_dirs,
    get_studio_temp_dir,
    safe_resolve_under,
    safe_unlink_or_tombstone,
    sweep_tombstones,
    tombstone_path_for,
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


def _insert_sample_project(conn: sqlite3.Connection, project_id: str = "proj_001") -> None:
    conn.execute(
        """
        INSERT INTO studio_projects (
            id, title, width, height, fps_num, fps_den, aspect_ratio, duration_us,
            safe_mode_tag, project_json, revision, created_at, updated_at
        ) VALUES (
            ?, 'Demo Project', 1080, 1920, 30, 1, '9:16', 10000000,
            'standard', '{}', 1, '2026-12-15T12:00:00Z', '2026-12-15T12:00:00Z'
        );
        """,
        (project_id,),
    )


def _insert_sample_asset(
    conn: sqlite3.Connection,
    asset_id: str = "asset_001",
    project_id: str = "proj_001",
) -> None:
    conn.execute(
        """
        INSERT INTO studio_assets (
            id, project_id, source_kind, source_ref, media_type, status,
            created_at, updated_at
        ) VALUES (
            ?, ?, 'local_upload', 'clip.mp4', 'video', 'ready',
            '2026-12-15T12:00:00Z', '2026-12-15T12:00:00Z'
        );
        """,
        (asset_id, project_id),
    )


# ---------------------------------------------------------------------------
# Database Migration Tests (v0 -> v9, v1 -> v9, Idempotency, Integrity)
# ---------------------------------------------------------------------------


def test_clean_migration_v0_to_v9_and_pragmas(tmp_path: Path) -> None:
    db_path = tmp_path / "data" / "studio" / "studio.db"
    result = init_studio_db(db_path)

    assert result["status"] == "migrated"
    assert result["previous_version"] == 0
    assert result["schema_version"] == LATEST_SCHEMA_VERSION == 9
    assert result["applied_versions"] == list(range(1, 10))
    assert result["backup_path"] is None
    assert result["journal_mode"] == "wal"

    conn = open_studio_connection(db_path)
    try:
        assert conn.execute("PRAGMA journal_mode;").fetchone()[0].lower() == "wal"
        assert conn.execute("PRAGMA foreign_keys;").fetchone()[0] == 1
        assert conn.execute("PRAGMA busy_timeout;").fetchone()[0] == 5000
        assert conn.execute("PRAGMA foreign_key_check;").fetchall() == []
        assert conn.execute("PRAGMA integrity_check;").fetchone()[0] == "ok"
    finally:
        conn.close()

    busy, _log, _ckpt = wal_checkpoint(db_path)
    assert busy == 0
    assert wal_checkpoint(tmp_path / "nonexistent.db") == (0, 0, 0)


def test_incremental_upgrade_v1_to_v9_creates_bak_and_preserves_data(tmp_path: Path) -> None:
    db_path = tmp_path / "studio.db"
    v1_result = init_studio_db(db_path, target_version=1)
    assert v1_result["schema_version"] == 1
    assert v1_result["backup_path"] is None

    conn = open_studio_connection(db_path)
    try:
        _insert_sample_project(conn, "proj_legacy")
        _insert_sample_asset(conn, "asset_legacy", "proj_legacy")
        conn.execute(
            """
            INSERT INTO studio_render_jobs (
                id, project_id, idempotency_key, status, preset_json, project_revision,
                progress, current_stage, created_at
            ) VALUES (
                'rjob_legacy', 'proj_legacy', 'idem_1', 'completed', '{}', 1,
                1.0, 'completed', '2026-12-15T12:00:00Z'
            );
            """
        )
        conn.execute(
            """
            INSERT INTO studio_ai_jobs (
                id, project_id, asset_id, content_hash, task_type, params_hash,
                status, progress, created_at
            ) VALUES (
                'ajob_legacy', 'proj_legacy', 'asset_legacy', 'abc123', 'transcribe', 'p1',
                'completed', 1.0, '2026-12-15T12:00:00Z'
            );
            """
        )
        conn.execute(
            """
            INSERT INTO studio_cache_entries (
                cache_key, category, rel_path, size_bytes, last_accessed_at, created_at
            ) VALUES (
                'proxy_720p:abc123', 'proxy_720p', 'proxies/abc123_720p.mp4', 1024,
                '2026-12-15T12:00:00Z', '2026-12-15T12:00:00Z'
            );
            """
        )
        conn.commit()
    finally:
        conn.close()

    upgrade_result = init_studio_db(db_path)
    assert upgrade_result["status"] == "migrated"
    assert upgrade_result["previous_version"] == 1
    assert upgrade_result["schema_version"] == 9
    assert upgrade_result["applied_versions"] == list(range(2, 10))

    backup_path_str = upgrade_result["backup_path"]
    assert backup_path_str is not None
    backup_path = Path(backup_path_str)
    assert backup_path.exists()
    assert backup_path.suffix == ".bak"

    # Verify backup is a valid v1 snapshot
    bak_conn = sqlite3.connect(str(backup_path))
    try:
        bak_ver = bak_conn.execute("SELECT MAX(version) FROM studio_schema_meta;").fetchone()[0]
        assert bak_ver == 1
        bak_proj = bak_conn.execute("SELECT id FROM studio_projects WHERE id = 'proj_legacy';").fetchone()
        assert bak_proj is not None
    finally:
        bak_conn.close()

    # Verify upgraded v9 database preserved all v1 rows and passes integrity checks
    conn = open_studio_connection(db_path)
    try:
        assert conn.execute("PRAGMA foreign_key_check;").fetchall() == []
        assert conn.execute("PRAGMA integrity_check;").fetchone()[0] == "ok"

        ai_row = conn.execute(
            "SELECT id, task_type, model_id FROM studio_ai_jobs WHERE id = 'ajob_legacy';"
        ).fetchone()
        assert ai_row is not None
        assert ai_row["task_type"] == "transcribe"
        assert ai_row["model_id"] is None

        cache_row = conn.execute(
            "SELECT cache_key, category, pinned_until FROM studio_cache_entries WHERE cache_key = 'proxy_720p:abc123';"
        ).fetchone()
        assert cache_row is not None
        assert cache_row["category"] == "proxy_720p"
        assert cache_row["pinned_until"] is None
    finally:
        conn.close()


def test_init_studio_db_is_idempotent(tmp_path: Path) -> None:
    db_path = tmp_path / "studio.db"
    first = init_studio_db(db_path)
    second = init_studio_db(db_path)

    assert first["status"] == "migrated"
    assert second["status"] == "up_to_date"
    assert second["previous_version"] == 9
    assert second["schema_version"] == 9
    assert second["applied_versions"] == []
    assert second["backup_path"] is None


def test_v9_all_57_task_types_accepted_and_invalid_rejected(tmp_path: Path) -> None:
    assert len(V9_TASK_TYPES) == 57
    assert len(set(V9_TASK_TYPES)) == 57

    db_path = tmp_path / "studio.db"
    init_studio_db(db_path)

    conn = open_studio_connection(db_path)
    try:
        _insert_sample_project(conn)
        _insert_sample_asset(conn)
        for idx, task_type in enumerate(V9_TASK_TYPES):
            conn.execute(
                """
                INSERT INTO studio_ai_jobs (
                    id, project_id, asset_id, content_hash, task_type, params_hash,
                    status, progress, created_at
                ) VALUES (
                    ?, 'proj_001', 'asset_001', 'hash_1', ?, 'params_1',
                    'queued', 0.0, '2026-12-15T12:00:00Z'
                );
                """,
                (f"ajob_{idx:03d}", task_type),
            )
        conn.commit()

        count = conn.execute("SELECT COUNT(id) FROM studio_ai_jobs;").fetchone()[0]
        assert count == 57

        for invalid_task in ("invalid_task_type_xyz", "silence_cut", ""):
            with pytest.raises(sqlite3.IntegrityError):
                conn.execute(
                    """
                    INSERT INTO studio_ai_jobs (
                        id, project_id, asset_id, content_hash, task_type, params_hash,
                        status, progress, created_at
                    ) VALUES (
                        'ajob_bad', 'proj_001', 'asset_001', 'hash_1', ?, 'params_1',
                        'queued', 0.0, '2026-12-15T12:00:00Z'
                    );
                    """,
                    (invalid_task,),
                )
    finally:
        conn.close()


def test_v9_all_37_cache_categories_accepted_and_invalid_rejected(tmp_path: Path) -> None:
    assert len(V9_CACHE_CATEGORIES) == 37
    assert len(set(V9_CACHE_CATEGORIES)) == 37

    db_path = tmp_path / "studio.db"
    init_studio_db(db_path)

    conn = open_studio_connection(db_path)
    try:
        for idx, category in enumerate(V9_CACHE_CATEGORIES):
            conn.execute(
                """
                INSERT INTO studio_cache_entries (
                    cache_key, category, rel_path, size_bytes, last_accessed_at, created_at
                ) VALUES (
                    ?, ?, ?, 128, '2026-12-15T12:00:00Z', '2026-12-15T12:00:00Z'
                );
                """,
                (f"key_{idx:03d}", category, f"{category}/item_{idx:03d}.bin"),
            )
        conn.commit()

        count = conn.execute("SELECT COUNT(cache_key) FROM studio_cache_entries;").fetchone()[0]
        assert count == 37

        for invalid_cat in ("sticker_render", "audio_stem", "unknown_category_xyz"):
            with pytest.raises(sqlite3.IntegrityError):
                conn.execute(
                    """
                    INSERT INTO studio_cache_entries (
                        cache_key, category, rel_path, size_bytes, last_accessed_at, created_at
                    ) VALUES (
                        'key_bad', ?, 'bad/item.bin', 10, '2026-12-15T12:00:00Z', '2026-12-15T12:00:00Z'
                    );
                    """,
                    (invalid_cat,),
                )
    finally:
        conn.close()


def test_v9_new_tables_and_additive_columns(tmp_path: Path) -> None:
    assert len(V9_NEW_TABLES) == 5
    assert len(V9_STUDIO_ASSETS_ADDITIVE_COLUMNS) == 26
    assert len(V9_RENDER_JOBS_ADDITIVE_COLUMNS) == 1

    db_path = tmp_path / "studio.db"
    init_studio_db(db_path)

    conn = open_studio_connection(db_path)
    try:
        tables = {
            row[0]
            for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table';").fetchall()
        }
        for table_name in V9_NEW_TABLES:
            assert table_name in tables

        asset_cols = {
            row[1] for row in conn.execute("PRAGMA table_info(studio_assets);").fetchall()
        }
        for col_name, _col_def in V9_STUDIO_ASSETS_ADDITIVE_COLUMNS:
            assert col_name in asset_cols
        assert "error_code" in asset_cols
        assert "derived_image_path" in asset_cols
        assert "proxy_stacked_alpha_path" in asset_cols
        assert "audio_stream_path" in asset_cols

        render_cols = {
            row[1] for row in conn.execute("PRAGMA table_info(studio_render_jobs);").fetchall()
        }
        assert "diagnostic_json" in render_cols

        upload_cols = {
            row[1] for row in conn.execute("PRAGMA table_info(studio_upload_sessions);").fetchall()
        }
        assert "sha256_expected" in upload_cols

        # Smoke-test inserts into all 5 new v9 tables with FKs active
        _insert_sample_project(conn, "proj_v9")
        conn.execute(
            """
            INSERT INTO studio_runtime_capabilities (
                probe_fingerprint, ffmpeg_profile, ffmpeg_version, ffmpeg_bin_sha256,
                gpu_signature, capabilities_json, probe_duration_ms, probed_at
            ) VALUES (
                'fp_001', 'bundled_essentials', '9.0.2', 'a' || '0',
                'amd_vega8', '{}', 42, '2026-12-15T12:00:00Z'
            );
            """
        )
        conn.execute(
            """
            INSERT INTO studio_codec_components (
                component_id, version, status, archive_sha256, size_bytes, updated_at
            ) VALUES (
                'ffmpeg_full', '9.0.2', 'not_installed', 'deadbeef', 0, '2026-12-15T12:00:00Z'
            );
            """
        )
        conn.execute(
            """
            INSERT INTO studio_upload_sessions (
                id, project_id, client_fingerprint, filename, total_bytes, chunk_size,
                total_chunks, part_path, sha256_expected, expires_at, created_at, updated_at
            ) VALUES (
                'upl_001', 'proj_v9', 'dev_1', 'raw.mov', 16777216, 8388608,
                2, 'tmp/upl_001.part', 'abc123', '2026-12-16T12:00:00Z',
                '2026-12-15T12:00:00Z', '2026-12-15T12:00:00Z'
            );
            """
        )
        conn.execute(
            """
            INSERT INTO studio_project_locks (
                project_id, device_id, device_label, tab_id, acquired_at, expires_at
            ) VALUES (
                'proj_v9', 'dev_1', 'Desktop Windows', 'tab_1',
                '2026-12-15T12:00:00Z', '2026-12-15T12:00:45Z'
            );
            """
        )
        conn.execute(
            """
            INSERT INTO studio_project_sidecars (
                id, project_id, kind, rel_path, size_bytes, updated_at
            ) VALUES (
                'sdc_001', 'proj_v9', 'word_timings', 'projects/proj_v9/sidecars/sdc_001.json',
                2048, '2026-12-15T12:00:00Z'
            );
            """
        )
        conn.commit()
        assert conn.execute("PRAGMA foreign_key_check;").fetchall() == []
    finally:
        conn.close()


def test_zero_select_star_in_studio_db_module() -> None:
    studio_db_file = Path(__file__).resolve().parents[1] / "src" / "server" / "studio" / "studio_db.py"
    source = studio_db_file.read_text(encoding="utf-8")
    matches = re.findall(r"SELECT\s+\*", source, flags=re.IGNORECASE)
    assert matches == []


def test_get_studio_db_path_aligns_with_base_dir(tmp_path: Path) -> None:
    db_path = get_studio_db_path(base_dir=tmp_path)
    assert db_path == tmp_path.resolve() / "data" / "studio" / "studio.db"


# ---------------------------------------------------------------------------
# RT-T05 Tests: WinError 32 Resilience, Leases & Tombstones
# ---------------------------------------------------------------------------


def test_rt_t05_atomic_replace_win32_retries_transient_lock(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    src = tmp_path / "project.json.tmp"
    dst = tmp_path / "project.json"
    src.write_text('{"revision": 2}', encoding="utf-8")
    dst.write_text('{"revision": 1}', encoding="utf-8")

    real_replace = os.replace
    attempts = {"count": 0}

    def flaky_replace(a: str | os.PathLike[str], b: str | os.PathLike[str]) -> None:
        attempts["count"] += 1
        if attempts["count"] <= 3:
            err = PermissionError("Sharing violation (simulated WinError 32)")
            err.winerror = 32  # type: ignore[attr-defined]
            raise err
        real_replace(a, b)

    monkeypatch.setattr(os, "replace", flaky_replace)

    atomic_replace_win32(src, dst, retries=8, base_delay=0.001, max_delay=0.005)
    assert attempts["count"] == 4
    assert dst.read_text(encoding="utf-8") == '{"revision": 2}'
    assert not src.exists()


def test_rt_t05_atomic_replace_win32_raises_when_retries_exhausted(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    src = tmp_path / "a.tmp"
    dst = tmp_path / "a.bin"
    src.write_bytes(b"new")

    def always_locked(_a: str | os.PathLike[str], _b: str | os.PathLike[str]) -> None:
        raise PermissionError("Locked permanently")

    monkeypatch.setattr(os, "replace", always_locked)

    with pytest.raises(PermissionError):
        atomic_replace_win32(src, dst, retries=3, base_delay=0.001, max_delay=0.002)


def test_rt_t05_active_file_lease_registry_thread_safety(tmp_path: Path) -> None:
    registry = ActiveFileLeaseRegistry()
    target = tmp_path / "proxy_720p.mp4"
    errors: list[Exception] = []

    def worker() -> None:
        try:
            for _ in range(50):
                with registry.acquire(target):
                    assert registry.is_leased(target)
        except Exception as exc:
            errors.append(exc)

    threads = [threading.Thread(target=worker) for _ in range(6)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert errors == []
    assert not registry.is_leased(target)
    assert registry.lease_count(target) == 0
    assert registry.active_keys() == frozenset()

    # Verify lease is released even if an exception occurs inside the context manager
    with pytest.raises(RuntimeError):
        with registry.acquire(target):
            assert registry.is_leased(target)
            raise RuntimeError("client disconnected")
    assert not registry.is_leased(target)


def test_rt_t05_safe_unlink_or_tombstone_and_sweep(tmp_path: Path) -> None:
    registry = ActiveFileLeaseRegistry()
    cache_dir = tmp_path / "cache" / "proxies"
    cache_dir.mkdir(parents=True)
    proxy_file = cache_dir / "clip_720p.mp4"
    proxy_file.write_bytes(b"fake-mp4-data")

    # While leased, unlink must defer via .deleted tombstone
    with registry.acquire(proxy_file):
        deleted_now = safe_unlink_or_tombstone(proxy_file, lease_registry=registry)
        assert deleted_now is False
        assert proxy_file.exists()
        marker = tombstone_path_for(proxy_file)
        assert marker.exists()
        assert marker.name.endswith(".deleted")

        # Sweep while still leased must skip
        stats_locked = sweep_tombstones(cache_dir, lease_registry=registry)
        assert stats_locked == {"removed": 0, "skipped_leased": 1, "failed": 0}
        assert proxy_file.exists()
        assert marker.exists()

    # Once lease is released, sweep removes both target and tombstone
    stats_unlocked = sweep_tombstones(cache_dir, lease_registry=registry)
    assert stats_unlocked == {"removed": 1, "skipped_leased": 0, "failed": 0}
    assert not proxy_file.exists()
    assert not tombstone_path_for(proxy_file).exists()


def test_rt_t05_safe_unlink_creates_tombstone_on_permission_error(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    target = tmp_path / "locked_export.mp4"
    target.write_bytes(b"export-bytes")

    real_unlink = Path.unlink

    def blocked_unlink(self: Path, missing_ok: bool = False) -> None:
        if self == target:
            raise PermissionError("Simulated WinError 32 on unlink")
        real_unlink(self, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", blocked_unlink)

    deleted_now = safe_unlink_or_tombstone(target, retries=2, base_delay=0.001)
    assert deleted_now is False
    assert target.exists()
    assert tombstone_path_for(target).exists()

    # Restore unlink and sweep
    monkeypatch.setattr(Path, "unlink", real_unlink)
    stats = sweep_tombstones(tmp_path)
    assert stats["removed"] == 1
    assert not target.exists()
    assert not tombstone_path_for(target).exists()


# ---------------------------------------------------------------------------
# RT-18 Tests: Isolated Temp Dir, Studio Dirs & Path Traversal Protection
# ---------------------------------------------------------------------------


def test_rt_18_isolated_temp_dir_and_studio_dirs(tmp_path: Path) -> None:
    studio_tmp = get_studio_temp_dir(base_dir=tmp_path)
    assert studio_tmp == tmp_path.resolve() / "data" / "studio" / "tmp"
    assert studio_tmp.is_dir()

    sys_temp = Path(tempfile.gettempdir()).resolve()
    assert studio_tmp != sys_temp

    job_tmp = get_studio_temp_dir(base_dir=tmp_path, job_id="job_1234567890abcdef")
    assert job_tmp.parent == studio_tmp
    assert job_tmp.is_dir()

    env = build_isolated_subprocess_env(base_dir=tmp_path, job_id="render_42")
    assert env["TEMP"] == env["TMP"] == env["TMPDIR"]
    assert Path(env["TEMP"]).is_relative_to(studio_tmp)

    dirs = ensure_studio_dirs(base_dir=tmp_path)
    assert dirs["root"] == tmp_path.resolve() / "data" / "studio"
    for path in dirs.values():
        assert path.is_dir()


def test_rt_18_safe_resolve_under_blocks_traversal(tmp_path: Path) -> None:
    root = tmp_path / "studio_root"
    root.mkdir()

    ok_path = safe_resolve_under(root, "cache/proxies/clip_720p.mp4")
    assert ok_path == (root / "cache" / "proxies" / "clip_720p.mp4").resolve()

    for bad_rel in (
        "../outside.txt",
        "cache/../../outside.txt",
        "/etc/passwd",
        r"C:\Windows\System32\cmd.exe",
        "foo\x00bar.mp4",
        "",
        ".",
    ):
        with pytest.raises(ValueError):
            safe_resolve_under(root, bad_rel)
