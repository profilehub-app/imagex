"""SQLite WAL v2 persistence store for Notification Engine watch targets, seen items, dates, and observability."""

from __future__ import annotations

from contextlib import closing
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
import re
import sqlite3
import threading
from typing import Any, Callable, Iterable

from src.core.runtime_paths import get_app_base_dir

_DEFAULT_DB_FILENAME = "notifications.sqlite3"
_SCHEMA_VERSION_V2 = 2


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _parse_iso_dt(raw: Any) -> datetime | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    text = raw.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
        return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt.astimezone(timezone.utc)
    except ValueError:
        return None


_YT_HEALTHY_STATUSES = frozenset({"ok", "304", "seeded"})
_YT_NOT_FOUND_ERRORS = frozenset({"channel_lookup_http_404", "channel_lookup_http_410"})
_YT_TAB_SUFFIX_RE = re.compile(
    r"/(?:videos|shorts|streams|live|playlists|featured|community|about|releases|podcasts|courses|store|channels|posts|search)/?(?:[?#].*)?$",
    re.IGNORECASE,
)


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


def _safe_json_loads(raw: Any, fallback: Any) -> Any:
    if raw is None or raw == "":
        return fallback
    if isinstance(raw, (list, dict)):
        return raw
    if not isinstance(raw, str):
        return fallback
    try:
        parsed = json.loads(raw)
        if isinstance(fallback, dict) and isinstance(parsed, dict):
            return parsed
        if isinstance(fallback, list) and isinstance(parsed, list):
            return parsed
    except Exception:
        pass
    return fallback


def _encode_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


_WATCH_TARGET_NEW_COLUMNS: tuple[tuple[str, str], ...] = (
    ("avatar_url", "TEXT DEFAULT ''"),
    ("adapter", "TEXT DEFAULT ''"),
    ("tier", "TEXT DEFAULT 'tier_b'"),
    ("is_nsfw", "INTEGER DEFAULT 0"),
    ("paused", "INTEGER DEFAULT 0"),
    ("watched_sections_json", "TEXT DEFAULT '[]'"),
    ("resolved_feed_url", "TEXT DEFAULT ''"),
    ("resolved_channel_id", "TEXT DEFAULT ''"),
    ("last_known_page", "INTEGER DEFAULT 1"),
    ("head_anchors_json", "TEXT DEFAULT '{}'"),
    ("max_numeric_id_json", "TEXT DEFAULT '{}'"),
    ("pending_candidates_json", "TEXT DEFAULT '{}'"),
    ("cadence_seconds", "INTEGER DEFAULT 300"),
    ("last_new_item_at", "TEXT"),
    ("consecutive_304", "INTEGER DEFAULT 0"),
    ("last_status", "TEXT DEFAULT 'pending'"),
)


