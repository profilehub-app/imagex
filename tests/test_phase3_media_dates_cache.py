"""Unit tests for Phase 3 Eporner DST normalization, MediaDatesCache TTLs, WAL v2 migration, and hydrate-dates."""

from __future__ import annotations

from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
import sqlite3

from fastapi import FastAPI
from fastapi.testclient import TestClient
import httpx
import pytest

from src.server.content_safety_service import SafeModeBlockedError
from src.server.media_dates_cache import MediaDatesCache, compute_ttl
from src.server.notifications_store import NotificationsStore
from src.server.profile_hub_publication_dates import normalize_portal_grid_added_to_utc
from src.server import profile_hub_recent as phr


NOW = datetime(2026, 12, 25, 18, 0, 0, tzinfo=timezone.utc)


def test_eporner_cet_cest_midnight_and_autumn_dst_fold():
    # Winter CET (+01:00): 14:30 CET == 13:30 UTC
    winter = normalize_portal_grid_added_to_utc("2026-01-15 14:30:00")
    assert winter["precision"] == "exact"
    assert winter["published_at"] == "2026-01-15T13:30:00Z"
    assert winter["day"] == "2026-01-15"

    # Summer CEST (+02:00): 14:30 CEST == 12:30 UTC
    summer = normalize_portal_grid_added_to_utc("2026-07-15 14:30:00")
    assert summer["precision"] == "exact"
    assert summer["published_at"] == "2026-07-15T12:30:00Z"
    assert summer["day"] == "2026-07-15"

    # Midnight timestamp -> day-only precision
    midnight = normalize_portal_grid_added_to_utc("2026-07-15 00:00:00")
    assert midnight["precision"] == "day"
    assert midnight["published_at"] == "2026-07-15"

    # Ambiguous autumn DST overlap in Europe/Berlin (last Sunday of Oct 2026 is Oct 25, 02:00-03:00)
    ambiguous = normalize_portal_grid_added_to_utc("2026-10-25 02:30:00")
    assert ambiguous["precision"] == "day"
    assert ambiguous["published_at"] == "2026-10-25"
    assert ambiguous["day"] == "2026-10-25"


def test_media_dates_cache_ttls_and_no_precision_downgrade(tmp_path: Path):
    # Positive TTLs
    assert compute_ttl("ok", "exact") == timedelta(days=180)
    assert compute_ttl("ok", "day") == timedelta(days=180)
    assert compute_ttl("ok", "approx_relative") == timedelta(hours=24)

    # Negative TTLs
    assert compute_ttl("transient_err", "unknown") == timedelta(minutes=15)
    assert compute_ttl("challenge_err", "unknown") == timedelta(minutes=30)
    assert compute_ttl("geo_blocked", "unknown") == timedelta(hours=6)
    assert compute_ttl("not_found", "unknown") == timedelta(days=7)
    assert compute_ttl("blocked", "unknown") == timedelta(days=30)

    store = NotificationsStore(tmp_path)
    cache = MediaDatesCache(store)
    url = "https://example.com/watch?v=abc123"

    # Store exact date
    entry = cache.upsert_media_date(
        url=url,
        provider="example",
        published_at="2026-12-20T10:00:00Z",
        date_precision="exact",
        date_source="json_ld",
        status="ok",
        now=NOW,
    )
    assert entry is not None
    assert entry["date_precision"] == "exact"

    # Attempt downgrade exact -> approx_relative -> must preserve exact!
    kept = cache.upsert_media_date(
        url=url,
        provider="example",
        published_at="2026-12-25T17:00:00Z",
        date_precision="approx_relative",
        date_source="relative",
        status="ok",
        now=NOW + timedelta(hours=1),
    )
    assert kept is not None
    assert kept["date_precision"] == "exact"
    assert kept["published_at"] == "2026-12-20T10:00:00Z"

    # Attempt overwrite ok -> transient_err -> must preserve ok!
    kept2 = cache.upsert_media_date(
        url=url,
        provider="example",
        published_at=None,
        date_precision="unknown",
        date_source="none",
        status="transient_err",
        now=NOW + timedelta(hours=2),
    )
    assert kept2 is not None
    assert kept2["status"] == "ok"

    # Verify expiry behavior for negative entry (15m transient_err)
    neg_url = "https://example.com/watch?v=tempfail"
    cache.upsert_media_date(url=neg_url, provider="example", status="transient_err", now=NOW)
    assert neg_url in cache.get_cached_dates([neg_url], now=NOW + timedelta(minutes=10))
    assert neg_url not in cache.get_cached_dates([neg_url], now=NOW + timedelta(minutes=16))


