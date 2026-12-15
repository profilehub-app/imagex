"""SQLite CRUD store for IMAGEX Studio projects, render jobs, and snapshots (Schema v9).

Enforces:
- Strict identifier validation (`^[a-zA-Z0-9_-]{1,64}$`) for project, job, and snapshot IDs.
- Optimistic concurrency control via `revision` / `baseRevision` returning 409 REVISION_CONFLICT.
- Explicit column projections in every SQL query (zero wildcard queries).
- Full compatibility with schema v9 (`studio_projects`, `studio_render_jobs.diagnostic_json`,
  `studio_project_snapshots`).
"""
from __future__ import annotations

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import sqlite3
from typing import Any
import uuid

from src.server.studio.studio_db import (
    get_studio_db_path,
    init_studio_db,
    open_studio_connection,
)

PROJECT_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")
ENTITY_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")

VALID_SAFE_MODE_TAGS: frozenset[str] = frozenset({"standard", "restricted"})
VALID_RENDER_STATUSES: frozenset[str] = frozenset(
    {"queued", "preparing", "rendering", "finalizing", "completed", "cancelled", "failed"}
)
VALID_SNAPSHOT_TRIGGERS: frozenset[str] = frozenset(
    {"manual", "auto_interval", "pre_sync_restore", "pre_rollback"}
)

SPEC_REVISION = "1.8"

_PROJECT_COLUMNS = (
    "id, title, width, height, fps_num, fps_den, aspect_ratio, duration_us, "
    "safe_mode_tag, thumbnail_path, project_json, revision, created_at, updated_at, deleted_at"
)

_RENDER_JOB_COLUMNS = (
    "id, project_id, idempotency_key, status, preset_json, project_revision, "
    "progress, current_stage, fps_current, speed_ratio, eta_seconds, output_path, "
    "output_size_bytes, exported_video_id, error_code, error_message, pid, "
    "created_at, started_at, finished_at, diagnostic_json"
)

_SNAPSHOT_COLUMNS = (
    "id, project_id, label, trigger_kind, base_revision, device_id, "
    "spec_json, diff_summary_json, is_restricted, created_at"
)


# ---------------------------------------------------------------------------
# Exceptions
# ---------------------------------------------------------------------------


