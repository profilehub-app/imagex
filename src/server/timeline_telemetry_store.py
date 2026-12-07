"""Local SQLite persistence for Timeline user engagement telemetry, dislikes, and related-item graph."""

from __future__ import annotations

import json
import os
from pathlib import Path
import sqlite3
import threading
import time
from typing import Any

from ..core.runtime_paths import get_app_base_dir

ALLOWED_DISLIKE_KINDS = frozenset({"item", "creator", "topic", "source"})


def resolve_timeline_algo_db_path() -> Path:
    """Resolve the writable SQLite database path for Timeline personalization."""
    override = (os.environ.get("IMAGEX_TIMELINE_ALGO_DB") or "").strip()
    if override:
        target = Path(override).expanduser().resolve()
    else:
        target = (get_app_base_dir() / "data" / "timeline_algo.db").resolve()
    target.parent.mkdir(parents=True, exist_ok=True)
    return target


class TimelineTelemetryStore:
    """Thread-safe local SQLite store for Timeline telemetry, dislikes, and co-occurrence edges."""

    def __init__(self, db_path: Path | str | None = None) -> None:
        self.db_path = Path(db_path).resolve() if db_path else resolve_timeline_algo_db_path()
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._init_schema()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path), timeout=15.0, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        return conn

    def _init_schema(self) -> None:
        with self._lock:
            conn = self._connect()
            try:
                conn.executescript(
                    """
                    CREATE TABLE IF NOT EXISTS timeline_events (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        event_type TEXT NOT NULL,
                        item_id TEXT,
                        creator_id TEXT,
                        source_id TEXT,
                        title TEXT,
                        tags_json TEXT,
                        media_kind TEXT,
                        duration_sec REAL,
                        dwell_ms INTEGER,
                        completion_ratio REAL,
                        query_text TEXT,
                        content_rating TEXT NOT NULL DEFAULT 'sfw',
                        created_at REAL NOT NULL
                    );
                    CREATE INDEX IF NOT EXISTS idx_tl_events_time
                        ON timeline_events (created_at DESC);
                    CREATE INDEX IF NOT EXISTS idx_tl_events_rating
                        ON timeline_events (content_rating, created_at DESC);

                    CREATE TABLE IF NOT EXISTS timeline_dislikes (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        kind TEXT NOT NULL,
                        target_key TEXT NOT NULL,
                        content_rating TEXT NOT NULL DEFAULT 'sfw',
                        created_at REAL NOT NULL,
                        UNIQUE(kind, target_key)
                    );

                    CREATE TABLE IF NOT EXISTS timeline_related_edges (
                        seed_item_id TEXT NOT NULL,
                        related_item_id TEXT NOT NULL,
                        related_title TEXT,
                        related_url TEXT,
                        related_creator TEXT,
                        related_source TEXT,
                        weight REAL NOT NULL DEFAULT 1.0,
                        content_rating TEXT NOT NULL DEFAULT 'sfw',
                        updated_at REAL NOT NULL,
                        PRIMARY KEY(seed_item_id, related_item_id)
                    );
                    CREATE INDEX IF NOT EXISTS idx_tl_related_seed
                        ON timeline_related_edges (seed_item_id, weight DESC);
                    """
                )
                conn.commit()
            finally:
                conn.close()

    def record_event(
        self,
        *,
        event_type: str,
        item_id: str | None = None,
        creator_id: str | None = None,
        source_id: str | None = None,
        title: str | None = None,
        tags: list[str] | tuple[str, ...] | None = None,
        media_kind: str | None = None,
        duration_sec: float | None = None,
        dwell_ms: int | None = None,
        completion_ratio: float | None = None,
        query_text: str | None = None,
        content_rating: str = "sfw",
        created_at: float | None = None,
    ) -> int:
        ts = float(created_at) if created_at is not None else time.time()
        clean_rating = "nsfw" if str(content_rating or "sfw").strip().lower() == "nsfw" else "sfw"
        tags_list = [str(t).strip() for t in (tags or []) if str(t).strip()][:40]
        tags_json = json.dumps(tags_list, ensure_ascii=False)
        with self._lock:
            conn = self._connect()
            try:
                cur = conn.execute(
                    """
                    INSERT INTO timeline_events (
                        event_type, item_id, creator_id, source_id, title, tags_json,
                        media_kind, duration_sec, dwell_ms, completion_ratio, query_text,
                        content_rating, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        str(event_type or "").strip().lower(),
                        (item_id or "").strip() or None,
                        (creator_id or "").strip() or None,
                        (source_id or "").strip().lower() or None,
                        (title or "").strip()[:300] or None,
                        tags_json,
                        (media_kind or "").strip().lower() or None,
                        float(duration_sec) if duration_sec is not None else None,
                        int(dwell_ms) if dwell_ms is not None else None,
                        float(completion_ratio) if completion_ratio is not None else None,
                        (query_text or "").strip()[:200] or None,
                        clean_rating,
                        ts,
                    ),
                )
                conn.commit()
                return int(cur.lastrowid or 0)
            finally:
                conn.close()

    def record_related_edges(
        self,
        seed_item_id: str,
        edges: list[dict[str, Any]],
        *,
        content_rating: str = "sfw",
        updated_at: float | None = None,
    ) -> int:
        seed = str(seed_item_id or "").strip()
        if not seed or not edges:
            return 0
        ts = float(updated_at) if updated_at is not None else time.time()
        clean_rating = "nsfw" if str(content_rating or "sfw").strip().lower() == "nsfw" else "sfw"
        inserted = 0
        with self._lock:
            conn = self._connect()
            try:
                for edge in edges[:30]:
                    rel_id = str(edge.get("id") or edge.get("relatedItemId") or edge.get("originalUrl") or "").strip()
                    if not rel_id or rel_id == seed:
                        continue
                    rel_title = str(edge.get("title") or "").strip()[:240]
                    rel_url = str(edge.get("originalUrl") or edge.get("url") or "").strip()[:500]
                    rel_creator = str(edge.get("creatorId") or edge.get("creatorName") or "").strip()[:160]
                    rel_source = str(edge.get("source") or "").strip().lower()[:64]
                    weight = max(0.1, float(edge.get("weight") or 1.0))
                    conn.execute(
                        """
                        INSERT INTO timeline_related_edges (
                            seed_item_id, related_item_id, related_title, related_url,
                            related_creator, related_source, weight, content_rating, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                        ON CONFLICT(seed_item_id, related_item_id) DO UPDATE SET
                            related_title = COALESCE(NULLIF(excluded.related_title, ''), timeline_related_edges.related_title),
                            related_url = COALESCE(NULLIF(excluded.related_url, ''), timeline_related_edges.related_url),
                            related_creator = COALESCE(NULLIF(excluded.related_creator, ''), timeline_related_edges.related_creator),
                            related_source = COALESCE(NULLIF(excluded.related_source, ''), timeline_related_edges.related_source),
                            weight = MAX(timeline_related_edges.weight, excluded.weight),
                            content_rating = excluded.content_rating,
                            updated_at = excluded.updated_at
                        """,
                        (seed, rel_id, rel_title, rel_url, rel_creator, rel_source, weight, clean_rating, ts),
                    )
                    inserted += 1
                conn.commit()
                return inserted
            finally:
                conn.close()

    def add_dislike(
        self,
        kind: str,
        target_key: str,
        *,
        content_rating: str = "sfw",
        created_at: float | None = None,
    ) -> None:
        clean_kind = str(kind or "").strip().lower()
        clean_target = str(target_key or "").strip().lower()
        if clean_kind not in ALLOWED_DISLIKE_KINDS or not clean_target:
            return
        ts = float(created_at) if created_at is not None else time.time()
        clean_rating = "nsfw" if str(content_rating or "sfw").strip().lower() == "nsfw" else "sfw"
        with self._lock:
            conn = self._connect()
            try:
                conn.execute(
                    """
                    INSERT INTO timeline_dislikes (kind, target_key, content_rating, created_at)
                    VALUES (?, ?, ?, ?)
                    ON CONFLICT(kind, target_key) DO UPDATE SET
                        created_at = excluded.created_at,
                        content_rating = excluded.content_rating
                    """,
                    (clean_kind, clean_target, clean_rating, ts),
                )
                conn.commit()
            finally:
                conn.close()

    def list_events(self, limit: int = 1000, *, safe_mode: bool = False) -> list[dict[str, Any]]:
        with self._lock:
            conn = self._connect()
            try:
                sql = (
                    "SELECT * FROM timeline_events WHERE content_rating != 'nsfw' ORDER BY created_at DESC LIMIT ?"
                    if safe_mode
                    else "SELECT * FROM timeline_events ORDER BY created_at DESC LIMIT ?"
                )
                rows = conn.execute(sql, (max(1, int(limit)),)).fetchall()
                out: list[dict[str, Any]] = []
                for row in rows:
                    d = dict(row)
                    try:
                        d["tags"] = json.loads(d.get("tags_json") or "[]")
                    except Exception:
                        d["tags"] = []
                    out.append(d)
                return out
            finally:
                conn.close()

    def list_dislikes(self, *, safe_mode: bool = False) -> list[dict[str, Any]]:
        with self._lock:
            conn = self._connect()
            try:
                sql = (
                    "SELECT * FROM timeline_dislikes WHERE content_rating != 'nsfw' ORDER BY created_at DESC"
                    if safe_mode
                    else "SELECT * FROM timeline_dislikes ORDER BY created_at DESC"
                )
                return [dict(row) for row in conn.execute(sql).fetchall()]
            finally:
                conn.close()

    def list_related_edges(self, *, safe_mode: bool = False, limit: int = 500) -> list[dict[str, Any]]:
        with self._lock:
            conn = self._connect()
            try:
                sql = (
                    "SELECT * FROM timeline_related_edges WHERE content_rating != 'nsfw' ORDER BY updated_at DESC LIMIT ?"
                    if safe_mode
                    else "SELECT * FROM timeline_related_edges ORDER BY updated_at DESC LIMIT ?"
                )
                return [dict(row) for row in conn.execute(sql, (max(1, int(limit)),)).fetchall()]
            finally:
                conn.close()

    def reset_profile(self) -> None:
        with self._lock:
            conn = self._connect()
            try:
                conn.execute("DELETE FROM timeline_events;")
                conn.execute("DELETE FROM timeline_dislikes;")
                conn.execute("DELETE FROM timeline_related_edges;")
                conn.commit()
            finally:
                conn.close()

    def get_profile_summary(self, *, safe_mode: bool = False) -> dict[str, Any]:
        with self._lock:
            conn = self._connect()
            try:
                where = " WHERE content_rating != 'nsfw'" if safe_mode else ""
                ev_count = int(conn.execute(f"SELECT COUNT(*) FROM timeline_events{where};").fetchone()[0])
                dl_count = int(conn.execute(f"SELECT COUNT(*) FROM timeline_dislikes{where};").fetchone()[0])
                ed_count = int(conn.execute(f"SELECT COUNT(*) FROM timeline_related_edges{where};").fetchone()[0])
                return {
                    "eventCount": ev_count,
                    "dislikeCount": dl_count,
                    "relatedEdgeCount": ed_count,
                }
            finally:
                conn.close()


_STORE_LOCK = threading.Lock()
_STORE_INSTANCE: TimelineTelemetryStore | None = None
_STORE_PATH: Path | None = None


def get_timeline_telemetry_store() -> TimelineTelemetryStore:
    """Return shared TimelineTelemetryStore, automatically switching if env override changed."""
    global _STORE_INSTANCE, _STORE_PATH
    target = resolve_timeline_algo_db_path()
    with _STORE_LOCK:
        if _STORE_INSTANCE is None or _STORE_PATH != target:
            _STORE_INSTANCE = TimelineTelemetryStore(target)
            _STORE_PATH = target
        return _STORE_INSTANCE