def test_sqlite_wal_v2_migration_preserves_v1_seen_items_as_default(tmp_path: Path):
    db_path = tmp_path / "notifications.sqlite3"
    # Create a legacy v1 schema (seen_items WITHOUT section or numeric_id columns)
    with closing(sqlite3.connect(str(db_path))) as conn:
        conn.executescript(
            """
            CREATE TABLE watch_targets (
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
            CREATE TABLE seen_items (
                target_key TEXT NOT NULL,
                item_id TEXT NOT NULL,
                published_at TEXT,
                first_seen_at TEXT NOT NULL,
                PRIMARY KEY(target_key, item_id)
            );
            INSERT INTO watch_targets (target_key, kind, url_or_id) VALUES ('c1', 'creator', 'https://example.com/c1');
            INSERT INTO seen_items (target_key, item_id, published_at, first_seen_at)
              VALUES ('c1', 'legacy-vid-1', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
            """
        )
        conn.commit()

    store = NotificationsStore(db_path)
    assert store.get_schema_version() == 2

    with closing(sqlite3.connect(str(db_path))) as conn:
        mode = conn.execute("PRAGMA journal_mode").fetchone()[0]
        row = conn.execute(
            "SELECT section, item_id FROM seen_items WHERE target_key = 'c1'"
        ).fetchone()
    assert str(mode).lower() == "wal"
    assert row == ("default", "legacy-vid-1")

    # Cross-section has_seen matches legacy 'default' row safely
    assert store.has_seen("c1", "legacy-vid-1", section="videos") is True
    assert store.has_seen("c1", "legacy-vid-1", section="albums") is True
    assert store.has_seen("c1", "legacy-vid-1", section="default") is True
    assert store.has_seen("c1", "brand-new", section="albums") is False


def test_hydrate_dates_respects_safe_mode_and_returns_cached_hits_without_network(tmp_path: Path, monkeypatch):
    store = NotificationsStore(tmp_path)
    cache = MediaDatesCache(store)
    cached_url = "https://safe.example/video/1"
    blocked_url = "https://nsfw.example/video/2"
    cache.upsert_media_date(
        url=cached_url,
        provider="safe.example",
        published_at="2026-12-22T15:00:00Z",
        date_precision="exact",
        date_source="json_ld",
        status="ok",
    )

    class _FakeSafety:
        def assert_url_allowed(self, url: str, allow_safe_asset_rescue: bool = False):
            if "nsfw.example" in url:
                raise SafeModeBlockedError("Blocked in safe mode")

    network_called = False

    def _fail_if_called(*args, **kwargs):
        nonlocal network_called
        network_called = True
        raise AssertionError("Network must not be called for cached hits or blocked URLs!")

    monkeypatch.setattr("src.server.media_dates_cache.get_media_dates_cache", lambda store=None: cache)
    monkeypatch.setattr(phr, "get_content_safety_service", lambda: _FakeSafety())
    monkeypatch.setattr(httpx.AsyncClient, "get", _fail_if_called)

    app = FastAPI()
    app.include_router(phr.router, prefix="/api/profile-hub")
    client = TestClient(app)

    res = client.post(
        "/api/profile-hub/hydrate-dates",
        json={"urls": [cached_url, blocked_url]},
    )
    assert res.status_code == 200
    data = res.json()["dates"]
    assert cached_url in data
    assert data[cached_url]["publishedAt"] == "2026-12-22T15:00:00Z"
    assert data[cached_url]["precision"] == "exact"
    assert blocked_url not in data
    assert network_called is False