class ProjectStoreError(Exception):
    """Base error for Studio project store operations."""

    def __init__(
        self,
        message: str,
        *,
        status_code: int = 400,
        error_code: str = "PROJECT_STORE_ERROR",
        extra: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.status_code = status_code
        self.error_code = error_code
        self.extra = dict(extra or {})

    def to_detail(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "errorCode": self.error_code,
            "message": self.message,
        }
        payload.update(self.extra)
        return payload


class InvalidIdentifierError(ProjectStoreError):
    """Raised when a project_id, job_id, or snapshot_id fails strict regex validation."""

    def __init__(self, field_name: str, value: Any) -> None:
        super().__init__(
            f"Invalid {field_name}: must match ^[a-zA-Z0-9_-]{{1,64}}$",
            status_code=400,
            error_code=f"INVALID_{field_name.upper()}",
            extra={"field": field_name},
        )


class ProjectValidationError(ProjectStoreError):
    """Raised when project or render job field values violate schema constraints."""

    def __init__(self, message: str, *, error_code: str = "VALIDATION_ERROR") -> None:
        super().__init__(message, status_code=422, error_code=error_code)


class ProjectNotFoundError(ProjectStoreError):
    """Raised when a project does not exist (or is soft-deleted)."""

    def __init__(self, project_id: str) -> None:
        super().__init__(
            f"Project not found: {project_id}",
            status_code=404,
            error_code="PROJECT_NOT_FOUND",
            extra={"projectId": project_id},
        )


class RenderJobNotFoundError(ProjectStoreError):
    """Raised when a render job does not exist."""

    def __init__(self, job_id: str) -> None:
        super().__init__(
            f"Render job not found: {job_id}",
            status_code=404,
            error_code="RENDER_JOB_NOT_FOUND",
            extra={"jobId": job_id},
        )


class SnapshotNotFoundError(ProjectStoreError):
    """Raised when a project snapshot does not exist."""

    def __init__(self, snapshot_id: str) -> None:
        super().__init__(
            f"Snapshot not found: {snapshot_id}",
            status_code=404,
            error_code="SNAPSHOT_NOT_FOUND",
            extra={"snapshotId": snapshot_id},
        )


class RevisionConflictError(ProjectStoreError):
    """Raised when optimistic concurrency check fails (HTTP 409 REVISION_CONFLICT)."""

    def __init__(self, project_id: str, expected_revision: int, current_revision: int) -> None:
        super().__init__(
            f"Revision conflict for project {project_id}: expected {expected_revision}, current is {current_revision}",
            status_code=409,
            error_code="REVISION_CONFLICT",
            extra={
                "projectId": project_id,
                "expectedRevision": expected_revision,
                "currentRevision": current_revision,
            },
        )
        self.project_id = project_id
        self.expected_revision = expected_revision
        self.current_revision = current_revision


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def validate_project_id(project_id: str) -> str:
    """Validate `project_id` strictly against `^[a-zA-Z0-9_-]{1,64}$`."""
    if not isinstance(project_id, str) or PROJECT_ID_RE.fullmatch(project_id) is None:
        raise InvalidIdentifierError("project_id", project_id)
    return project_id


def validate_entity_id(entity_id: str, field_name: str = "job_id") -> str:
    """Validate an entity ID strictly against `^[a-zA-Z0-9_-]{1,64}$`."""
    if not isinstance(entity_id, str) or ENTITY_ID_RE.fullmatch(entity_id) is None:
        raise InvalidIdentifierError(field_name, entity_id)
    return entity_id


def build_default_project_spec(
    *,
    project_id: str,
    title: str,
    width: int = 1080,
    height: int = 1920,
    fps_num: int = 30,
    fps_den: int = 1,
    aspect_ratio: str = "9:16",
) -> dict[str, Any]:
    """Build a canonical default StudioProjectSpec (specRevision 1.8)."""
    return {
        "specRevision": SPEC_REVISION,
        "id": project_id,
        "title": title,
        "canvas": {
            "width": int(width),
            "height": int(height),
            "fpsNum": int(fps_num),
            "fpsDen": int(fps_den),
            "aspectRatio": aspect_ratio,
        },
        "tracks": [],
        "assets": [],
    }


def _normalize_json_text(value: str | dict[str, Any] | list[Any] | None, *, default: str = "{}") -> str:
    if value is None:
        return default
    if isinstance(value, str):
        stripped = value.strip()
        if not stripped:
            return default
        try:
            parsed = json.loads(stripped)
        except json.JSONDecodeError as exc:
            raise ProjectValidationError(f"Invalid JSON payload: {exc}") from exc
        return json.dumps(parsed, ensure_ascii=False, separators=(",", ":"))
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _safe_parse_json(raw: str | None, fallback: Any) -> Any:
    if not raw:
        return fallback
    try:
        return json.loads(raw)
    except (TypeError, json.JSONDecodeError):
        return fallback


def _validate_dimensions_and_fps(width: int, height: int, fps_num: int, fps_den: int) -> None:
    if not (128 <= int(width) <= 7680):
        raise ProjectValidationError("width must be between 128 and 7680")
    if not (128 <= int(height) <= 4320):
        raise ProjectValidationError("height must be between 128 and 4320")
    if int(fps_num) <= 0 or int(fps_den) <= 0:
        raise ProjectValidationError("fps_num and fps_den must be positive integers")


def _row_to_project_dict(row: sqlite3.Row) -> dict[str, Any]:
    project_json_str = str(row["project_json"] or "{}")
    return {
        "id": row["id"],
        "title": row["title"],
        "width": int(row["width"]),
        "height": int(row["height"]),
        "fpsNum": int(row["fps_num"]),
        "fpsDen": int(row["fps_den"]),
        "aspectRatio": row["aspect_ratio"],
        "durationUs": int(row["duration_us"]),
        "safeModeTag": row["safe_mode_tag"],
        "thumbnailPath": row["thumbnail_path"],
        "projectJson": _safe_parse_json(project_json_str, {}),
        "projectJsonRaw": project_json_str,
        "revision": int(row["revision"]),
        "createdAt": row["created_at"],
        "updatedAt": row["updated_at"],
        "deletedAt": row["deleted_at"],
    }


def _row_to_render_job_dict(row: sqlite3.Row) -> dict[str, Any]:
    preset_raw = str(row["preset_json"] or "{}")
    diag_raw = row["diagnostic_json"]
    return {
        "id": row["id"],
        "projectId": row["project_id"],
        "idempotencyKey": row["idempotency_key"],
        "status": row["status"],
        "preset": _safe_parse_json(preset_raw, {}),
        "projectRevision": int(row["project_revision"]),
        "progress": float(row["progress"]),
        "currentStage": row["current_stage"],
        "fpsCurrent": float(row["fps_current"] or 0.0),
        "speedRatio": float(row["speed_ratio"] or 0.0),
        "etaSeconds": row["eta_seconds"],
        "outputPath": row["output_path"],
        "outputSizeBytes": int(row["output_size_bytes"] or 0),
        "exportedVideoId": row["exported_video_id"],
        "errorCode": row["error_code"],
        "errorMessage": row["error_message"],
        "pid": row["pid"],
        "createdAt": row["created_at"],
        "startedAt": row["started_at"],
        "finishedAt": row["finished_at"],
        "diagnostic": _safe_parse_json(diag_raw, None) if diag_raw else None,
    }


def _row_to_snapshot_dict(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "id": row["id"],
        "projectId": row["project_id"],
        "label": row["label"],
        "triggerKind": row["trigger_kind"],
        "baseRevision": int(row["base_revision"]),
        "deviceId": row["device_id"],
        "spec": _safe_parse_json(row["spec_json"], {}),
        "diffSummary": _safe_parse_json(row["diff_summary_json"], {}),
        "isRestricted": bool(row["is_restricted"]),
        "createdAt": row["created_at"],
    }


# ---------------------------------------------------------------------------
# Store
# ---------------------------------------------------------------------------


class StudioProjectStore:
    """Thread-safe SQLite CRUD store for Studio projects, render jobs, and snapshots."""

    def __init__(
        self,
        *,
        db_path: str | os.PathLike[str] | None = None,
        base_dir: str | os.PathLike[str] | None = None,
        auto_init: bool = True,
    ) -> None:
        if db_path is not None:
            self.db_path = Path(db_path).resolve()
        else:
            self.db_path = get_studio_db_path(base_dir).resolve()
        self._initialized = False
        if auto_init:
            self.ensure_ready()

    def ensure_ready(self) -> None:
        if not self._initialized:
            init_studio_db(self.db_path)
            self._initialized = True

    def _connect(self) -> sqlite3.Connection:
        self.ensure_ready()
        return open_studio_connection(self.db_path)

    # ------------------------------------------------------------------
    # Projects CRUD
    # ------------------------------------------------------------------

    def list_projects(
        self,
        *,
        include_deleted: bool = False,
        safe_mode_only: bool = False,
        limit: int = 100,
        offset: int = 0,
    ) -> list[dict[str, Any]]:
        safe_limit = max(1, min(int(limit), 500))
        safe_offset = max(0, int(offset))

        clauses: list[str] = []
        params: list[Any] = []
        if not include_deleted:
            clauses.append("deleted_at IS NULL")
        if safe_mode_only:
            clauses.append("safe_mode_tag = ?")
            params.append("standard")

        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        sql = (
            f"SELECT {_PROJECT_COLUMNS} FROM studio_projects "
            f"{where_sql} ORDER BY updated_at DESC, id ASC LIMIT ? OFFSET ?;"
        )
        params.extend([safe_limit, safe_offset])

        conn = self._connect()
        try:
            rows = conn.execute(sql, params).fetchall()
            return [_row_to_project_dict(r) for r in rows]
        finally:
            conn.close()

    def create_project(
        self,
        *,
        title: str,
        width: int = 1080,
        height: int = 1920,
        fps_num: int = 30,
        fps_den: int = 1,
        aspect_ratio: str = "9:16",
        duration_us: int = 0,
        safe_mode_tag: str = "standard",
        thumbnail_path: str | None = None,
        project_json: str | dict[str, Any] | None = None,
        project_id: str | None = None,
    ) -> dict[str, Any]:
        clean_title = (title or "").strip()
        if not clean_title:
            raise ProjectValidationError("title must not be empty")
        _validate_dimensions_and_fps(width, height, fps_num, fps_den)
        if int(duration_us) < 0:
            raise ProjectValidationError("duration_us must be >= 0")
        if safe_mode_tag not in VALID_SAFE_MODE_TAGS:
            raise ProjectValidationError("safe_mode_tag must be 'standard' or 'restricted'")

        pid = validate_project_id(project_id) if project_id is not None else f"proj_{uuid.uuid4().hex[:16]}"

        if project_json is None:
            spec_obj = build_default_project_spec(
                project_id=pid,
                title=clean_title,
                width=int(width),
                height=int(height),
                fps_num=int(fps_num),
                fps_den=int(fps_den),
                aspect_ratio=aspect_ratio,
            )
            spec_text = _normalize_json_text(spec_obj)
        else:
            spec_text = _normalize_json_text(project_json)

        now = _utc_now_iso()
        conn = self._connect()
        try:
            try:
                conn.execute(
                    """
                    INSERT INTO studio_projects (
                        id, title, width, height, fps_num, fps_den, aspect_ratio, duration_us,
                        safe_mode_tag, thumbnail_path, project_json, revision, created_at, updated_at, deleted_at
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL);
                    """,
                    (
                        pid,
                        clean_title,
                        int(width),
                        int(height),
                        int(fps_num),
                        int(fps_den),
                        str(aspect_ratio or "9:16"),
                        int(duration_us),
                        safe_mode_tag,
                        thumbnail_path,
                        spec_text,
                        now,
                        now,
                    ),
                )
                conn.commit()
            except sqlite3.IntegrityError as exc:
                raise ProjectStoreError(
                    f"Project already exists or violates constraint: {pid}",
                    status_code=409,
                    error_code="PROJECT_ALREADY_EXISTS",
                    extra={"projectId": pid},
                ) from exc

            row = conn.execute(
                f"SELECT {_PROJECT_COLUMNS} FROM studio_projects WHERE id = ?;",
                (pid,),
            ).fetchone()
            assert row is not None
            return _row_to_project_dict(row)
        finally:
            conn.close()

    def get_project(self, project_id: str, *, include_deleted: bool = False) -> dict[str, Any]:
        pid = validate_project_id(project_id)
        where_clause = "id = ?" if include_deleted else "id = ? AND deleted_at IS NULL"
        conn = self._connect()
        try:
            row = conn.execute(
                f"SELECT {_PROJECT_COLUMNS} FROM studio_projects WHERE {where_clause};",
                (pid,),
            ).fetchone()
            if row is None:
                raise ProjectNotFoundError(pid)
            return _row_to_project_dict(row)
        finally:
            conn.close()

    def update_project(
        self,
        project_id: str,
        *,
        title: str | None = None,
        width: int | None = None,
        height: int | None = None,
        fps_num: int | None = None,
        fps_den: int | None = None,
        aspect_ratio: str | None = None,
        duration_us: int | None = None,
        safe_mode_tag: str | None = None,
        thumbnail_path: str | None = None,
        project_json: str | dict[str, Any] | None = None,
        base_revision: int | None = None,
    ) -> dict[str, Any]:
        pid = validate_project_id(project_id)
        if base_revision is not None and int(base_revision) < 1:
            raise ProjectValidationError("base_revision must be >= 1")

        conn = self._connect()
        try:
            conn.execute("BEGIN IMMEDIATE;")
            existing = conn.execute(
                f"SELECT {_PROJECT_COLUMNS} FROM studio_projects WHERE id = ? AND deleted_at IS NULL;",
                (pid,),
            ).fetchone()
            if existing is None:
                conn.rollback()
                raise ProjectNotFoundError(pid)

            current_rev = int(existing["revision"])
            if base_revision is not None and int(base_revision) != current_rev:
                conn.rollback()
                raise RevisionConflictError(pid, int(base_revision), current_rev)

            new_title = existing["title"] if title is None else title.strip()
            if not new_title:
                conn.rollback()
                raise ProjectValidationError("title must not be empty")

            new_width = int(existing["width"]) if width is None else int(width)
            new_height = int(existing["height"]) if height is None else int(height)
            new_fps_num = int(existing["fps_num"]) if fps_num is None else int(fps_num)
            new_fps_den = int(existing["fps_den"]) if fps_den is None else int(fps_den)
            _validate_dimensions_and_fps(new_width, new_height, new_fps_num, new_fps_den)

            new_aspect = existing["aspect_ratio"] if aspect_ratio is None else str(aspect_ratio)
            new_duration = int(existing["duration_us"]) if duration_us is None else int(duration_us)
            if new_duration < 0:
                conn.rollback()
                raise ProjectValidationError("duration_us must be >= 0")

            new_safe_tag = existing["safe_mode_tag"] if safe_mode_tag is None else safe_mode_tag
            if new_safe_tag not in VALID_SAFE_MODE_TAGS:
                conn.rollback()
                raise ProjectValidationError("safe_mode_tag must be 'standard' or 'restricted'")

            new_thumb = existing["thumbnail_path"] if thumbnail_path is None else thumbnail_path
            new_spec = (
                existing["project_json"]
                if project_json is None
                else _normalize_json_text(project_json)
            )
            now = _utc_now_iso()

            cur = conn.execute(
                """
                UPDATE studio_projects
                SET title = ?,
                    width = ?,
                    height = ?,
                    fps_num = ?,
                    fps_den = ?,
                    aspect_ratio = ?,
                    duration_us = ?,
                    safe_mode_tag = ?,
                    thumbnail_path = ?,
                    project_json = ?,
                    revision = revision + 1,
                    updated_at = ?
                WHERE id = ? AND deleted_at IS NULL AND revision = ?;
                """,
                (
                    new_title,
                    new_width,
                    new_height,
                    new_fps_num,
                    new_fps_den,
                    new_aspect,
                    new_duration,
                    new_safe_tag,
                    new_thumb,
                    new_spec,
                    now,
                    pid,
                    current_rev,
                ),
            )
            if cur.rowcount != 1:
                conn.rollback()
                latest_row = conn.execute(
                    "SELECT revision FROM studio_projects WHERE id = ? AND deleted_at IS NULL;",
                    (pid,),
                ).fetchone()
                if latest_row is None:
                    raise ProjectNotFoundError(pid)
                raise RevisionConflictError(
                    pid,
                    int(base_revision if base_revision is not None else current_rev),
                    int(latest_row["revision"]),
                )

            conn.commit()
            updated = conn.execute(
                f"SELECT {_PROJECT_COLUMNS} FROM studio_projects WHERE id = ?;",
                (pid,),
            ).fetchone()
            assert updated is not None
            return _row_to_project_dict(updated)
        except Exception:
            if conn.in_transaction:
                conn.rollback()
            raise
        finally:
            conn.close()

    def delete_project(self, project_id: str, *, hard_delete: bool = False) -> dict[str, Any]:
        pid = validate_project_id(project_id)
        now = _utc_now_iso()
        conn = self._connect()
        try:
            existing = conn.execute(
                "SELECT id, deleted_at FROM studio_projects WHERE id = ?;",
                (pid,),
            ).fetchone()
            if existing is None or (not hard_delete and existing["deleted_at"] is not None):
                raise ProjectNotFoundError(pid)

            if hard_delete:
                conn.execute("DELETE FROM studio_projects WHERE id = ?;", (pid,))
            else:
                conn.execute(
                    "UPDATE studio_projects SET deleted_at = ?, updated_at = ? WHERE id = ?;",
                    (now, now, pid),
                )
            conn.commit()
            return {
                "id": pid,
                "deleted": True,
                "hardDelete": bool(hard_delete),
                "deletedAt": now,
            }
        finally:
            conn.close()

    # ------------------------------------------------------------------
    # Project Snapshots (studio_project_snapshots)
    # ------------------------------------------------------------------

    def create_snapshot(
        self,
        project_id: str,
        *,
        label: str,
        trigger_kind: str = "manual",
        device_id: str = "desktop",
        diff_summary: dict[str, Any] | str | None = None,
        spec_json: dict[str, Any] | str | None = None,
        snapshot_id: str | None = None,
    ) -> dict[str, Any]:
        pid = validate_project_id(project_id)
        if trigger_kind not in VALID_SNAPSHOT_TRIGGERS:
            raise ProjectValidationError(f"Unsupported trigger_kind: {trigger_kind!r}")
        clean_label = (label or "").strip() or f"Snapshot {_utc_now_iso()}"
        sid = (
            validate_entity_id(snapshot_id, "snapshot_id")
            if snapshot_id is not None
            else f"snap_{uuid.uuid4().hex[:16]}"
        )

        project = self.get_project(pid)
        spec_text = (
            _normalize_json_text(spec_json)
            if spec_json is not None
            else project["projectJsonRaw"]
        )
        diff_text = _normalize_json_text(diff_summary, default="{}")
        is_restricted = 1 if project["safeModeTag"] == "restricted" else 0
        now = _utc_now_iso()

        conn = self._connect()
        try:
            conn.execute(
                """
                INSERT INTO studio_project_snapshots (
                    id, project_id, label, trigger_kind, base_revision, device_id,
                    spec_json, diff_summary_json, is_restricted, created_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
                """,
                (
                    sid,
                    pid,
                    clean_label,
                    trigger_kind,
                    int(project["revision"]),
                    str(device_id or "desktop"),
                    spec_text,
                    diff_text,
                    is_restricted,
                    now,
                ),
            )
            conn.commit()
            row = conn.execute(
                f"SELECT {_SNAPSHOT_COLUMNS} FROM studio_project_snapshots WHERE id = ?;",
                (sid,),
            ).fetchone()
            assert row is not None
            return _row_to_snapshot_dict(row)
        finally:
            conn.close()

    def list_snapshots(self, project_id: str, *, limit: int = 50) -> list[dict[str, Any]]:
        pid = validate_project_id(project_id)
        safe_limit = max(1, min(int(limit), 200))
        conn = self._connect()
        try:
            rows = conn.execute(
                f"SELECT {_SNAPSHOT_COLUMNS} FROM studio_project_snapshots "
                "WHERE project_id = ? ORDER BY created_at DESC, id ASC LIMIT ?;",
                (pid, safe_limit),
            ).fetchall()
            return [_row_to_snapshot_dict(r) for r in rows]
        finally:
            conn.close()

    def get_snapshot(self, snapshot_id: str) -> dict[str, Any]:
        sid = validate_entity_id(snapshot_id, "snapshot_id")
        conn = self._connect()
        try:
            row = conn.execute(
                f"SELECT {_SNAPSHOT_COLUMNS} FROM studio_project_snapshots WHERE id = ?;",
                (sid,),
            ).fetchone()
            if row is None:
                raise SnapshotNotFoundError(sid)
            return _row_to_snapshot_dict(row)
        finally:
            conn.close()

    # ------------------------------------------------------------------
    # Render Jobs (studio_render_jobs, schema v9)
    # ------------------------------------------------------------------

    def create_render_job(
        self,
        *,
        project_id: str,
        preset_json: str | dict[str, Any] | None = None,
        project_revision: int | None = None,
        idempotency_key: str | None = None,
        job_id: str | None = None,
        diagnostic_json: str | dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        pid = validate_project_id(project_id)
        project = self.get_project(pid)

        if idempotency_key is not None:
            clean_key = idempotency_key.strip() or None
        else:
            clean_key = None

        conn = self._connect()
        try:
            if clean_key is not None:
                existing = conn.execute(
                    f"SELECT {_RENDER_JOB_COLUMNS} FROM studio_render_jobs WHERE idempotency_key = ?;",
                    (clean_key,),
                ).fetchone()
                if existing is not None:
                    return _row_to_render_job_dict(existing)

            jid = (
                validate_entity_id(job_id, "job_id")
                if job_id is not None
                else f"rjob_{uuid.uuid4().hex[:16]}"
            )
            preset_text = _normalize_json_text(preset_json, default="{}")
            diag_text = (
                _normalize_json_text(diagnostic_json)
                if diagnostic_json is not None
                else None
            )
            rev = int(project["revision"]) if project_revision is None else int(project_revision)
            now = _utc_now_iso()

            conn.execute(
                """
                INSERT INTO studio_render_jobs (
                    id, project_id, idempotency_key, status, preset_json, project_revision,
                    progress, current_stage, fps_current, speed_ratio, eta_seconds,
                    output_path, output_size_bytes, exported_video_id, error_code,
                    error_message, pid, created_at, started_at, finished_at, diagnostic_json
                )
                VALUES (?, ?, ?, 'queued', ?, ?, 0.0, 'queued', 0.0, 0.0, NULL,
                        NULL, 0, NULL, NULL, NULL, NULL, ?, NULL, NULL, ?);
                """,
                (jid, pid, clean_key, preset_text, rev, now, diag_text),
            )
            conn.commit()
            row = conn.execute(
                f"SELECT {_RENDER_JOB_COLUMNS} FROM studio_render_jobs WHERE id = ?;",
                (jid,),
            ).fetchone()
            assert row is not None
            return _row_to_render_job_dict(row)
        finally:
            conn.close()

    def get_render_job(self, job_id: str) -> dict[str, Any]:
        jid = validate_entity_id(job_id, "job_id")
        conn = self._connect()
        try:
            row = conn.execute(
                f"SELECT {_RENDER_JOB_COLUMNS} FROM studio_render_jobs WHERE id = ?;",
                (jid,),
            ).fetchone()
            if row is None:
                raise RenderJobNotFoundError(jid)
            return _row_to_render_job_dict(row)
        finally:
            conn.close()

    def list_render_jobs(
        self,
        *,
        project_id: str | None = None,
        status: str | None = None,
        limit: int = 50,
    ) -> list[dict[str, Any]]:
        safe_limit = max(1, min(int(limit), 200))
        clauses: list[str] = []
        params: list[Any] = []
        if project_id is not None:
            clauses.append("project_id = ?")
            params.append(validate_project_id(project_id))
        if status is not None:
            if status not in VALID_RENDER_STATUSES:
                raise ProjectValidationError(f"Unsupported render status: {status!r}")
            clauses.append("status = ?")
            params.append(status)

        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        params.append(safe_limit)
        conn = self._connect()
        try:
            rows = conn.execute(
                f"SELECT {_RENDER_JOB_COLUMNS} FROM studio_render_jobs "
                f"{where_sql} ORDER BY created_at DESC, id ASC LIMIT ?;",
                params,
            ).fetchall()
            return [_row_to_render_job_dict(r) for r in rows]
        finally:
            conn.close()

    def update_render_job(
        self,
        job_id: str,
        *,
        status: str | None = None,
        progress: float | None = None,
        current_stage: str | None = None,
        fps_current: float | None = None,
        speed_ratio: float | None = None,
        eta_seconds: int | None = None,
        output_path: str | None = None,
        output_size_bytes: int | None = None,
        exported_video_id: str | None = None,
        error_code: str | None = None,
        error_message: str | None = None,
        pid: int | None = None,
        started_at: str | None = None,
        finished_at: str | None = None,
        diagnostic_json: str | dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        jid = validate_entity_id(job_id, "job_id")
        if status is not None and status not in VALID_RENDER_STATUSES:
            raise ProjectValidationError(f"Unsupported render status: {status!r}")
        if progress is not None:
            clamped_progress = max(0.0, min(1.0, float(progress)))
        else:
            clamped_progress = None

        updates: list[str] = []
        params: list[Any] = []

        def _add(col: str, val: Any) -> None:
            updates.append(f"{col} = ?")
            params.append(val)

        if status is not None:
            _add("status", status)
        if clamped_progress is not None:
            _add("progress", clamped_progress)
        if current_stage is not None:
            _add("current_stage", str(current_stage))
        if fps_current is not None:
            _add("fps_current", float(fps_current))
        if speed_ratio is not None:
            _add("speed_ratio", float(speed_ratio))
        if eta_seconds is not None:
            _add("eta_seconds", int(eta_seconds))
        if output_path is not None:
            _add("output_path", str(output_path))
        if output_size_bytes is not None:
            _add("output_size_bytes", max(0, int(output_size_bytes)))
        if exported_video_id is not None:
            _add("exported_video_id", str(exported_video_id))
        if error_code is not None:
            _add("error_code", str(error_code))
        if error_message is not None:
            _add("error_message", str(error_message))
        if pid is not None:
            _add("pid", int(pid))
        if started_at is not None:
            _add("started_at", str(started_at))
        if finished_at is not None:
            _add("finished_at", str(finished_at))
        if diagnostic_json is not None:
            _add("diagnostic_json", _normalize_json_text(diagnostic_json))

        conn = self._connect()
        try:
            if not updates:
                row = conn.execute(
                    f"SELECT {_RENDER_JOB_COLUMNS} FROM studio_render_jobs WHERE id = ?;",
                    (jid,),
                ).fetchone()
                if row is None:
                    raise RenderJobNotFoundError(jid)
                return _row_to_render_job_dict(row)

            params.append(jid)
            cur = conn.execute(
                f"UPDATE studio_render_jobs SET {', '.join(updates)} WHERE id = ?;",
                params,
            )
            if cur.rowcount == 0:
                raise RenderJobNotFoundError(jid)
            conn.commit()
            row = conn.execute(
                f"SELECT {_RENDER_JOB_COLUMNS} FROM studio_render_jobs WHERE id = ?;",
                (jid,),
            ).fetchone()
            assert row is not None
            return _row_to_render_job_dict(row)
        finally:
            conn.close()

    def cancel_render_job(self, job_id: str, *, error_message: str | None = None) -> dict[str, Any]:
        jid = validate_entity_id(job_id, "job_id")
        current = self.get_render_job(jid)
        if current["status"] in ("completed", "failed", "cancelled"):
            return current
        return self.update_render_job(
            jid,
            status="cancelled",
            current_stage="cancelled",
            error_code="CANCELLED",
            error_message=error_message or "Render job cancelled by user",
            finished_at=_utc_now_iso(),
        )
