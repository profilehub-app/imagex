"""SQLite WAL persistence store for Notification Engine v2 watch targets and seen items."""

from __future__ import annotations

from contextlib import closing
from datetime import datetime, timezone
import json
from pathlib import Path
import sqlite3
import threading
from typing import Any, Iterable

from src.core.runtime_paths import get_app_base_dir

_DEFAULT_DB_FILENAME = "notifications.sqlite3"


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _decode_legacy_baseline_ids(raw: Any) -> list[str]:
    if isinstance(raw, list):
        return [str(x).strip() for x in raw if str(x).strip()]
    if not isinstance(raw, str):
        return []
    cleaned = raw.strip()
    if not cleaned:
        return []
    try:
        parsed = json.loads(cleaned)
        if isinstance(parsed, list):
            return [str(x).strip() for x in parsed if str(x).strip()]
    except Exception:
        pass
    return [cleaned]


class NotificationsStore:
    """Thread-safe SQLite WAL store for watched targets, HTTP validators, and seen item baselines."""

    def __init__(self, data_dir_or_db_path: Path | str | None = None):
        self._lock = threading.RLock()
        if data_dir_or_db_path is None:
            self.db_path = get_app_base_dir() / "data" / _DEFAULT_DB_FILENAME
        else:
            candidate = Path(data_dir_or_db_path)
            if candidate.suffix.lower() in (".sqlite3", ".sqlite", ".db"):
                self.db_path = candidate
            else:
                self.db_path = candidate / _DEFAULT_DB_FILENAME

        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._init_schema()
        self.migrate_legacy_baselines(self.db_path.parent / "notifications_state.json")

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=10.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("PRAGMA busy_timeout=5000")
        return conn

    def _init_schema(self) -> None:
        with self._lock, closing(self._connect()) as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS watch_targets (
                    target_key TEXT PRIMARY KEY,
                    kind TEXT NOT NULL DEFAULT '',
                    url_or_id TEXT NOT NULL DEFAULT '',
                    display_name TEXT NOT NULL DEFAULT '',
                    source TEXT NOT NULL DEFAULT '',
                    enabled_at TEXT,
                    etag TEXT,
                    last_modified TEXT,
                    last_checked_at TEXT,
                    next_check_at TEXT,
                    error_streak INTEGER DEFAULT 0,
                    last_error TEXT,
                    watermark_published_at TEXT
                );

                CREATE TABLE IF NOT EXISTS seen_items (
                    target_key TEXT NOT NULL,
                    item_id TEXT NOT NULL,
                    published_at TEXT,
                    first_seen_at TEXT NOT NULL,
                    PRIMARY KEY(target_key, item_id)
                );

                CREATE TABLE IF NOT EXISTS store_meta (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );

                CREATE INDEX IF NOT EXISTS idx_watch_targets_kind
                    ON watch_targets(kind);
                CREATE INDEX IF NOT EXISTS idx_seen_items_target
                    ON seen_items(target_key);
                """
            )
            conn.commit()

    def migrate_legacy_baselines(
        self,
        state_json_path: Path | None = None,
        *,
        creator_baselines: dict[str, Any] | None = None,
        music_baselines: dict[str, Any] | None = None,
    ) -> int:
        """One-time migration of legacy creatorWatchBaselines / musicWatchBaselines into seen_items."""
        with self._lock, closing(self._connect()) as conn:
            already = conn.execute(
                "SELECT value FROM store_meta WHERE key = 'legacy_baselines_migrated'"
            ).fetchone()
            if already is not None and creator_baselines is None and music_baselines is None:
                return 0

            c_map: dict[str, Any] = {}
            m_map: dict[str, Any] = {}

            if creator_baselines is not None:
                c_map = dict(creator_baselines)
            if music_baselines is not None:
                m_map = dict(music_baselines)

            if creator_baselines is None and music_baselines is None:
                path = state_json_path or (self.db_path.parent / "notifications_state.json")
                if path.exists():
                    try:
                        raw = json.loads(path.read_text(encoding="utf-8"))
                        if isinstance(raw, dict):
                            if isinstance(raw.get("creatorWatchBaselines"), dict):
                                c_map = raw["creatorWatchBaselines"]
                            if isinstance(raw.get("musicWatchBaselines"), dict):
                                m_map = raw["musicWatchBaselines"]
                    except Exception:
                        pass

            now_iso = _utc_now_iso()
            inserted = 0

            for kind, mapping in (("creator", c_map), ("music", m_map)):
                for raw_key, raw_val in mapping.items():
                    target_key = str(raw_key or "").strip()
                    if not target_key:
                        continue
                    ids = _decode_legacy_baseline_ids(raw_val)
                    if not ids:
                        continue
                    conn.execute(
                        """
                        INSERT OR IGNORE INTO watch_targets (
                            target_key, kind, url_or_id, display_name, source, enabled_at
                        ) VALUES (?, ?, ?, ?, ?, ?)
                        """,
                        (target_key, kind, target_key, "", "", now_iso),
                    )
                    for item_id in ids:
                        cur = conn.execute(
                            """
                            INSERT OR IGNORE INTO seen_items (
                                target_key, item_id, published_at, first_seen_at
                            ) VALUES (?, ?, ?, ?)
                            """,
                            (target_key, item_id, None, now_iso),
                        )
                        if cur.rowcount > 0:
                            inserted += 1

            conn.execute(
                "INSERT OR REPLACE INTO store_meta (key, value) VALUES ('legacy_baselines_migrated', ?)",
                (now_iso,),
            )
            conn.commit()
            return inserted

    @staticmethod
    def _row_to_target(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "target_key": row["target_key"],
            "kind": row["kind"],
            "url_or_id": row["url_or_id"],
            "display_name": row["display_name"],
            "source": row["source"],
            "enabled_at": row["enabled_at"],
            "etag": row["etag"],
            "last_modified": row["last_modified"],
            "last_checked_at": row["last_checked_at"],
            "next_check_at": row["next_check_at"],
            "error_streak": int(row["error_streak"] or 0),
            "last_error": row["last_error"],
            "watermark_published_at": row["watermark_published_at"],
        }

    def get_target(self, key: str) -> dict[str, Any] | None:
        clean_key = (key or "").strip()
        if not clean_key:
            return None
        with self._lock, closing(self._connect()) as conn:
            row = conn.execute(
                "SELECT * FROM watch_targets WHERE target_key = ?",
                (clean_key,),
            ).fetchone()
            return self._row_to_target(row) if row is not None else None

    def upsert_target(
        self,
        target_key: str,
        *,
        kind: str | None = None,
        url_or_id: str | None = None,
        display_name: str | None = None,
        source: str | None = None,
        enabled_at: str | None = None,
        etag: str | None = None,
        last_modified: str | None = None,
        last_checked_at: str | None = None,
        next_check_at: str | None = None,
        error_streak: int | None = None,
        last_error: str | None = None,
        watermark_published_at: str | None = None,
    ) -> dict[str, Any]:
        clean_key = (target_key or "").strip()
        if not clean_key:
            raise ValueError("target_key is required")

        with self._lock, closing(self._connect()) as conn:
            existing = conn.execute(
                "SELECT * FROM watch_targets WHERE target_key = ?",
                (clean_key,),
            ).fetchone()
            now_iso = _utc_now_iso()

            if existing is None:
                record = {
                    "target_key": clean_key,
                    "kind": str(kind or ""),
                    "url_or_id": str(url_or_id or ""),
                    "display_name": str(display_name or ""),
                    "source": str(source or ""),
                    "enabled_at": enabled_at if enabled_at is not None else now_iso,
                    "etag": etag,
                    "last_modified": last_modified,
                    "last_checked_at": last_checked_at,
                    "next_check_at": next_check_at,
                    "error_streak": int(error_streak) if error_streak is not None else 0,
                    "last_error": last_error,
                    "watermark_published_at": watermark_published_at,
                }
                conn.execute(
                    """
                    INSERT INTO watch_targets (
                        target_key, kind, url_or_id, display_name, source,
                        enabled_at, etag, last_modified, last_checked_at,
                        next_check_at, error_streak, last_error, watermark_published_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        record["target_key"],
                        record["kind"],
                        record["url_or_id"],
                        record["display_name"],
                        record["source"],
                        record["enabled_at"],
                        record["etag"],
                        record["last_modified"],
                        record["last_checked_at"],
                        record["next_check_at"],
                        record["error_streak"],
                        record["last_error"],
                        record["watermark_published_at"],
                    ),
                )
            else:
                record = self._row_to_target(existing)
                updates: dict[str, Any] = {
                    "kind": kind,
                    "url_or_id": url_or_id,
                    "display_name": display_name,
                    "source": source,
                    "enabled_at": enabled_at,
                    "etag": etag,
                    "last_modified": last_modified,
                    "last_checked_at": last_checked_at,
                    "next_check_at": next_check_at,
                    "error_streak": int(error_streak) if error_streak is not None else None,
                    "last_error": last_error,
                    "watermark_published_at": watermark_published_at,
                }
                for col, val in updates.items():
                    if val is not None:
                        record[col] = val

                conn.execute(
                    """
                    UPDATE watch_targets
                    SET kind = ?, url_or_id = ?, display_name = ?, source = ?,
                        enabled_at = ?, etag = ?, last_modified = ?, last_checked_at = ?,
                        next_check_at = ?, error_streak = ?, last_error = ?, watermark_published_at = ?
                    WHERE target_key = ?
                    """,
                    (
                        record["kind"],
                        record["url_or_id"],
                        record["display_name"],
                        record["source"],
                        record["enabled_at"],
                        record["etag"],
                        record["last_modified"],
                        record["last_checked_at"],
                        record["next_check_at"],
                        record["error_streak"],
                        record["last_error"],
                        record["watermark_published_at"],
                        clean_key,
                    ),
                )
            conn.commit()
            return record

    def delete_target(self, target_key: str) -> bool:
        clean_key = (target_key or "").strip()
        if not clean_key:
            return False
        with self._lock, closing(self._connect()) as conn:
            cur = conn.execute("DELETE FROM watch_targets WHERE target_key = ?", (clean_key,))
            conn.commit()
            return cur.rowcount > 0

    def has_seen(self, target_key: str, item_id: str) -> bool:
        clean_key = (target_key or "").strip()
        clean_item = (item_id or "").strip()
        if not clean_key or not clean_item:
            return False
        with self._lock, closing(self._connect()) as conn:
            row = conn.execute(
                "SELECT 1 FROM seen_items WHERE target_key = ? AND item_id = ? LIMIT 1",
                (clean_key, clean_item),
            ).fetchone()
            return row is not None

    def mark_seen_batch(
        self,
        target_key: str,
        items: Iterable[tuple[str, str | None] | str],
    ) -> int:
        clean_key = (target_key or "").strip()
        if not clean_key:
            return 0
        now_iso = _utc_now_iso()
        rows: list[tuple[str, str, str | None, str]] = []
        for entry in items:
            if isinstance(entry, tuple):
                raw_id = str(entry[0] or "").strip()
                pub = str(entry[1]).strip() if len(entry) > 1 and entry[1] else None
            else:
                raw_id = str(entry or "").strip()
                pub = None
            if raw_id:
                rows.append((clean_key, raw_id, pub, now_iso))

        if not rows:
            return 0

        with self._lock, closing(self._connect()) as conn:
            before = conn.total_changes
            conn.executemany(
                """
                INSERT OR IGNORE INTO seen_items (
                    target_key, item_id, published_at, first_seen_at
                ) VALUES (?, ?, ?, ?)
                """,
                rows,
            )
            inserted = conn.total_changes - before
            conn.commit()
            return inserted

    def count_seen(self, target_key: str) -> int:
        clean_key = (target_key or "").strip()
        if not clean_key:
            return 0
        with self._lock, closing(self._connect()) as conn:
            row = conn.execute(
                "SELECT COUNT(*) AS cnt FROM seen_items WHERE target_key = ?",
                (clean_key,),
            ).fetchone()
            return int(row["cnt"]) if row is not None else 0

    def list_targets(self, kind: str | None = None) -> list[dict[str, Any]]:
        with self._lock, closing(self._connect()) as conn:
            if kind is not None and kind.strip():
                rows = conn.execute(
                    "SELECT * FROM watch_targets WHERE kind = ? ORDER BY target_key ASC",
                    (kind.strip(),),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM watch_targets ORDER BY kind ASC, target_key ASC"
                ).fetchall()
            return [self._row_to_target(r) for r in rows]

    def get_health_summary(self) -> dict[str, Any]:
        with self._lock, closing(self._connect()) as conn:
            total_row = conn.execute(
                """
                SELECT
                    COUNT(*) AS total,
                    SUM(CASE WHEN COALESCE(error_streak, 0) > 0 THEN 1 ELSE 0 END) AS failing,
                    MAX(last_checked_at) AS last_checked_at
                FROM watch_targets
                """
            ).fetchone()
            kind_rows = conn.execute(
                "SELECT kind, COUNT(*) AS cnt FROM watch_targets GROUP BY kind"
            ).fetchall()
            seen_row = conn.execute("SELECT COUNT(*) AS cnt FROM seen_items").fetchone()

            by_kind: dict[str, int] = {}
            for row in kind_rows:
                k = str(row["kind"] or "unknown")
                by_kind[k] = int(row["cnt"] or 0)

            return {
                "totalTargets": int(total_row["total"] or 0) if total_row else 0,
                "byKind": by_kind,
                "failingTargets": int(total_row["failing"] or 0) if total_row else 0,
                "totalSeenItems": int(seen_row["cnt"] or 0) if seen_row else 0,
                "lastCheckedAt": total_row["last_checked_at"] if total_row else None,
            }


__all__ = ["NotificationsStore"]
