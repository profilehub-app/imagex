"""Resumable chunked upload sessions persisted in SQLite (`studio_upload_sessions`).

Implements Master Plan v12.0 RT-08 & IND-01:
- Up to 32 GiB uploads split into resumable chunks (minimum 1 MiB per v9 CHECK constraint,
  default 8 MiB for LAN / Tailscale resilience).
- Bitmask tracking (`received_bitmap_hex`) allowing pause/interrupt and exact resume via
  `get_upload_status()` and idempotent `init_upload_session()` by `(project_id, client_fingerprint, total_bytes)`.
- Optional per-chunk SHA-256 verification and mandatory final `sha256_expected` verification
  prior to `atomic_replace_win32()` promotion into `data/studio/projects/<project_id>/uploads/`.
- Zero wildcard `SELECT *` queries.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import math
import os
import re
from pathlib import Path
import shutil
import sqlite3
from typing import Any
import uuid

from src.server.studio.fs_utils import (
    DEFAULT_FILE_LEASES,
    atomic_replace_win32,
    get_studio_root,
    safe_resolve_under,
    safe_unlink_or_tombstone,
)

_PROJECT_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")


def _validate_project_id(project_id: str) -> str:
    cleaned = (project_id or "").strip()
    if not _PROJECT_ID_RE.match(cleaned):
        raise UploadSessionError(
            f"Invalid project_id: {project_id!r}",
            status_code=400,
            error_code="INVALID_PROJECT_ID",
        )
    return cleaned
from src.server.studio.media_ingest import MediaBinRepository, compute_sha256
from src.server.studio.staging_utils import sanitize_ascii_extension
from src.server.studio.studio_db import get_studio_db_path, open_studio_connection

MIN_CHUNK_SIZE_BYTES = 1_048_576  # 1 MiB (enforced by studio_upload_sessions CHECK constraint)
DEFAULT_CHUNK_SIZE_BYTES = 8 * 1024 * 1024  # 8 MiB (RT-08)
MAX_UPLOAD_BYTES = 34_359_738_368  # 32 GiB (RT-04 / RT-08)
DEFAULT_MIN_FREE_DISK_BYTES = 5 * 1024 * 1024 * 1024  # 5 GiB safety guard

_UPLOAD_SESSION_COLUMNS = (
    "id, project_id, client_fingerprint, filename, mime_type, total_bytes, "
    "chunk_size, total_chunks, received_bitmap_hex, part_path, sha256_expected, "
    "status, expires_at, created_at, updated_at"
)


class UploadSessionError(Exception):
    """Base error for resumable upload operations."""

    def __init__(self, message: str, *, status_code: int = 400, error_code: str = "UPLOAD_ERROR") -> None:
        super().__init__(message)
        self.status_code = status_code
        self.error_code = error_code


class UploadNotFoundError(UploadSessionError):
    def __init__(self, session_id: str) -> None:
        super().__init__(f"Upload session not found: {session_id}", status_code=404, error_code="UPLOAD_NOT_FOUND")


class UploadChecksumError(UploadSessionError):
    def __init__(self, message: str) -> None:
        super().__init__(message, status_code=422, error_code="UPLOAD_CHECKSUM_MISMATCH")


class UploadIncompleteError(UploadSessionError):
    def __init__(self, missing_chunks: list[int]) -> None:
        super().__init__(
            f"Upload incomplete; missing chunks: {missing_chunks[:10]}",
            status_code=409,
            error_code="UPLOAD_INCOMPLETE",
        )
        self.missing_chunks = missing_chunks


class InsufficientStorageError(UploadSessionError):
    def __init__(self, message: str) -> None:
        super().__init__(message, status_code=507, error_code="INSUFFICIENT_STORAGE")


def _utc_now() -> datetime:
    return datetime.now(timezone.utc).replace(microsecond=0)


def _format_iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _parse_iso(raw: str) -> datetime:
    normalized = raw.strip()
    if normalized.endswith("Z"):
        normalized = normalized[:-1] + "+00:00"
    return datetime.fromisoformat(normalized)


def _empty_bitmap_hex(total_chunks: int) -> str:
    nbytes = max(1, (total_chunks + 7) // 8)
    return ("00" * nbytes)


def _bitmap_set(bitmap_hex: str, chunk_index: int, total_chunks: int) -> str:
    nbytes = max(1, (total_chunks + 7) // 8)
    raw = bytearray(bytes.fromhex(bitmap_hex) if bitmap_hex else b"\x00" * nbytes)
    if len(raw) < nbytes:
        raw.extend(b"\x00" * (nbytes - len(raw)))
    raw[chunk_index // 8] |= 1 << (chunk_index % 8)
    return raw.hex()


def _bitmap_decode(bitmap_hex: str, total_chunks: int) -> tuple[list[int], list[int]]:
    nbytes = max(1, (total_chunks + 7) // 8)
    raw = bytes.fromhex(bitmap_hex) if bitmap_hex else b"\x00" * nbytes
    received: list[int] = []
    missing: list[int] = []
    for idx in range(total_chunks):
        byte_idx = idx // 8
        is_set = byte_idx < len(raw) and bool(raw[byte_idx] & (1 << (idx % 8)))
        if is_set:
            received.append(idx)
        else:
            missing.append(idx)
    return received, missing


def _expected_chunk_length(chunk_index: int, total_bytes: int, chunk_size: int, total_chunks: int) -> int:
    if chunk_index < total_chunks - 1:
        return chunk_size
    remainder = total_bytes - (chunk_index * chunk_size)
    return max(0, remainder)


def _bytes_received_from_chunks(received_chunks: list[int], total_bytes: int, chunk_size: int, total_chunks: int) -> int:
    return sum(_expected_chunk_length(idx, total_bytes, chunk_size, total_chunks) for idx in received_chunks)


def _row_to_status(row: sqlite3.Row) -> dict[str, Any]:
    total_chunks = int(row["total_chunks"])
    total_bytes = int(row["total_bytes"])
    chunk_size = int(row["chunk_size"])
    received, missing = _bitmap_decode(str(row["received_bitmap_hex"] or ""), total_chunks)
    bytes_received = _bytes_received_from_chunks(received, total_bytes, chunk_size, total_chunks)
    return {
        "session_id": str(row["id"]),
        "project_id": str(row["project_id"]),
        "client_fingerprint": str(row["client_fingerprint"]),
        "filename": str(row["filename"]),
        "mime_type": str(row["mime_type"]),
        "total_bytes": total_bytes,
        "chunk_size": chunk_size,
        "total_chunks": total_chunks,
        "received_chunks": received,
        "missing_chunks": missing,
        "bytes_received": bytes_received,
        "complete_ready": len(missing) == 0,
        "sha256_expected": row["sha256_expected"],
        "status": str(row["status"]),
        "expires_at": str(row["expires_at"]),
        "created_at": str(row["created_at"]),
        "updated_at": str(row["updated_at"]),
    }


class UploadSessionManager:
    """Manages resumable chunked upload sessions backed by SQLite and atomic Win32 promotion."""

    def __init__(
        self,
        db_path: str | os.PathLike[str] | None = None,
        *,
        base_dir: str | os.PathLike[str] | None = None,
        min_free_disk_bytes: int = DEFAULT_MIN_FREE_DISK_BYTES,
    ) -> None:
        self.base_dir = Path(base_dir).resolve() if base_dir is not None else None
        self.db_path = Path(db_path) if db_path is not None else get_studio_db_path(self.base_dir)
        self.studio_root = get_studio_root(self.base_dir)
        self.min_free_disk_bytes = max(0, int(min_free_disk_bytes))

    def _connect(self) -> sqlite3.Connection:
        return open_studio_connection(self.db_path)

    def _part_dir(self) -> Path:
        p = self.studio_root / "tmp" / "uploads"
        p.mkdir(parents=True, exist_ok=True)
        return p

    def _check_disk_space(self, required_bytes: int) -> None:
        self.studio_root.mkdir(parents=True, exist_ok=True)
        free_bytes = shutil.disk_usage(self.studio_root).free
        needed = required_bytes + self.min_free_disk_bytes
        if free_bytes < needed:
            raise InsufficientStorageError(
                f"Insufficient disk space: free={free_bytes}, required={needed}"
            )

    def init_upload_session(
        self,
        project_id: str,
        filename: str,
        total_bytes: int,
        *,
        chunk_size: int = DEFAULT_CHUNK_SIZE_BYTES,
        mime_type: str = "application/octet-stream",
        client_fingerprint: str = "",
        sha256_expected: str | None = None,
        ttl_hours: int = 24,
    ) -> dict[str, Any]:
        """Create a new chunked upload session or resume an existing matching in-progress session."""
        project_id = _validate_project_id(project_id)
        if not filename or not filename.strip():
            raise UploadSessionError("filename is required")
        if total_bytes <= 0 or total_bytes > MAX_UPLOAD_BYTES:
            raise UploadSessionError(
                f"total_bytes must be between 1 and {MAX_UPLOAD_BYTES}, got {total_bytes}"
            )
        if chunk_size < MIN_CHUNK_SIZE_BYTES:
            raise UploadSessionError(
                f"chunk_size must be at least {MIN_CHUNK_SIZE_BYTES} bytes (1 MiB), got {chunk_size}"
            )

        clean_sha = sha256_expected.strip().lower() if sha256_expected else None
        if clean_sha is not None and (len(clean_sha) != 64 or any(c not in "0123456789abcdef" for c in clean_sha)):
            raise UploadSessionError("sha256_expected must be a 64-character hex digest")

        fingerprint = client_fingerprint.strip()
        now = _utc_now()

        # Attempt automatic resume when client_fingerprint matches an active session
        if fingerprint:
            conn = self._connect()
            try:
                existing = conn.execute(
                    f"""
                    SELECT {_UPLOAD_SESSION_COLUMNS}
                    FROM studio_upload_sessions
                    WHERE project_id = ? AND client_fingerprint = ? AND total_bytes = ? AND status = 'in_progress'
                    ORDER BY created_at DESC
                    LIMIT 1;
                    """,
                    (project_id, fingerprint, int(total_bytes)),
                ).fetchone()
                if existing is not None:
                    if _parse_iso(str(existing["expires_at"])) > now and Path(str(existing["part_path"])).exists():
                        status_payload = _row_to_status(existing)
                        status_payload["resumed"] = True
                        return status_payload
            finally:
                conn.close()

        self._check_disk_space(int(total_bytes))

        session_id = f"upl_{uuid.uuid4().hex[:12]}"
        total_chunks = max(1, math.ceil(int(total_bytes) / int(chunk_size)))
        bitmap_hex = _empty_bitmap_hex(total_chunks)
        part_path = self._part_dir() / f"{session_id}.part"

        # Pre-create .part file safely
        with open(part_path, "wb") as fh:
            fh.truncate(int(total_bytes))

        created_iso = _format_iso(now)
        expires_iso = _format_iso(now + timedelta(hours=max(1, int(ttl_hours))))

        conn = self._connect()
        try:
            if project_id:
                conn.execute(
                    """
                    INSERT OR IGNORE INTO studio_projects (
                        id, title, width, height, fps_num, fps_den, aspect_ratio,
                        duration_us, safe_mode_tag, thumbnail_path, project_json,
                        revision, created_at, updated_at, deleted_at
                    ) VALUES (?, ?, 1920, 1080, 30, 1, '16:9', 0, 'standard', NULL, '{}', 1, ?, ?, NULL);
                    """,
                    (project_id, project_id, created_iso, created_iso),
                )
            conn.execute(
                f"""
                INSERT INTO studio_upload_sessions ({_UPLOAD_SESSION_COLUMNS})
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);
                """,
                (
                    session_id,
                    project_id,
                    fingerprint or session_id,
                    Path(filename).name,
                    mime_type or "application/octet-stream",
                    int(total_bytes),
                    int(chunk_size),
                    total_chunks,
                    bitmap_hex,
                    str(part_path),
                    clean_sha,
                    "in_progress",
                    expires_iso,
                    created_iso,
                    created_iso,
                ),
            )
            conn.commit()
            row = conn.execute(
                f"SELECT {_UPLOAD_SESSION_COLUMNS} FROM studio_upload_sessions WHERE id = ?;",
                (session_id,),
            ).fetchone()
            assert row is not None
            payload = _row_to_status(row)
            payload["resumed"] = False
            return payload
        except Exception:
            safe_unlink_or_tombstone(part_path, lease_registry=DEFAULT_FILE_LEASES)
            raise
        finally:
            conn.close()

    def get_upload_status(self, session_id: str) -> dict[str, Any]:
        """Return current upload session progress, received chunks, and missing chunks."""
        conn = self._connect()
        try:
            row = conn.execute(
                f"SELECT {_UPLOAD_SESSION_COLUMNS} FROM studio_upload_sessions WHERE id = ?;",
                (session_id,),
            ).fetchone()
            if row is None:
                raise UploadNotFoundError(session_id)

            if str(row["status"]) == "in_progress" and _parse_iso(str(row["expires_at"])) <= _utc_now():
                now_iso = _format_iso(_utc_now())
                conn.execute(
                    "UPDATE studio_upload_sessions SET status = 'expired', updated_at = ? WHERE id = ?;",
                    (now_iso, session_id),
                )
                conn.commit()
                row = conn.execute(
                    f"SELECT {_UPLOAD_SESSION_COLUMNS} FROM studio_upload_sessions WHERE id = ?;",
                    (session_id,),
                ).fetchone()
                assert row is not None

            return _row_to_status(row)
        finally:
            conn.close()

    def append_chunk(
        self,
        session_id: str,
        chunk_index: int,
        data: bytes,
        *,
        chunk_sha256: str | None = None,
    ) -> dict[str, Any]:
        """Validate and write a single chunk at its exact byte offset, updating the SQLite bitmap."""
        conn = self._connect()
        try:
            row = conn.execute(
                f"SELECT {_UPLOAD_SESSION_COLUMNS} FROM studio_upload_sessions WHERE id = ?;",
                (session_id,),
            ).fetchone()
            if row is None:
                raise UploadNotFoundError(session_id)

            status = str(row["status"])
            if status != "in_progress":
                raise UploadSessionError(
                    f"Upload session {session_id} is not in_progress (status={status})",
                    status_code=409,
                    error_code="UPLOAD_INVALID_STATE",
                )
            if _parse_iso(str(row["expires_at"])) <= _utc_now():
                conn.execute(
                    "UPDATE studio_upload_sessions SET status = 'expired', updated_at = ? WHERE id = ?;",
                    (_format_iso(_utc_now()), session_id),
                )
                conn.commit()
                raise UploadSessionError(
                    f"Upload session {session_id} has expired",
                    status_code=410,
                    error_code="UPLOAD_EXPIRED",
                )

            total_bytes = int(row["total_bytes"])
            chunk_size = int(row["chunk_size"])
            total_chunks = int(row["total_chunks"])
            if chunk_index < 0 or chunk_index >= total_chunks:
                raise UploadSessionError(
                    f"chunk_index {chunk_index} out of range [0, {total_chunks - 1}]",
                    status_code=400,
                    error_code="INVALID_CHUNK_INDEX",
                )

            expected_len = _expected_chunk_length(chunk_index, total_bytes, chunk_size, total_chunks)
            if len(data) != expected_len:
                raise UploadSessionError(
                    f"Chunk {chunk_index} size mismatch: expected {expected_len} bytes, got {len(data)}",
                    status_code=400,
                    error_code="INVALID_CHUNK_SIZE",
                )

            if chunk_sha256:
                actual_chunk_sha = hashlib.sha256(data).hexdigest().lower()
                if not hmac.compare_digest(actual_chunk_sha, chunk_sha256.strip().lower()):
                    raise UploadChecksumError(
                        f"Chunk {chunk_index} SHA-256 mismatch: expected {chunk_sha256}, got {actual_chunk_sha}"
                    )

            part_path = Path(str(row["part_path"]))
            if not part_path.exists():
                part_path.parent.mkdir(parents=True, exist_ok=True)
                with open(part_path, "wb") as fh:
                    fh.truncate(total_bytes)

            offset = chunk_index * chunk_size
            with open(part_path, "r+b") as fh:
                fh.seek(offset)
                fh.write(data)
                fh.flush()

            new_bitmap = _bitmap_set(str(row["received_bitmap_hex"] or ""), chunk_index, total_chunks)
            now_iso = _format_iso(_utc_now())
            conn.execute(
                """
                UPDATE studio_upload_sessions
                SET received_bitmap_hex = ?, updated_at = ?
                WHERE id = ?;
                """,
                (new_bitmap, now_iso, session_id),
            )
            conn.commit()

            updated = conn.execute(
                f"SELECT {_UPLOAD_SESSION_COLUMNS} FROM studio_upload_sessions WHERE id = ?;",
                (session_id,),
            ).fetchone()
            assert updated is not None
            payload = _row_to_status(updated)
            payload["chunk_index"] = chunk_index
            return payload
        finally:
            conn.close()

    def complete_upload_session(
        self,
        session_id: str,
        *,
        sha256_expected: str | None = None,
        auto_ingest: bool = False,
        folder_id: str | None = None,
    ) -> dict[str, Any]:
        """Verify completeness & SHA-256, promote `.part` atomically via `atomic_replace_win32`."""
        conn = self._connect()
        try:
            row = conn.execute(
                f"SELECT {_UPLOAD_SESSION_COLUMNS} FROM studio_upload_sessions WHERE id = ?;",
                (session_id,),
            ).fetchone()
            if row is None:
                raise UploadNotFoundError(session_id)

            status = str(row["status"])
            if status != "in_progress":
                raise UploadSessionError(
                    f"Cannot complete upload session in status {status!r}",
                    status_code=409,
                    error_code="UPLOAD_INVALID_STATE",
                )

            total_chunks = int(row["total_chunks"])
            total_bytes = int(row["total_bytes"])
            _, missing = _bitmap_decode(str(row["received_bitmap_hex"] or ""), total_chunks)
            if missing:
                raise UploadIncompleteError(missing)

            part_path = Path(str(row["part_path"]))
            if not part_path.exists():
                raise UploadSessionError("Upload staging file is missing", status_code=404, error_code="PART_MISSING")
            if part_path.stat().st_size != total_bytes:
                raise UploadSessionError(
                    f"Upload size mismatch: expected {total_bytes}, got {part_path.stat().st_size}",
                    status_code=422,
                    error_code="UPLOAD_SIZE_MISMATCH",
                )

            expected_digest = (sha256_expected or row["sha256_expected"] or "").strip().lower() or None
            if expected_digest is not None and (
                len(expected_digest) != 64 or any(c not in "0123456789abcdef" for c in expected_digest)
            ):
                raise UploadChecksumError("Invalid sha256_expected format")

            now_iso = _format_iso(_utc_now())
            conn.execute(
                "UPDATE studio_upload_sessions SET status = 'completing', updated_at = ? WHERE id = ?;",
                (now_iso, session_id),
            )
            conn.commit()
        finally:
            conn.close()

        actual_sha256 = compute_sha256(part_path)
        if expected_digest is not None and not hmac.compare_digest(actual_sha256, expected_digest):
            # Revert to in_progress without promoting corrupt payload
            conn = self._connect()
            try:
                conn.execute(
                    "UPDATE studio_upload_sessions SET status = 'in_progress', updated_at = ? WHERE id = ?;",
                    (_format_iso(_utc_now()), session_id),
                )
                conn.commit()
            finally:
                conn.close()
            raise UploadChecksumError(
                f"Final SHA-256 mismatch: expected {expected_digest}, got {actual_sha256}"
            )

        project_id = _validate_project_id(str(row["project_id"]))
        filename = str(row["filename"])
        ext = sanitize_ascii_extension(filename)
        projects_root = self.studio_root / "projects"
        projects_root.mkdir(parents=True, exist_ok=True)
        project_dir = safe_resolve_under(projects_root, project_id)
        uploads_dir = project_dir / "uploads"
        uploads_dir.mkdir(parents=True, exist_ok=True)
        final_path = safe_resolve_under(uploads_dir, f"{session_id}{ext}")

        atomic_replace_win32(part_path, final_path)

        conn = self._connect()
        try:
            conn.execute(
                """
                UPDATE studio_upload_sessions
                SET status = 'completed', sha256_expected = ?, updated_at = ?
                WHERE id = ?;
                """,
                (actual_sha256, _format_iso(_utc_now()), session_id),
            )
            conn.commit()
        finally:
            conn.close()

        result: dict[str, Any] = {
            "session_id": session_id,
            "project_id": project_id,
            "status": "completed",
            "filename": filename,
            "file_path": str(final_path),
            "sha256": actual_sha256,
            "total_bytes": total_bytes,
        }

        if auto_ingest:
            repo = MediaBinRepository(self.db_path, base_dir=self.base_dir)
            result["asset"] = repo.import_local_asset(
                project_id=project_id,
                file_path=final_path,
                source_kind="local_upload",
                source_ref=filename,
                folder_id=folder_id,
            )

        return result

    def abort_upload_session(self, session_id: str) -> dict[str, Any]:
        """Abort an upload session and safely clean up its `.part` file."""
        conn = self._connect()
        try:
            row = conn.execute(
                f"SELECT {_UPLOAD_SESSION_COLUMNS} FROM studio_upload_sessions WHERE id = ?;",
                (session_id,),
            ).fetchone()
            if row is None:
                raise UploadNotFoundError(session_id)

            part_path = Path(str(row["part_path"]))
            if str(row["status"]) != "completed":
                safe_unlink_or_tombstone(part_path, lease_registry=DEFAULT_FILE_LEASES)

            now_iso = _format_iso(_utc_now())
            conn.execute(
                "UPDATE studio_upload_sessions SET status = 'aborted', updated_at = ? WHERE id = ?;",
                (now_iso, session_id),
            )
            conn.commit()
            return {"session_id": session_id, "status": "aborted"}
        finally:
            conn.close()


# ---------------------------------------------------------------------------
# Module-level convenience functions (matching WS2 API contract)
# ---------------------------------------------------------------------------


def init_upload_session(
    project_id: str,
    filename: str,
    total_bytes: int,
    *,
    chunk_size: int = DEFAULT_CHUNK_SIZE_BYTES,
    mime_type: str = "application/octet-stream",
    client_fingerprint: str = "",
    sha256_expected: str | None = None,
    db_path: str | os.PathLike[str] | None = None,
    base_dir: str | os.PathLike[str] | None = None,
    min_free_disk_bytes: int = DEFAULT_MIN_FREE_DISK_BYTES,
) -> dict[str, Any]:
    mgr = UploadSessionManager(db_path=db_path, base_dir=base_dir, min_free_disk_bytes=min_free_disk_bytes)
    return mgr.init_upload_session(
        project_id=project_id,
        filename=filename,
        total_bytes=total_bytes,
        chunk_size=chunk_size,
        mime_type=mime_type,
        client_fingerprint=client_fingerprint,
        sha256_expected=sha256_expected,
    )


def append_chunk(
    session_id: str,
    chunk_index: int,
    data: bytes,
    *,
    chunk_sha256: str | None = None,
    db_path: str | os.PathLike[str] | None = None,
    base_dir: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    mgr = UploadSessionManager(db_path=db_path, base_dir=base_dir)
    return mgr.append_chunk(session_id, chunk_index, data, chunk_sha256=chunk_sha256)


def get_upload_status(
    session_id: str,
    *,
    db_path: str | os.PathLike[str] | None = None,
    base_dir: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    mgr = UploadSessionManager(db_path=db_path, base_dir=base_dir)
    return mgr.get_upload_status(session_id)


def complete_upload_session(
    session_id: str,
    *,
    sha256_expected: str | None = None,
    auto_ingest: bool = False,
    db_path: str | os.PathLike[str] | None = None,
    base_dir: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    mgr = UploadSessionManager(db_path=db_path, base_dir=base_dir)
    return mgr.complete_upload_session(session_id, sha256_expected=sha256_expected, auto_ingest=auto_ingest)


def abort_upload_session(
    session_id: str,
    *,
    db_path: str | os.PathLike[str] | None = None,
    base_dir: str | os.PathLike[str] | None = None,
) -> dict[str, Any]:
    mgr = UploadSessionManager(db_path=db_path, base_dir=base_dir)
    return mgr.abort_upload_session(session_id)