class NotificationsStore:
    """Thread-safe SQLite WAL store for watched targets, HTTP validators, section baselines, dates, and quotas."""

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
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("PRAGMA busy_timeout=5000")
        return conn

    def _init_schema(self) -> None:
        with self._lock, closing(self._connect()) as conn:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS schema_migrations (
                    version INTEGER PRIMARY KEY,
                    name TEXT NOT NULL,
                    applied_at TEXT NOT NULL
                );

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

                CREATE TABLE IF NOT EXISTS store_meta (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS media_dates (
                    canonical_url TEXT PRIMARY KEY,
                    provider TEXT NOT NULL,
                    published_at TEXT,
                    date_precision TEXT NOT NULL,
                    date_source TEXT NOT NULL,
                    status TEXT NOT NULL,
                    fetched_at TEXT NOT NULL,
                    expires_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS watch_events (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    target_key TEXT NOT NULL,
                    provider TEXT NOT NULL,
                    adapter TEXT NOT NULL DEFAULT '',
                    section TEXT NOT NULL DEFAULT '',
                    event_type TEXT NOT NULL,
                    http_status INTEGER,
                    duration_ms INTEGER,
                    items_scanned INTEGER DEFAULT 0,
                    fresh_count INTEGER DEFAULT 0,
                    detail TEXT,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS host_quota_state (
                    host TEXT PRIMARY KEY,
                    remaining INTEGER,
                    limit_total INTEGER,
                    reset_at TEXT,
                    backoff_until TEXT,
                    consecutive_errors INTEGER DEFAULT 0,
                    last_status_code INTEGER,
                    updated_at TEXT NOT NULL
                );

                CREATE INDEX IF NOT EXISTS idx_watch_targets_kind
                    ON watch_targets(kind);
                CREATE INDEX IF NOT EXISTS idx_watch_targets_next_check
                    ON watch_targets(next_check_at);
                CREATE INDEX IF NOT EXISTS idx_media_dates_expires
                    ON media_dates(expires_at);
                CREATE INDEX IF NOT EXISTS idx_watch_events_target
                    ON watch_events(target_key, created_at DESC);
                CREATE INDEX IF NOT EXISTS idx_watch_events_created
                    ON watch_events(created_at DESC);
                """
            )

            # Ensure v2 columns exist on watch_targets (idempotent)
            existing_target_cols = {
                str(row["name"])
                for row in conn.execute("PRAGMA table_info(watch_targets)").fetchall()
            }
            for col_name, col_def in _WATCH_TARGET_NEW_COLUMNS:
                if col_name not in existing_target_cols:
                    conn.execute(f"ALTER TABLE watch_targets ADD COLUMN {col_name} {col_def}")

            # Ensure seen_items has v2 composite primary key (target_key, section, item_id)
            seen_exists = (
                conn.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='seen_items'"
                ).fetchone()
                is not None
            )
            if not seen_exists:
                conn.execute(
                    """
                    CREATE TABLE seen_items (
                        target_key TEXT NOT NULL,
                        section TEXT NOT NULL DEFAULT 'default',
                        item_id TEXT NOT NULL,
                        numeric_id INTEGER,
                        published_at TEXT,
                        first_seen_at TEXT NOT NULL,
                        PRIMARY KEY(target_key, section, item_id)
                    )
                    """
                )
            else:
                seen_cols = {
                    str(row["name"])
                    for row in conn.execute("PRAGMA table_info(seen_items)").fetchall()
                }
                if "section" not in seen_cols or "numeric_id" not in seen_cols:
                    conn.execute("DROP TABLE IF EXISTS seen_items_v2")
                    conn.execute(
                        """
                        CREATE TABLE seen_items_v2 (
                            target_key TEXT NOT NULL,
                            section TEXT NOT NULL DEFAULT 'default',
                            item_id TEXT NOT NULL,
                            numeric_id INTEGER,
                            published_at TEXT,
                            first_seen_at TEXT NOT NULL,
                            PRIMARY KEY(target_key, section, item_id)
                        )
                        """
                    )
                    conn.execute(
                        """
                        INSERT OR IGNORE INTO seen_items_v2 (
                            target_key, section, item_id, numeric_id, published_at, first_seen_at
                        )
                        SELECT target_key, 'default', item_id, NULL, published_at, first_seen_at
                        FROM seen_items
                        """
                    )
                    conn.execute("DROP TABLE seen_items")
                    conn.execute("ALTER TABLE seen_items_v2 RENAME TO seen_items")

            conn.execute(
                """
                CREATE INDEX IF NOT EXISTS idx_seen_items_target
                    ON seen_items(target_key)
                """
            )
            conn.execute(
                """
                CREATE INDEX IF NOT EXISTS idx_seen_items_target_sec
                    ON seen_items(target_key, section, first_seen_at DESC)
                """
            )

            # Record migration versions idempotently
            now_iso = _utc_now_iso()
            conn.execute(
                "INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
                (1, "v1_watch_targets_and_seen_items", now_iso),
            )
            conn.execute(
                "INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
                (_SCHEMA_VERSION_V2, "v2_multi_section_dates_observability", now_iso),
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
                    if not target_key or target_key.endswith("#sort_latest_v2"):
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
                                target_key, section, item_id, numeric_id, published_at, first_seen_at
                            ) VALUES (?, 'default', ?, NULL, ?, ?)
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
        keys = set(row.keys())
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
            "avatar_url": row["avatar_url"] if "avatar_url" in keys and row["avatar_url"] else "",
            "adapter": row["adapter"] if "adapter" in keys and row["adapter"] else "",
            "tier": row["tier"] if "tier" in keys and row["tier"] else "tier_b",
            "is_nsfw": bool(row["is_nsfw"]) if "is_nsfw" in keys else False,
            "paused": bool(row["paused"]) if "paused" in keys else False,
            "watched_sections": _safe_json_loads(row["watched_sections_json"] if "watched_sections_json" in keys else "[]", []),
            "resolved_feed_url": row["resolved_feed_url"] if "resolved_feed_url" in keys and row["resolved_feed_url"] else "",
            "resolved_channel_id": row["resolved_channel_id"] if "resolved_channel_id" in keys and row["resolved_channel_id"] else "",
            "last_known_page": int(row["last_known_page"] or 1) if "last_known_page" in keys else 1,
            "head_anchors": _safe_json_loads(row["head_anchors_json"] if "head_anchors_json" in keys else "{}", {}),
            "max_numeric_id": _safe_json_loads(row["max_numeric_id_json"] if "max_numeric_id_json" in keys else "{}", {}),
            "pending_candidates": _safe_json_loads(row["pending_candidates_json"] if "pending_candidates_json" in keys else "{}", {}),
            "cadence_seconds": int(row["cadence_seconds"] or 300) if "cadence_seconds" in keys else 300,
            "last_new_item_at": row["last_new_item_at"] if "last_new_item_at" in keys else None,
            "consecutive_304": int(row["consecutive_304"] or 0) if "consecutive_304" in keys else 0,
            "last_status": row["last_status"] if "last_status" in keys and row["last_status"] else "pending",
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
        avatar_url: str | None = None,
        adapter: str | None = None,
        tier: str | None = None,
        is_nsfw: bool | None = None,
        paused: bool | None = None,
        watched_sections: list[str] | None = None,
        resolved_feed_url: str | None = None,
        resolved_channel_id: str | None = None,
        last_known_page: int | None = None,
        head_anchors: dict[str, list[str]] | None = None,
        max_numeric_id: dict[str, int] | None = None,
        pending_candidates: dict[str, dict[str, str]] | None = None,
        cadence_seconds: int | None = None,
        last_new_item_at: str | None = None,
        consecutive_304: int | None = None,
        last_status: str | None = None,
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
                    "avatar_url": str(avatar_url or ""),
                    "adapter": str(adapter or ""),
                    "tier": str(tier or "tier_b"),
                    "is_nsfw": 1 if is_nsfw else 0,
                    "paused": 1 if paused else 0,
                    "watched_sections_json": _encode_json(list(watched_sections or [])),
                    "resolved_feed_url": str(resolved_feed_url or ""),
                    "resolved_channel_id": str(resolved_channel_id or ""),
                    "last_known_page": max(1, int(last_known_page)) if last_known_page is not None else 1,
                    "head_anchors_json": _encode_json(head_anchors or {}),
                    "max_numeric_id_json": _encode_json(max_numeric_id or {}),
                    "pending_candidates_json": _encode_json(pending_candidates or {}),
                    "cadence_seconds": max(60, int(cadence_seconds)) if cadence_seconds is not None else 300,
                    "last_new_item_at": last_new_item_at,
                    "consecutive_304": max(0, int(consecutive_304)) if consecutive_304 is not None else 0,
                    "last_status": str(last_status or "pending"),
                }
                conn.execute(
                    """
                    INSERT INTO watch_targets (
                        target_key, kind, url_or_id, display_name, source,
                        enabled_at, etag, last_modified, last_checked_at,
                        next_check_at, error_streak, last_error, watermark_published_at,
                        avatar_url, adapter, tier, is_nsfw, paused, watched_sections_json,
                        resolved_feed_url, resolved_channel_id, last_known_page,
                        head_anchors_json, max_numeric_id_json, pending_candidates_json,
                        cadence_seconds, last_new_item_at, consecutive_304, last_status
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    tuple(
                        record[k]
                        for k in (
                            "target_key", "kind", "url_or_id", "display_name", "source",
                            "enabled_at", "etag", "last_modified", "last_checked_at",
                            "next_check_at", "error_streak", "last_error", "watermark_published_at",
                            "avatar_url", "adapter", "tier", "is_nsfw", "paused", "watched_sections_json",
                            "resolved_feed_url", "resolved_channel_id", "last_known_page",
                            "head_anchors_json", "max_numeric_id_json", "pending_candidates_json",
                            "cadence_seconds", "last_new_item_at", "consecutive_304", "last_status",
                        )
                    ),
                )
            else:
                updates: dict[str, Any] = {}
                direct_fields = {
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
                    "avatar_url": avatar_url,
                    "adapter": adapter,
                    "tier": tier,
                    "is_nsfw": (1 if is_nsfw else 0) if is_nsfw is not None else None,
                    "paused": (1 if paused else 0) if paused is not None else None,
                    "watched_sections_json": _encode_json(list(watched_sections)) if watched_sections is not None else None,
                    "resolved_feed_url": resolved_feed_url,
                    "resolved_channel_id": resolved_channel_id,
                    "last_known_page": max(1, int(last_known_page)) if last_known_page is not None else None,
                    "head_anchors_json": _encode_json(head_anchors) if head_anchors is not None else None,
                    "max_numeric_id_json": _encode_json(max_numeric_id) if max_numeric_id is not None else None,
                    "pending_candidates_json": _encode_json(pending_candidates) if pending_candidates is not None else None,
                    "cadence_seconds": max(60, int(cadence_seconds)) if cadence_seconds is not None else None,
                    "last_new_item_at": last_new_item_at,
                    "consecutive_304": max(0, int(consecutive_304)) if consecutive_304 is not None else None,
                    "last_status": last_status,
                }
                for col, val in direct_fields.items():
                    if val is not None:
                        updates[col] = val

                if updates:
                    assignments = ", ".join(f"{col} = ?" for col in updates)
                    conn.execute(
                        f"UPDATE watch_targets SET {assignments} WHERE target_key = ?",
                        (*updates.values(), clean_key),
                    )
            conn.commit()
            refreshed = conn.execute(
                "SELECT * FROM watch_targets WHERE target_key = ?",
                (clean_key,),
            ).fetchone()
            assert refreshed is not None
            return self._row_to_target(refreshed)

    def delete_target(self, target_key: str, *, delete_seen: bool = False) -> bool:
        clean_key = (target_key or "").strip()
        if not clean_key:
            return False
        with self._lock, closing(self._connect()) as conn:
            cur = conn.execute("DELETE FROM watch_targets WHERE target_key = ?", (clean_key,))
            if delete_seen:
                conn.execute("DELETE FROM seen_items WHERE target_key = ?", (clean_key,))
            conn.commit()
            return cur.rowcount > 0

    def reset_target_baseline(self, target_key: str) -> None:
        """Clear seen_items, anchors, and numeric watermarks so the next scan re-seeds silently."""
        clean_key = (target_key or "").strip()
        if not clean_key:
            return
        with self._lock, closing(self._connect()) as conn:
            conn.execute("DELETE FROM seen_items WHERE target_key = ?", (clean_key,))
            conn.execute(
                """
                UPDATE watch_targets
                SET head_anchors_json = '{}',
                    max_numeric_id_json = '{}',
                    pending_candidates_json = '{}',
                    etag = NULL,
                    last_modified = NULL,
                    consecutive_304 = 0,
                    last_status = 'pending',
                    next_check_at = NULL
                WHERE target_key = ?
                """,
                (clean_key,),
            )
            conn.commit()

    def has_seen(self, target_key: str, item_id: str, section: str = "default") -> bool:
        clean_key = (target_key or "").strip()
        clean_item = (item_id or "").strip()
        clean_section = (section or "default").strip() or "default"
        if not clean_key or not clean_item:
            return False
        with self._lock, closing(self._connect()) as conn:
            if clean_section == "default":
                row = conn.execute(
                    "SELECT 1 FROM seen_items WHERE target_key = ? AND item_id = ? LIMIT 1",
                    (clean_key, clean_item),
                ).fetchone()
            else:
                row = conn.execute(
                    "SELECT 1 FROM seen_items WHERE target_key = ? AND item_id = ? AND section IN (?, 'default') LIMIT 1",
                    (clean_key, clean_item, clean_section),
                ).fetchone()
            return row is not None

    def get_seen_ids(self, target_key: str, section: str | None = None) -> set[str]:
        clean_key = (target_key or "").strip()
        if not clean_key:
            return set()
        with self._lock, closing(self._connect()) as conn:
            if section:
                clean_section = section.strip() or "default"
                rows = conn.execute(
                    "SELECT item_id FROM seen_items WHERE target_key = ? AND section IN (?, 'default')",
                    (clean_key, clean_section),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT item_id FROM seen_items WHERE target_key = ?",
                    (clean_key,),
                ).fetchall()
            return {str(r["item_id"]) for r in rows if r["item_id"]}

    def mark_seen_batch(
        self,
        target_key: str,
        items: Iterable[tuple[Any, ...] | str],
        *,
        section: str = "default",
    ) -> int:
        clean_key = (target_key or "").strip()
        if not clean_key:
            return 0
        default_sec = (section or "default").strip() or "default"
        now_iso = _utc_now_iso()
        rows: list[tuple[str, str, str, int | None, str | None, str]] = []
        for entry in items:
            if isinstance(entry, tuple):
                raw_id = str(entry[0] or "").strip()
                pub = str(entry[1]).strip() if len(entry) > 1 and entry[1] else None
                item_sec = (str(entry[2] or "").strip() or default_sec) if len(entry) > 2 else default_sec
                raw_num = entry[3] if len(entry) > 3 else None
                num_id = int(raw_num) if isinstance(raw_num, int) and not isinstance(raw_num, bool) else None
            else:
                raw_id = str(entry or "").strip()
                pub = None
                item_sec = default_sec
                num_id = None
            if raw_id:
                rows.append((clean_key, item_sec, raw_id, num_id, pub, now_iso))

        if not rows:
            return 0

        with self._lock, closing(self._connect()) as conn:
            before = conn.total_changes
            conn.executemany(
                """
                INSERT OR IGNORE INTO seen_items (
                    target_key, section, item_id, numeric_id, published_at, first_seen_at
                ) VALUES (?, ?, ?, ?, ?, ?)
                """,
                rows,
            )
            inserted = conn.total_changes - before
            conn.commit()
            return inserted

    def prune_seen_items(self, target_key: str, *, max_per_section: int = 2000) -> int:
        clean_key = (target_key or "").strip()
        if not clean_key or max_per_section < 50:
            return 0
        with self._lock, closing(self._connect()) as conn:
            sections = [
                str(r["section"])
                for r in conn.execute(
                    "SELECT DISTINCT section FROM seen_items WHERE target_key = ?",
                    (clean_key,),
                ).fetchall()
            ]
            removed = 0
            for sec in sections:
                cur = conn.execute(
                    """
                    DELETE FROM seen_items
                    WHERE target_key = ? AND section = ?
                      AND item_id NOT IN (
                          SELECT item_id FROM seen_items
                          WHERE target_key = ? AND section = ?
                          ORDER BY first_seen_at DESC
                          LIMIT ?
                      )
                    """,
                    (clean_key, sec, clean_key, sec, max_per_section),
                )
                removed += max(0, cur.rowcount or 0)
            if removed:
                conn.commit()
            return removed

    def count_seen(self, target_key: str, section: str | None = None) -> int:
        clean_key = (target_key or "").strip()
        if not clean_key:
            return 0
        with self._lock, closing(self._connect()) as conn:
            if section:
                clean_sec = section.strip() or "default"
                row = conn.execute(
                    "SELECT COUNT(*) AS cnt FROM seen_items WHERE target_key = ? AND section IN (?, 'default')",
                    (clean_key, clean_sec),
                ).fetchone()
            else:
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

    def list_due_targets(self, now_iso: str | None = None, *, kind: str | None = "creator") -> list[dict[str, Any]]:
        cutoff = now_iso or _utc_now_iso()
        with self._lock, closing(self._connect()) as conn:
            if kind:
                rows = conn.execute(
                    """
                    SELECT * FROM watch_targets
                    WHERE kind = ? AND COALESCE(paused, 0) = 0
                      AND (next_check_at IS NULL OR next_check_at = '' OR next_check_at <= ?)
                    ORDER BY COALESCE(next_check_at, '') ASC, target_key ASC
                    """,
                    (kind, cutoff),
                ).fetchall()
            else:
                rows = conn.execute(
                    """
                    SELECT * FROM watch_targets
                    WHERE COALESCE(paused, 0) = 0
                      AND (next_check_at IS NULL OR next_check_at = '' OR next_check_at <= ?)
                    ORDER BY COALESCE(next_check_at, '') ASC, target_key ASC
                    """,
                    (cutoff,),
                ).fetchall()
            return [self._row_to_target(r) for r in rows]

    def get_meta(self, key: str) -> str | None:
        clean_key = (key or "").strip()
        if not clean_key:
            return None
        with self._lock, closing(self._connect()) as conn:
            row = conn.execute(
                "SELECT value FROM store_meta WHERE key = ?",
                (clean_key,),
            ).fetchone()
            return str(row["value"]) if row is not None else None

    def set_meta(self, key: str, value: str) -> None:
        clean_key = (key or "").strip()
        if not clean_key:
            return
        with self._lock, closing(self._connect()) as conn:
            conn.execute(
                "INSERT OR REPLACE INTO store_meta (key, value) VALUES (?, ?)",
                (clean_key, str(value)),
            )
            conn.commit()

    def commit_reseed_v5_atomic(
        self,
        target_key: str,
        items: Iterable[tuple[Any, ...] | str],
        *,
        section: str = "default",
    ) -> int:
        """Atomically record seen_items and mark `reseed_v5_done:<target_key>` in one SQLite transaction."""
        clean_key = (target_key or "").strip()
        if not clean_key:
            return 0
        default_sec = (section or "default").strip() or "default"
        now_iso = _utc_now_iso()
        rows: list[tuple[str, str, str, int | None, str | None, str]] = []
        for entry in items:
            if isinstance(entry, tuple):
                raw_id = str(entry[0] or "").strip()
                pub = str(entry[1]).strip() if len(entry) > 1 and entry[1] else None
                item_sec = (str(entry[2] or "").strip() or default_sec) if len(entry) > 2 else default_sec
                raw_num = entry[3] if len(entry) > 3 else None
                num_id = int(raw_num) if isinstance(raw_num, int) and not isinstance(raw_num, bool) else None
            else:
                raw_id = str(entry or "").strip()
                pub = None
                item_sec = default_sec
                num_id = None
            if raw_id:
                rows.append((clean_key, item_sec, raw_id, num_id, pub, now_iso))
        if not rows:
            return 0
        meta_key = f"reseed_v5_done:{clean_key}"
        with self._lock, closing(self._connect()) as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                before = conn.total_changes
                conn.executemany(
                    """
                    INSERT OR IGNORE INTO seen_items (
                        target_key, section, item_id, numeric_id, published_at, first_seen_at
                    ) VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    rows,
                )
                inserted = conn.total_changes - before
                conn.execute(
                    "INSERT OR REPLACE INTO store_meta (key, value) VALUES (?, ?)",
                    (meta_key, now_iso),
                )
                conn.commit()
                return inserted
            except Exception:
                conn.rollback()
                raise

    # ── media_dates CRUD ────────────────────────────────────────────────────

    _MEDIA_DATE_PRECISION_RANK: dict[str, int] = {
        "unknown": 0,
        "approx_relative": 1,
        "day": 2,
        "exact": 3,
    }

    def get_media_dates(self, urls: Iterable[str], *, now_iso: str | None = None) -> dict[str, dict[str, Any]]:
        clean_urls = list(dict.fromkeys(u.strip() for u in urls if isinstance(u, str) and u.strip()))
        if not clean_urls:
            return {}
        cutoff = now_iso or _utc_now_iso()
        out: dict[str, dict[str, Any]] = {}
        with self._lock, closing(self._connect()) as conn:
            for start in range(0, len(clean_urls), 500):
                chunk = clean_urls[start : start + 500]
                placeholders = ",".join("?" for _ in chunk)
                rows = conn.execute(
                    f"""
                    SELECT canonical_url, provider, published_at, date_precision,
                           date_source, status, fetched_at, expires_at
                    FROM media_dates
                    WHERE canonical_url IN ({placeholders}) AND expires_at > ?
                    """,
                    (*chunk, cutoff),
                ).fetchall()
                for r in rows:
                    out[str(r["canonical_url"])] = {
                        "canonical_url": str(r["canonical_url"]),
                        "provider": str(r["provider"]),
                        "published_at": r["published_at"],
                        "date_precision": str(r["date_precision"]),
                        "date_source": str(r["date_source"]),
                        "status": str(r["status"]),
                        "fetched_at": str(r["fetched_at"]),
                        "expires_at": str(r["expires_at"]),
                    }
        return out

    def upsert_media_date(
        self,
        *,
        canonical_url: str,
        provider: str,
        published_at: str | None,
        date_precision: str,
        date_source: str,
        status: str,
        fetched_at: str,
        expires_at: str,
    ) -> None:
        clean_url = (canonical_url or "").strip()
        if not clean_url:
            return
        clean_prec = (date_precision or "unknown").strip()[:32]
        clean_status = (status or "ok").strip()[:32]
        with self._lock, closing(self._connect()) as conn:
            # Atomic precision-rank protection under self._lock (never downgrade unexpired 'ok' entry)
            existing = conn.execute(
                """
                SELECT status, date_precision, expires_at
                FROM media_dates
                WHERE canonical_url = ?
                """,
                (clean_url,),
            ).fetchone()
            if existing is not None and str(existing["status"]) == "ok" and str(existing["expires_at"]) > fetched_at:
                existing_rank = self._MEDIA_DATE_PRECISION_RANK.get(str(existing["date_precision"] or "unknown"), 0)
                new_rank = self._MEDIA_DATE_PRECISION_RANK.get(clean_prec, 0)
                if clean_status != "ok" or new_rank < existing_rank:
                    return
            conn.execute(
                """
                INSERT INTO media_dates (
                    canonical_url, provider, published_at, date_precision,
                    date_source, status, fetched_at, expires_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(canonical_url) DO UPDATE SET
                    provider = excluded.provider,
                    published_at = excluded.published_at,
                    date_precision = excluded.date_precision,
                    date_source = excluded.date_source,
                    status = excluded.status,
                    fetched_at = excluded.fetched_at,
                    expires_at = excluded.expires_at
                """,
                (
                    clean_url,
                    (provider or "unknown").strip()[:64],
                    published_at,
                    clean_prec,
                    (date_source or "none").strip()[:32],
                    clean_status,
                    fetched_at,
                    expires_at,
                ),
            )
            conn.commit()

    def prune_expired_media_dates(self, *, now_iso: str | None = None) -> int:
        cutoff = now_iso or _utc_now_iso()
        with self._lock, closing(self._connect()) as conn:
            cur = conn.execute("DELETE FROM media_dates WHERE expires_at <= ?", (cutoff,))
            conn.commit()
            return max(0, cur.rowcount or 0)

    # ── watch_events CRUD & Retention ───────────────────────────────────────

    def record_watch_event(
        self,
        *,
        target_key: str,
        provider: str,
        event_type: str,
        adapter: str = "",
        section: str = "",
        http_status: int | None = None,
        duration_ms: int | None = None,
        items_scanned: int = 0,
        fresh_count: int = 0,
        detail: str = "",
        created_at: str | None = None,
    ) -> int:
        ts = created_at or _utc_now_iso()
        with self._lock, closing(self._connect()) as conn:
            cur = conn.execute(
                """
                INSERT INTO watch_events (
                    target_key, provider, adapter, section, event_type,
                    http_status, duration_ms, items_scanned, fresh_count, detail, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    (target_key or "").strip()[:512],
                    (provider or "unknown").strip()[:64],
                    (adapter or "").strip()[:64],
                    (section or "").strip()[:32],
                    (event_type or "poll_ok").strip()[:32],
                    int(http_status) if http_status is not None else None,
                    int(duration_ms) if duration_ms is not None else None,
                    max(0, int(items_scanned)),
                    max(0, int(fresh_count)),
                    (detail or "")[:400],
                    ts,
                ),
            )
            row_id = int(cur.lastrowid or 0)
            conn.commit()
            # Periodic lightweight retention prune every ~250 events
            if row_id % 250 == 0:
                self.prune_watch_events()
            return row_id

    def list_watch_events(
        self,
        *,
        target_key: str | None = None,
        limit: int = 100,
    ) -> list[dict[str, Any]]:
        safe_limit = max(1, min(500, int(limit or 100)))
        with self._lock, closing(self._connect()) as conn:
            if target_key and target_key.strip():
                rows = conn.execute(
                    """
                    SELECT * FROM watch_events
                    WHERE target_key = ?
                    ORDER BY id DESC
                    LIMIT ?
                    """,
                    (target_key.strip(), safe_limit),
                ).fetchall()
            else:
                rows = conn.execute(
                    """
                    SELECT * FROM watch_events
                    ORDER BY id DESC
                    LIMIT ?
                    """,
                    (safe_limit,),
                ).fetchall()
            return [
                {
                    "id": int(r["id"]),
                    "targetKey": str(r["target_key"]),
                    "provider": str(r["provider"]),
                    "adapter": str(r["adapter"]),
                    "section": str(r["section"]),
                    "eventType": str(r["event_type"]),
                    "httpStatus": r["http_status"],
                    "durationMs": r["duration_ms"],
                    "itemsScanned": int(r["items_scanned"] or 0),
                    "freshCount": int(r["fresh_count"] or 0),
                    "detail": str(r["detail"] or ""),
                    "createdAt": str(r["created_at"]),
                }
                for r in rows
            ]

    def prune_watch_events(self, *, max_days: int = 14, max_rows: int = 5000) -> int:
        cutoff = (datetime.now(timezone.utc) - timedelta(days=max(1, int(max_days)))).isoformat()
        with self._lock, closing(self._connect()) as conn:
            c1 = conn.execute("DELETE FROM watch_events WHERE created_at < ?", (cutoff,))
            c2 = conn.execute(
                """
                DELETE FROM watch_events
                WHERE id NOT IN (
                    SELECT id FROM watch_events ORDER BY id DESC LIMIT ?
                )
                """,
                (max(100, int(max_rows)),),
            )
            conn.commit()
            return max(0, (c1.rowcount or 0)) + max(0, (c2.rowcount or 0))

    # ── host_quota_state CRUD ───────────────────────────────────────────────

    def get_host_quota(self, host: str) -> dict[str, Any] | None:
        clean_host = (host or "").strip().lower()
        if not clean_host:
            return None
        with self._lock, closing(self._connect()) as conn:
            row = conn.execute(
                "SELECT * FROM host_quota_state WHERE host = ?",
                (clean_host,),
            ).fetchone()
            if row is None:
                return None
            return {
                "host": str(row["host"]),
                "remaining": row["remaining"],
                "limit_total": row["limit_total"],
                "reset_at": row["reset_at"],
                "backoff_until": row["backoff_until"],
                "consecutive_errors": int(row["consecutive_errors"] or 0),
                "last_status_code": row["last_status_code"],
                "updated_at": str(row["updated_at"]),
            }

    def list_host_quotas(self) -> list[dict[str, Any]]:
        with self._lock, closing(self._connect()) as conn:
            rows = conn.execute(
                "SELECT * FROM host_quota_state ORDER BY host ASC"
            ).fetchall()
            return [
                {
                    "host": str(r["host"]),
                    "remaining": r["remaining"],
                    "limitTotal": r["limit_total"],
                    "resetAt": r["reset_at"],
                    "backoffUntil": r["backoff_until"],
                    "consecutiveErrors": int(r["consecutive_errors"] or 0),
                    "lastStatusCode": r["last_status_code"],
                    "updatedAt": str(r["updated_at"]),
                }
                for r in rows
            ]

    def upsert_host_quota(
        self,
        host: str,
        *,
        remaining: int | None = None,
        limit_total: int | None = None,
        reset_at: str | None = None,
        backoff_until: str | None = None,
        consecutive_errors: int | None = None,
        last_status_code: int | None = None,
        clear_backoff: bool = False,
    ) -> dict[str, Any]:
        clean_host = (host or "").strip().lower()
        if not clean_host:
            raise ValueError("host is required")
        now_iso = _utc_now_iso()
        with self._lock, closing(self._connect()) as conn:
            existing = conn.execute(
                "SELECT * FROM host_quota_state WHERE host = ?",
                (clean_host,),
            ).fetchone()
            if existing is None:
                eff_rem = remaining
                eff_lim = limit_total
                eff_reset = reset_at
                eff_backoff = None if clear_backoff else backoff_until
                eff_err = int(consecutive_errors or 0)
                eff_code = last_status_code
                conn.execute(
                    """
                    INSERT INTO host_quota_state (
                        host, remaining, limit_total, reset_at, backoff_until,
                        consecutive_errors, last_status_code, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (clean_host, eff_rem, eff_lim, eff_reset, eff_backoff, eff_err, eff_code, now_iso),
                )
            else:
                eff_rem = remaining if remaining is not None else existing["remaining"]
                eff_lim = limit_total if limit_total is not None else existing["limit_total"]
                eff_reset = reset_at if reset_at is not None else existing["reset_at"]
                eff_backoff = None if clear_backoff else (backoff_until if backoff_until is not None else existing["backoff_until"])
                eff_err = int(consecutive_errors) if consecutive_errors is not None else int(existing["consecutive_errors"] or 0)
                eff_code = last_status_code if last_status_code is not None else existing["last_status_code"]
                conn.execute(
                    """
                    UPDATE host_quota_state
                    SET remaining = ?, limit_total = ?, reset_at = ?, backoff_until = ?,
                        consecutive_errors = ?, last_status_code = ?, updated_at = ?
                    WHERE host = ?
                    """,
                    (eff_rem, eff_lim, eff_reset, eff_backoff, eff_err, eff_code, now_iso, clean_host),
                )
            conn.commit()
            return {
                "host": clean_host,
                "remaining": eff_rem,
                "limit_total": eff_lim,
                "reset_at": eff_reset,
                "backoff_until": eff_backoff,
                "consecutive_errors": eff_err,
                "last_status_code": eff_code,
                "updated_at": now_iso,
            }

    def get_schema_version(self) -> int:
        with self._lock, closing(self._connect()) as conn:
            row = conn.execute("SELECT MAX(version) AS v FROM schema_migrations").fetchone()
            return int(row["v"] or 0) if row is not None else 0

    def find_youtube_target_by_channel_id(self, channel_id: str) -> dict[str, Any] | None:
        clean_cid = (channel_id or "").strip()
        if not clean_cid:
            return None
        with self._lock, closing(self._connect()) as conn:
            row = conn.execute(
                """
                SELECT * FROM watch_targets
                WHERE kind = 'creator' AND resolved_channel_id = ?
                ORDER BY COALESCE(enabled_at, '9999') ASC, target_key ASC
                LIMIT 1
                """,
                (clean_cid,),
            ).fetchone()
            return self._row_to_target(row) if row is not None else None

    def deduplicate_youtube_watch_targets(
        self,
        canonicalizer: Callable[[str], str] | None = None,
    ) -> dict[str, int]:
        """Idempotently merge duplicate YouTube watch_targets by canonical URL and resolved_channel_id."""
        if canonicalizer is None:
            from .notifications_service import canonicalize_youtube_channel_url

            canonicalizer = canonicalize_youtube_channel_url

        cols = (
            "target_key", "kind", "url_or_id", "display_name", "source",
            "enabled_at", "etag", "last_modified", "last_checked_at",
            "next_check_at", "error_streak", "last_error", "watermark_published_at",
            "avatar_url", "adapter", "tier", "is_nsfw", "paused", "watched_sections_json",
            "resolved_feed_url", "resolved_channel_id", "last_known_page",
            "head_anchors_json", "max_numeric_id_json", "pending_candidates_json",
            "cadence_seconds", "last_new_item_at", "consecutive_304", "last_status",
        )

        def _min_iso(values: list[Any]) -> str | None:
            parsed: list[tuple[datetime, str]] = []
            for v in values:
                dt = _parse_iso_dt(v)
                if dt is not None:
                    parsed.append((dt, str(v).strip()))
            if parsed:
                parsed.sort(key=lambda pair: pair[0])
                return parsed[0][1]
            return next((str(v).strip() for v in values if isinstance(v, str) and v.strip()), None)

        def _max_iso(values: list[Any]) -> str | None:
            parsed: list[tuple[datetime, str]] = []
            for v in values:
                dt = _parse_iso_dt(v)
                if dt is not None:
                    parsed.append((dt, str(v).strip()))
            if parsed:
                parsed.sort(key=lambda pair: pair[0])
                return parsed[-1][1]
            return next((str(v).strip() for v in values if isinstance(v, str) and v.strip()), None)

        def _latest_key(row: dict[str, Any]) -> datetime:
            return _parse_iso_dt(row.get("last_checked_at")) or _parse_iso_dt(row.get("enabled_at")) or datetime.min.replace(tzinfo=timezone.utc)

        merged_groups = 0
        removed_targets = 0
        migrated_keys = 0

        with self._lock, closing(self._connect()) as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                raw_rows = conn.execute(
                    """
                    SELECT * FROM watch_targets
                    WHERE kind = 'creator'
                      AND (
                        adapter = 'youtube_atom'
                        OR LOWER(url_or_id) LIKE '%youtube.com%'
                        OR LOWER(target_key) LIKE '%youtube.com%'
                      )
                    ORDER BY target_key ASC
                    """
                ).fetchall()
                if not raw_rows:
                    conn.rollback()
                    return {"mergedGroups": 0, "removedTargets": 0, "migratedKeys": 0}

                rows = [dict(r) for r in raw_rows]
                n = len(rows)
                parent = list(range(n))

                def find(x: int) -> int:
                    while parent[x] != x:
                        parent[x] = parent[parent[x]]
                        x = parent[x]
                    return x

                def union(a: int, b: int) -> None:
                    ra, rb = find(a), find(b)
                    if ra != rb:
                        parent[rb] = ra

                canon_urls: list[str] = []
                by_cid: dict[str, int] = {}
                by_canon: dict[str, int] = {}

                for i, row in enumerate(rows):
                    tk = str(row.get("target_key") or "")
                    u_raw = str(row.get("url_or_id") or "")
                    canon = canonicalizer(u_raw) or canonicalizer(tk.removeprefix("creator:"))
                    canon_urls.append(canon)
                    cid = str(row.get("resolved_channel_id") or "").strip()
                    if cid:
                        if cid in by_cid:
                            union(i, by_cid[cid])
                        else:
                            by_cid[cid] = i
                    if canon:
                        if canon in by_canon:
                            union(i, by_canon[canon])
                        else:
                            by_canon[canon] = i

                groups: dict[int, list[int]] = {}
                for i in range(n):
                    groups.setdefault(find(i), []).append(i)

                for indices in groups.values():
                    members = [rows[i] for i in indices]
                    member_canons = [canon_urls[i] for i in indices]

                    # Pick surviving canonical target_key (prefer /@ handle form)
                    handle_canon = next((c for c in member_canons if c and "/@" in c), "")
                    any_canon = handle_canon or next((c for c in member_canons if c), "")
                    surviving_key = f"creator:{any_canon}" if any_canon else str(members[0]["target_key"])

                    if len(members) == 1 and str(members[0]["target_key"]) == surviving_key:
                        continue

                    if len(members) > 1:
                        merged_groups += 1

                    # Consolidate fields
                    enabled_at = _min_iso([m.get("enabled_at") for m in members])
                    watermark_published_at = _max_iso([m.get("watermark_published_at") for m in members])
                    last_checked_at = _max_iso([m.get("last_checked_at") for m in members])
                    last_new_item_at = _max_iso([m.get("last_new_item_at") for m in members])
                    paused = 1 if any(bool(m.get("paused")) for m in members) else 0
                    is_nsfw = 1 if any(bool(m.get("is_nsfw")) for m in members) else 0

                    ordered_recent = sorted(members, key=_latest_key, reverse=True)
                    healthy = [
                        m
                        for m in ordered_recent
                        if str(m.get("last_status") or "").lower() in _YT_HEALTHY_STATUSES
                        and int(m.get("error_streak") or 0) == 0
                    ]
                    state_src = healthy[0] if healthy else ordered_recent[0]

                    # Prefer clean url_or_id matching surviving_key (prevents /@handle <-> /channel/UC... ping-pong)
                    surviving_canon = surviving_key.removeprefix("creator:") if any_canon else ""
                    url_candidates = [str(m.get("url_or_id") or "").strip() for m in ([state_src] + ordered_recent)]
                    clean_url = next(
                        (
                            u
                            for u in url_candidates
                            if u
                            and not _YT_TAB_SUFFIX_RE.search(u)
                            and (not surviving_canon or canonicalizer(u) == surviving_canon)
                        ),
                        "",
                    )
                    if not clean_url:
                        clean_url = any_canon or next(
                            (u for u in url_candidates if u and not _YT_TAB_SUFFIX_RE.search(u)),
                            "",
                        )
                    if not clean_url:
                        clean_url = next((u for u in url_candidates if u), surviving_key.removeprefix("creator:"))

                    resolved_channel_id = next(
                        (str(m.get("resolved_channel_id") or "").strip() for m in ordered_recent if str(m.get("resolved_channel_id") or "").strip()),
                        "",
                    )
                    resolved_feed_url = next(
                        (str(m.get("resolved_feed_url") or "").strip() for m in ordered_recent if str(m.get("resolved_feed_url") or "").strip()),
                        "",
                    )
                    display_name = next(
                        (str(m.get("display_name") or "").strip() for m in ([state_src] + ordered_recent) if str(m.get("display_name") or "").strip()),
                        "",
                    )
                    avatar_url = next(
                        (str(m.get("avatar_url") or "").strip() for m in ([state_src] + ordered_recent) if str(m.get("avatar_url") or "").strip()),
                        "",
                    )
                    source = next(
                        (str(m.get("source") or "").strip() for m in ordered_recent if str(m.get("source") or "").strip()),
                        "youtube",
                    )

                    # Merge watched_sections union preserving order
                    merged_sections: list[str] = []
                    for m in members:
                        for sec in _safe_json_loads(m.get("watched_sections_json"), []):
                            s = str(sec).strip()
                            if s and s not in merged_sections:
                                merged_sections.append(s)

                    if healthy:
                        error_streak = 0
                        last_error = ""
                        last_status = str(state_src.get("last_status") or "ok")
                        etag = state_src.get("etag")
                        last_modified = state_src.get("last_modified")
                        consecutive_304 = int(state_src.get("consecutive_304") or 0)
                        head_anchors_json = str(state_src.get("head_anchors_json") or "{}")
                        max_numeric_id_json = str(state_src.get("max_numeric_id_json") or "{}")
                        pending_candidates_json = str(state_src.get("pending_candidates_json") or "{}")
                        cadence_seconds = max(60, int(state_src.get("cadence_seconds") or 300))
                        next_check_at = state_src.get("next_check_at")
                    else:
                        error_streak = max(int(m.get("error_streak") or 0) for m in members)
                        last_error = next(
                            (str(m.get("last_error") or "").strip() for m in ordered_recent if str(m.get("last_error") or "").strip()),
                            "",
                        )
                        last_status = str(state_src.get("last_status") or "pending")
                        etag = state_src.get("etag")
                        last_modified = state_src.get("last_modified")
                        consecutive_304 = int(state_src.get("consecutive_304") or 0)
                        head_anchors_json = str(state_src.get("head_anchors_json") or "{}")
                        max_numeric_id_json = str(state_src.get("max_numeric_id_json") or "{}")
                        pending_candidates_json = str(state_src.get("pending_candidates_json") or "{}")
                        cadence_seconds = max(60, max(int(m.get("cadence_seconds") or 300) for m in members))
                        next_check_at = _max_iso([m.get("next_check_at") for m in members])
                        if last_error in _YT_NOT_FOUND_ERRORS and error_streak >= 3:
                            last_status = "channel_not_found"
                            cadence_seconds = max(cadence_seconds, 86400)
                            ref_dt = _parse_iso_dt(last_checked_at) or datetime.now(timezone.utc)
                            next_dt = _parse_iso_dt(next_check_at)
                            min_next_dt = ref_dt + timedelta(seconds=86400)
                            if next_dt is None or next_dt < min_next_dt:
                                next_check_at = min_next_dt.isoformat()

                    consolidated = {
                        "target_key": surviving_key,
                        "kind": "creator",
                        "url_or_id": clean_url,
                        "display_name": display_name,
                        "source": source,
                        "enabled_at": enabled_at,
                        "etag": etag,
                        "last_modified": last_modified,
                        "last_checked_at": last_checked_at,
                        "next_check_at": next_check_at,
                        "error_streak": error_streak,
                        "last_error": last_error,
                        "watermark_published_at": watermark_published_at,
                        "avatar_url": avatar_url,
                        "adapter": "youtube_atom",
                        "tier": str(state_src.get("tier") or "tier_a"),
                        "is_nsfw": is_nsfw,
                        "paused": paused,
                        "watched_sections_json": _encode_json(merged_sections),
                        "resolved_feed_url": resolved_feed_url,
                        "resolved_channel_id": resolved_channel_id,
                        "last_known_page": max(1, max(int(m.get("last_known_page") or 1) for m in members)),
                        "head_anchors_json": head_anchors_json,
                        "max_numeric_id_json": max_numeric_id_json,
                        "pending_candidates_json": pending_candidates_json,
                        "cadence_seconds": cadence_seconds,
                        "last_new_item_at": last_new_item_at,
                        "consecutive_304": consecutive_304,
                        "last_status": last_status,
                    }

                    old_keys = [str(m["target_key"]) for m in members if str(m["target_key"]) != surviving_key]
                    existing_survivor = conn.execute(
                        "SELECT 1 FROM watch_targets WHERE target_key = ?",
                        (surviving_key,),
                    ).fetchone()

                    if existing_survivor is None:
                        placeholders = ", ".join("?" for _ in cols)
                        col_list = ", ".join(cols)
                        conn.execute(
                            f"INSERT INTO watch_targets ({col_list}) VALUES ({placeholders})",
                            tuple(consolidated[c] for c in cols),
                        )
                        migrated_keys += 1
                    else:
                        update_cols = [c for c in cols if c != "target_key"]
                        assignments = ", ".join(f"{c} = ?" for c in update_cols)
                        conn.execute(
                            f"UPDATE watch_targets SET {assignments} WHERE target_key = ?",
                            (*[consolidated[c] for c in update_cols], surviving_key),
                        )

                    for old_key in old_keys:
                        conn.execute(
                            """
                            INSERT OR IGNORE INTO seen_items (
                                target_key, section, item_id, numeric_id, published_at, first_seen_at
                            )
                            SELECT ?, section, item_id, numeric_id, published_at, first_seen_at
                            FROM seen_items
                            WHERE target_key = ?
                            """,
                            (surviving_key, old_key),
                        )
                        old_meta = conn.execute(
                            "SELECT value FROM store_meta WHERE key = ?",
                            (f"reseed_v5_done:{old_key}",),
                        ).fetchone()
                        if old_meta is not None:
                            conn.execute(
                                "INSERT OR IGNORE INTO store_meta (key, value) VALUES (?, ?)",
                                (f"reseed_v5_done:{surviving_key}", str(old_meta["value"])),
                            )
                        conn.execute(
                            "UPDATE watch_events SET target_key = ? WHERE target_key = ?",
                            (surviving_key, old_key),
                        )
                        conn.execute("DELETE FROM seen_items WHERE target_key = ?", (old_key,))
                        conn.execute("DELETE FROM watch_targets WHERE target_key = ?", (old_key,))
                        removed_targets += 1

                conn.commit()
            except Exception:
                conn.rollback()
                raise

        return {
            "mergedGroups": merged_groups,
            "removedTargets": removed_targets,
            "migratedKeys": migrated_keys,
        }

    def deduplicate_watch_targets(
        self,
        canonicalizer: Callable[[str], str] | None = None,
    ) -> dict[str, int]:
        """Idempotently merge duplicate watch_targets across all sources without losing state or seen_items."""
        yt_stats = self.deduplicate_youtube_watch_targets()

        if canonicalizer is None:
            from .notifications_service import canonicalize_watch_target_url

            canonicalizer = canonicalize_watch_target_url

        cols = (
            "target_key", "kind", "url_or_id", "display_name", "source",
            "enabled_at", "etag", "last_modified", "last_checked_at",
            "next_check_at", "error_streak", "last_error", "watermark_published_at",
            "avatar_url", "adapter", "tier", "is_nsfw", "paused", "watched_sections_json",
            "resolved_feed_url", "resolved_channel_id", "last_known_page",
            "head_anchors_json", "max_numeric_id_json", "pending_candidates_json",
            "cadence_seconds", "last_new_item_at", "consecutive_304", "last_status",
        )

        def _min_iso(values: list[Any]) -> str | None:
            parsed: list[tuple[datetime, str]] = []
            for v in values:
                dt = _parse_iso_dt(v)
                if dt is not None:
                    parsed.append((dt, str(v).strip()))
            if parsed:
                parsed.sort(key=lambda pair: pair[0])
                return parsed[0][1]
            return next((str(v).strip() for v in values if isinstance(v, str) and v.strip()), None)

        def _max_iso(values: list[Any]) -> str | None:
            parsed: list[tuple[datetime, str]] = []
            for v in values:
                dt = _parse_iso_dt(v)
                if dt is not None:
                    parsed.append((dt, str(v).strip()))
            if parsed:
                parsed.sort(key=lambda pair: pair[0])
                return parsed[-1][1]
            return next((str(v).strip() for v in values if isinstance(v, str) and v.strip()), None)

        def _latest_key(row: dict[str, Any]) -> datetime:
            return (
                _parse_iso_dt(row.get("last_checked_at"))
                or _parse_iso_dt(row.get("enabled_at"))
                or datetime.min.replace(tzinfo=timezone.utc)
            )

        merged_groups = int(yt_stats.get("mergedGroups", 0))
        removed_targets = int(yt_stats.get("removedTargets", 0))
        migrated_keys = int(yt_stats.get("migratedKeys", 0))

        with self._lock, closing(self._connect()) as conn:
            conn.execute("BEGIN IMMEDIATE")
            try:
                raw_rows = conn.execute(
                    "SELECT * FROM watch_targets ORDER BY kind ASC, target_key ASC"
                ).fetchall()
                if not raw_rows:
                    conn.rollback()
                    return {
                        "mergedGroups": merged_groups,
                        "removedTargets": removed_targets,
                        "migratedKeys": migrated_keys,
                    }

                groups: dict[tuple[str, str], list[dict[str, Any]]] = {}
                for r in raw_rows:
                    row = dict(r)
                    kind = str(row.get("kind") or "").strip()
                    tk = str(row.get("target_key") or "").strip()
                    u_raw = str(row.get("url_or_id") or "").strip()
                    prefix = f"{kind}:" if kind else ""
                    tk_body = tk[len(prefix):] if (prefix and tk.startswith(prefix)) else tk
                    # Only canonicalize HTTP(S) URL-backed targets; leave opaque IDs (e.g. music artist IDs) intact.
                    canon = canonicalizer(u_raw) or canonicalizer(tk_body)
                    if not canon:
                        continue
                    groups.setdefault((kind, canon), []).append(row)

                for (kind, canon_url), members in groups.items():
                    surviving_key = f"{kind}:{canon_url}" if kind else canon_url
                    if len(members) == 1 and str(members[0]["target_key"]) == surviving_key:
                        continue

                    if len(members) > 1:
                        merged_groups += 1

                    enabled_at = _min_iso([m.get("enabled_at") for m in members])
                    watermark_published_at = _max_iso([m.get("watermark_published_at") for m in members])
                    last_checked_at = _max_iso([m.get("last_checked_at") for m in members])
                    last_new_item_at = _max_iso([m.get("last_new_item_at") for m in members])
                    paused = 1 if any(bool(m.get("paused")) for m in members) else 0
                    is_nsfw = 1 if any(bool(m.get("is_nsfw")) for m in members) else 0

                    ordered_recent = sorted(members, key=_latest_key, reverse=True)
                    healthy = [
                        m
                        for m in ordered_recent
                        if str(m.get("last_status") or "").lower() in _YT_HEALTHY_STATUSES
                        and int(m.get("error_streak") or 0) == 0
                    ]
                    state_src = healthy[0] if healthy else ordered_recent[0]
                    priority_rows = [state_src] + [m for m in ordered_recent if m is not state_src]

                    adapter = next(
                        (
                            str(m.get("adapter") or "").strip()
                            for m in priority_rows
                            if str(m.get("adapter") or "").strip() not in ("", "generic_portal", "custom")
                        ),
                        "",
                    ) or next(
                        (str(m.get("adapter") or "").strip() for m in priority_rows if str(m.get("adapter") or "").strip()),
                        "generic_portal",
                    )

                    url_candidates = [str(m.get("url_or_id") or "").strip() for m in priority_rows]
                    clean_url = next(
                        (u for u in url_candidates if u and canonicalizer(u) == canon_url),
                        "",
                    ) or canon_url

                    display_name = next(
                        (str(m.get("display_name") or "").strip() for m in priority_rows if str(m.get("display_name") or "").strip()),
                        "",
                    )
                    avatar_url = next(
                        (str(m.get("avatar_url") or "").strip() for m in priority_rows if str(m.get("avatar_url") or "").strip()),
                        "",
                    )
                    source = next(
                        (str(m.get("source") or "").strip() for m in priority_rows if str(m.get("source") or "").strip()),
                        adapter,
                    )
                    resolved_channel_id = next(
                        (str(m.get("resolved_channel_id") or "").strip() for m in ordered_recent if str(m.get("resolved_channel_id") or "").strip()),
                        "",
                    )
                    resolved_feed_url = next(
                        (str(m.get("resolved_feed_url") or "").strip() for m in ordered_recent if str(m.get("resolved_feed_url") or "").strip()),
                        "",
                    )

                    merged_sections: list[str] = []
                    for m in members:
                        for sec in _safe_json_loads(m.get("watched_sections_json"), []):
                            s = str(sec).strip()
                            if s and s not in merged_sections:
                                merged_sections.append(s)

                    # Merge head_anchors per section (most recent / state_src non-empty list wins per section)
                    merged_anchors: dict[str, list[str]] = {}
                    for m in priority_rows:
                        anchors_map = _safe_json_loads(m.get("head_anchors_json"), {})
                        if not isinstance(anchors_map, dict):
                            continue
                        for sec, val in anchors_map.items():
                            sec_k = str(sec).strip()
                            if not sec_k or sec_k in merged_anchors:
                                continue
                            if isinstance(val, list) and val:
                                merged_anchors[sec_k] = [str(x) for x in val if str(x).strip()]

                    # Merge max_numeric_id per section (keep empty for catalog_entity per INV-022)
                    merged_max_nid: dict[str, int] = {}
                    if adapter != "catalog_entity":
                        for m in members:
                            nid_map = _safe_json_loads(m.get("max_numeric_id_json"), {})
                            if not isinstance(nid_map, dict):
                                continue
                            for sec, val in nid_map.items():
                                sec_k = str(sec).strip()
                                if sec_k and isinstance(val, int) and not isinstance(val, bool) and val > 0:
                                    prev = merged_max_nid.get(sec_k, 0)
                                    if val > prev:
                                        merged_max_nid[sec_k] = val

                    # Merge pending_candidates per section (earliest timestamp wins per item_id)
                    merged_pending: dict[str, dict[str, str]] = {}
                    for m in members:
                        pend_map = _safe_json_loads(m.get("pending_candidates_json"), {})
                        if not isinstance(pend_map, dict):
                            continue
                        for sec, items in pend_map.items():
                            sec_k = str(sec).strip()
                            if not sec_k or not isinstance(items, dict):
                                continue
                            dst_sec = merged_pending.setdefault(sec_k, {})
                            for item_id, ts in items.items():
                                ik = str(item_id).strip()
                                ts_s = str(ts or "").strip()
                                if not ik or not ts_s:
                                    continue
                                if ik not in dst_sec:
                                    dst_sec[ik] = ts_s
                                else:
                                    cur_dt = _parse_iso_dt(dst_sec[ik])
                                    new_dt = _parse_iso_dt(ts_s)
                                    if new_dt is not None and (cur_dt is None or new_dt < cur_dt):
                                        dst_sec[ik] = ts_s

                    if healthy:
                        error_streak = 0
                        last_error = ""
                        last_status = str(state_src.get("last_status") or "ok")
                        etag = state_src.get("etag")
                        last_modified = state_src.get("last_modified")
                        consecutive_304 = int(state_src.get("consecutive_304") or 0)
                        cadence_seconds = max(60, int(state_src.get("cadence_seconds") or 300))
                        next_check_at = state_src.get("next_check_at")
                    else:
                        error_streak = max(int(m.get("error_streak") or 0) for m in members)
                        last_error = next(
                            (str(m.get("last_error") or "").strip() for m in priority_rows if str(m.get("last_error") or "").strip()),
                            "",
                        )
                        last_status = str(state_src.get("last_status") or "pending")
                        etag = state_src.get("etag")
                        last_modified = state_src.get("last_modified")
                        consecutive_304 = max(int(m.get("consecutive_304") or 0) for m in members)
                        cadence_seconds = max(60, max(int(m.get("cadence_seconds") or 300) for m in members))
                        next_check_at = _max_iso([m.get("next_check_at") for m in members])

                    consolidated = {
                        "target_key": surviving_key,
                        "kind": kind,
                        "url_or_id": clean_url,
                        "display_name": display_name,
                        "source": source,
                        "enabled_at": enabled_at,
                        "etag": etag,
                        "last_modified": last_modified,
                        "last_checked_at": last_checked_at,
                        "next_check_at": next_check_at,
                        "error_streak": error_streak,
                        "last_error": last_error,
                        "watermark_published_at": watermark_published_at,
                        "avatar_url": avatar_url,
                        "adapter": adapter,
                        "tier": str(state_src.get("tier") or "tier_b"),
                        "is_nsfw": is_nsfw,
                        "paused": paused,
                        "watched_sections_json": _encode_json(merged_sections),
                        "resolved_feed_url": resolved_feed_url,
                        "resolved_channel_id": resolved_channel_id,
                        "last_known_page": max(1, max(int(m.get("last_known_page") or 1) for m in members)),
                        "head_anchors_json": _encode_json(merged_anchors),
                        "max_numeric_id_json": _encode_json(merged_max_nid),
                        "pending_candidates_json": _encode_json(merged_pending),
                        "cadence_seconds": cadence_seconds,
                        "last_new_item_at": last_new_item_at,
                        "consecutive_304": consecutive_304,
                        "last_status": last_status,
                    }

                    old_keys = [str(m["target_key"]) for m in members if str(m["target_key"]) != surviving_key]
                    existing_survivor = conn.execute(
                        "SELECT 1 FROM watch_targets WHERE target_key = ?",
                        (surviving_key,),
                    ).fetchone()

                    if existing_survivor is None:
                        placeholders = ", ".join("?" for _ in cols)
                        col_list = ", ".join(cols)
                        conn.execute(
                            f"INSERT INTO watch_targets ({col_list}) VALUES ({placeholders})",
                            tuple(consolidated[c] for c in cols),
                        )
                        migrated_keys += 1
                    else:
                        update_cols = [c for c in cols if c != "target_key"]
                        assignments = ", ".join(f"{c} = ?" for c in update_cols)
                        conn.execute(
                            f"UPDATE watch_targets SET {assignments} WHERE target_key = ?",
                            (*[consolidated[c] for c in update_cols], surviving_key),
                        )

                    for old_key in old_keys:
                        conn.execute(
                            """
                            INSERT OR IGNORE INTO seen_items (
                                target_key, section, item_id, numeric_id, published_at, first_seen_at
                            )
                            SELECT ?, section, item_id, numeric_id, published_at, first_seen_at
                            FROM seen_items
                            WHERE target_key = ?
                            """,
                            (surviving_key, old_key),
                        )
                        old_meta_key = f"reseed_v5_done:{old_key}"
                        old_meta = conn.execute(
                            "SELECT value FROM store_meta WHERE key = ?",
                            (old_meta_key,),
                        ).fetchone()
                        if old_meta is not None:
                            conn.execute(
                                "INSERT OR IGNORE INTO store_meta (key, value) VALUES (?, ?)",
                                (f"reseed_v5_done:{surviving_key}", str(old_meta["value"])),
                            )
                            conn.execute("DELETE FROM store_meta WHERE key = ?", (old_meta_key,))
                        conn.execute(
                            "UPDATE watch_events SET target_key = ? WHERE target_key = ?",
                            (surviving_key, old_key),
                        )
                        conn.execute("DELETE FROM seen_items WHERE target_key = ?", (old_key,))
                        conn.execute("DELETE FROM watch_targets WHERE target_key = ?", (old_key,))
                        removed_targets += 1

                conn.commit()
            except Exception:
                conn.rollback()
                raise

        return {
            "mergedGroups": merged_groups,
            "removedTargets": removed_targets,
            "migratedKeys": migrated_keys,
        }

    def get_health_summary(self, *, exclude_nsfw: bool = False) -> dict[str, Any]:
        with self._lock, closing(self._connect()) as conn:
            if exclude_nsfw:
                total_row = conn.execute(
                    """
                    SELECT
                        COUNT(*) AS total,
                        SUM(CASE WHEN COALESCE(error_streak, 0) > 0 THEN 1 ELSE 0 END) AS failing,
                        SUM(CASE WHEN COALESCE(paused, 0) = 1 THEN 1 ELSE 0 END) AS paused,
                        MAX(last_checked_at) AS last_checked_at
                    FROM watch_targets
                    WHERE COALESCE(is_nsfw, 0) = 0
                    """
                ).fetchone()
                kind_rows = conn.execute(
                    "SELECT kind, COUNT(*) AS cnt FROM watch_targets WHERE COALESCE(is_nsfw, 0) = 0 GROUP BY kind"
                ).fetchall()
                seen_row = conn.execute(
                    """
                    SELECT COUNT(*) AS cnt
                    FROM seen_items s
                    JOIN watch_targets t ON t.target_key = s.target_key
                    WHERE COALESCE(t.is_nsfw, 0) = 0
                    """
                ).fetchone()
            else:
                total_row = conn.execute(
                    """
                    SELECT
                        COUNT(*) AS total,
                        SUM(CASE WHEN COALESCE(error_streak, 0) > 0 THEN 1 ELSE 0 END) AS failing,
                        SUM(CASE WHEN COALESCE(paused, 0) = 1 THEN 1 ELSE 0 END) AS paused,
                        MAX(last_checked_at) AS last_checked_at
                    FROM watch_targets
                    """
                ).fetchone()
                kind_rows = conn.execute(
                    "SELECT kind, COUNT(*) AS cnt FROM watch_targets GROUP BY kind"
                ).fetchall()
                seen_row = conn.execute("SELECT COUNT(*) AS cnt FROM seen_items").fetchone()
            dates_row = conn.execute("SELECT COUNT(*) AS cnt FROM media_dates").fetchone()

            by_kind: dict[str, int] = {}
            for row in kind_rows:
                k = str(row["kind"] or "unknown")
                by_kind[k] = int(row["cnt"] or 0)

            return {
                "totalTargets": int(total_row["total"] or 0) if total_row else 0,
                "byKind": by_kind,
                "failingTargets": int(total_row["failing"] or 0) if total_row else 0,
                "pausedTargets": int(total_row["paused"] or 0) if total_row else 0,
                "totalSeenItems": int(seen_row["cnt"] or 0) if seen_row else 0,
                "cachedMediaDates": int(dates_row["cnt"] or 0) if dates_row else 0,
                "schemaVersion": self.get_schema_version(),
                "lastCheckedAt": total_row["last_checked_at"] if total_row else None,
            }

    def apply_cadence_to_active_targets(
        self,
        new_cadence_seconds: int,
        *,
        now_iso: str | None = None,
    ) -> int:
        """Propagate a user watchCadenceSeconds change to active healthy targets respecting tier floors."""
        clamped = max(60, min(1800, int(new_cadence_seconds)))
        now_dt = _parse_iso_dt(now_iso) or datetime.now(timezone.utc)
        updated = 0
        with self._lock, closing(self._connect()) as conn:
            rows = conn.execute(
                """
                SELECT target_key, tier, adapter, last_checked_at, next_check_at
                FROM watch_targets
                WHERE COALESCE(paused, 0) = 0
                  AND COALESCE(error_streak, 0) = 0
                  AND COALESCE(last_status, 'pending') NOT IN ('orphaned', 'channel_not_found', 'cooldown', 'error')
                """
            ).fetchall()
            for row in rows:
                tier = str(row["tier"] or "tier_b").strip().lower()
                adapter = str(row["adapter"] or "").strip().lower()
                if tier == "tier_a" or adapter in ("youtube_atom", "pinterest_rss"):
                    eff_cadence = max(120, clamped)
                elif tier == "tier_c":
                    eff_cadence = max(600, clamped)
                else:
                    eff_cadence = max(180, clamped)
                eff_cadence = max(60, min(1800, eff_cadence))
                last_checked_dt = _parse_iso_dt(row["last_checked_at"])
                if last_checked_dt is not None:
                    candidate_next = last_checked_dt + timedelta(seconds=eff_cadence)
                    next_check_at = max(now_dt, candidate_next).isoformat()
                else:
                    next_check_at = row["next_check_at"]
                conn.execute(
                    """
                    UPDATE watch_targets
                    SET cadence_seconds = ?, next_check_at = ?
                    WHERE target_key = ?
                    """,
                    (eff_cadence, next_check_at, row["target_key"]),
                )
                updated += 1
            if updated:
                conn.commit()
        return updated


__all__ = ["NotificationsStore"]
