"""Tests for cross-source watch_targets canonicalization, deduplication, orphan reconciliation, and dead/rate-limited hygiene."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import shutil
import sqlite3
from unittest.mock import AsyncMock, patch

import pytest

from src.server import creator_watch_adapters as cwa
from src.server import notifications_pollers as npoll
from src.server.host_quota_governor import HostQuotaGovernor
from src.server.notifications_service import (
    NotificationsService,
    _normalize_url,
    canonicalize_watch_target_url,
)
from src.server.notifications_store import NotificationsStore

NOW = datetime(2026, 12, 27, 0, 30, 0, tzinfo=timezone.utc)
_LOCAL_APP_DATA = os.environ.get("LOCALAPPDATA") or ""
_LIVE_DATA_DIR = (Path(_LOCAL_APP_DATA) / "IMAGEX" / "data") if _LOCAL_APP_DATA else None


def _make_svc(tmp_path: Path) -> NotificationsService:
    svc = NotificationsService(data_dir=tmp_path)
    svc.update_config({"creatorWatchEnabled": True, "language": "en-US"})
    return svc


# ── 1. Cross-source URL canonicalization ─────────────────────────────────────


@pytest.mark.parametrize(
    "raw_url,expected_norm,expected_canon",
    [
        # Eporner: strip www/m/mobile/locale, preserve case-sensitive 5-char ID & profile handles
        (
            "https://www.eporner.com/pornstar/abella-danger-Ew4IX/",
            "https://eporner.com/pornstar/abella-danger-Ew4IX",
            "https://eporner.com/pornstar/abella-danger-Ew4IX",
        ),
        (
            "https://m.www.eporner.com/profile/JohnVijay/",
            "https://eporner.com/profile/JohnVijay",
            "https://eporner.com/profile/JohnVijay",
        ),
        (
            "http://eporner.com/channel/drilled/",
            "http://eporner.com/channel/drilled",
            "https://eporner.com/channel/drilled",
        ),
        # Pornhub: strip locale & mobile subdomains
        (
            "https://www.pt.pornhub.com/model/valentinashowtime/",
            "https://pornhub.com/model/valentinashowtime",
            "https://pornhub.com/model/valentinashowtime",
        ),
        (
            "https://m.pornhub.com/channels/bratty-milf#top",
            "https://pornhub.com/channels/bratty-milf",
            "https://pornhub.com/channels/bratty-milf",
        ),
        # XVideos & xHamster
        (
            "https://www.xvideos.com/models/lily-sincere/",
            "https://xvideos.com/models/lily-sincere",
            "https://xvideos.com/models/lily-sincere",
        ),
        (
            "https://m.xhamster.com/pornstars/leana-lovings/",
            "https://xhamster.com/pornstars/leana-lovings",
            "https://xhamster.com/pornstars/leana-lovings",
        ),
        # X: twitter.com -> x.com, lowercase handle & strip @
        (
            "https://mobile.twitter.com/@NASA/",
            "https://x.com/nasa",
            "https://x.com/nasa",
        ),
        (
            "https://x.com/NASA",
            "https://x.com/nasa",
            "https://x.com/nasa",
        ),
        # Pornpics & HDPornpics
        (
            "https://www.pornpics.com/ass/",
            "https://pornpics.com/ass",
            "https://pornpics.com/ass",
        ),
        (
            "https://hdpornpics.com/pornstars/lexi-luna/",
            "https://hdpornpics.com/pornstars/lexi-luna",
            "https://hdpornpics.com/pornstars/lexi-luna",
        ),
        # YouTube: lowercase handle, preserve case-sensitive /channel/UC...
        (
            "https://www.youtube.com/@NASASpaceflight/videos",
            "https://youtube.com/@nasaspaceflight",
            "https://youtube.com/@nasaspaceflight",
        ),
        (
            "https://m.youtube.com/channel/UCMO_tcdzNrGeCsuSvNpE4sg/shorts",
            "https://youtube.com/channel/UCMO_tcdzNrGeCsuSvNpE4sg",
            "https://youtube.com/channel/UCMO_tcdzNrGeCsuSvNpE4sg",
        ),
        # Non-channel URLs preserve identity query params and case
        (
            "https://www.pornhub.com/view_video.php?viewkey=ph123AbC",
            "https://pornhub.com/view_video.php?viewkey=ph123AbC",
            "https://pornhub.com/view_video.php?viewkey=ph123AbC",
        ),
        # Loopback stays http and keeps port
        (
            "http://127.0.0.1:8080/u/Alice/",
            "http://127.0.0.1:8080/u/Alice",
            "http://127.0.0.1:8080/u/Alice",
        ),
    ],
)
def test_cross_source_canonicalization(raw_url: str, expected_norm: str, expected_canon: str) -> None:
    assert _normalize_url(raw_url) == expected_norm
    assert canonicalize_watch_target_url(raw_url) == expected_canon


# ── 2. Generalized deduplicate_watch_targets() merging & idempotency ─────────


def test_deduplicate_watch_targets_merges_all_fields_without_data_loss(tmp_path: Path) -> None:
    store = NotificationsStore(tmp_path / "notifications.sqlite3")

    # Eporner duplicate with mixed-case ID and disjoint seen_items + events + store_meta
    ep_canon = "creator:https://eporner.com/pornstar/abella-danger-Ew4IX"
    ep_www = "creator:https://www.eporner.com/pornstar/abella-danger-Ew4IX"
    store.upsert_target(
        ep_canon,
        kind="creator",
        url_or_id="https://eporner.com/pornstar/abella-danger-Ew4IX",
        display_name="Abella Danger",
        source="eporner_com",
        adapter="generic_portal",
        enabled_at="2026-12-20T01:00:00+00:00",
        watermark_published_at="2026-12-22T01:00:00+00:00",
        last_checked_at="2026-12-26T10:00:00+00:00",
        last_status="error",
        error_streak=3,
        last_error="timeout",
        watched_sections=["videos"],
        head_anchors={"videos": ["old-a"]},
        max_numeric_id={"videos": 100},
        pending_candidates={"videos": {"cand-1": "2026-12-26T09:00:00+00:00"}},
        is_nsfw=True,
    )
    store.mark_seen_batch(ep_canon, [("ep-1", "2026-12-22T01:00:00+00:00", "videos")])
    store.set_meta(f"reseed_v5_done:{ep_canon}", "2026-12-20T01:00:00+00:00")
    store.record_watch_event(target_key=ep_canon, provider="eporner_com", event_type="poll_err")

    store.upsert_target(
        ep_www,
        kind="creator",
        url_or_id="https://www.eporner.com/pornstar/abella-danger-Ew4IX",
        display_name="Abella Danger",
        source="eporner_com",
        adapter="generic_portal",
        enabled_at="2026-12-22T01:00:00+00:00",
        watermark_published_at="2026-12-25T12:00:00+00:00",
        last_checked_at="2026-12-26T12:00:00+00:00",
        last_new_item_at="2026-12-25T12:00:00+00:00",
        last_status="ok",
        error_streak=0,
        watched_sections=["videos", "albums"],
        head_anchors={"videos": ["new-a"], "albums": ["alb-a"]},
        max_numeric_id={"videos": 125},
        pending_candidates={"videos": {"cand-1": "2026-12-26T08:00:00+00:00", "cand-2": "2026-12-26T11:00:00+00:00"}},
        paused=True,
    )
    store.mark_seen_batch(ep_www, [("ep-2", "2026-12-25T12:00:00+00:00", "videos")])
    store.set_meta(f"reseed_v5_done:{ep_www}", "2026-12-22T01:00:00+00:00")
    store.record_watch_event(target_key=ep_www, provider="eporner_com", event_type="poll_ok")

    # X duplicate (NASA vs nasa) both deferred rate-limited
    store.upsert_target(
        "creator:https://x.com/NASA",
        kind="creator",
        url_or_id="https://x.com/NASA",
        display_name="NASA",
        source="x_public",
        adapter="x_public",
        tier="tier_c",
        enabled_at="2026-12-21T00:00:00+00:00",
        last_checked_at="2026-12-26T20:00:00+00:00",
        next_check_at="2026-12-27T00:26:13+00:00",
        error_streak=5,
        last_error="syndication_rate_limited",
        last_status="deferred",
        cadence_seconds=562,
    )
    store.mark_seen_batch("creator:https://x.com/NASA", [("tw-1", None, "posts", 1900000000000000001)])

    store.upsert_target(
        "creator:https://x.com/nasa",
        kind="creator",
        url_or_id="https://x.com/NASA",
        display_name="NASA",
        source="x_public",
        adapter="x_public",
        tier="tier_c",
        enabled_at="2026-12-26T18:00:00+00:00",
        last_checked_at="2026-12-26T21:00:00+00:00",
        next_check_at="2026-12-27T00:45:00+00:00",
        error_streak=0,
        last_error="syndication_rate_limited",
        last_status="deferred",
        cadence_seconds=900,
    )

    # Pornpics catalog_entity: keeps /recent/ resolved_feed_url and clears max_numeric_id (INV-022)
    store.upsert_target(
        "creator:https://www.pornpics.com/ass",
        kind="creator",
        url_or_id="https://www.pornpics.com/ass",
        display_name="Ass",
        source="pornpics_com",
        adapter="catalog_entity",
        resolved_feed_url="https://www.pornpics.com/ass/recent/",
        max_numeric_id={"albums": 98139094},
        last_status="ok",
    )
    store.mark_seen_batch("creator:https://www.pornpics.com/ass", [("pp-1", None, "albums")])
    store.upsert_target(
        "creator:https://pornpics.com/ass",
        kind="creator",
        url_or_id="https://www.pornpics.com/ass",
        display_name="Ass",
        source="pornpics_com",
        adapter="catalog_entity",
        max_numeric_id={"albums": 97791518},
        last_status="ok",
    )
    store.mark_seen_batch("creator:https://pornpics.com/ass", [("pp-2", None, "albums")])

    # Non-URL music target MUST stay completely untouched
    store.upsert_target(
        "music:artist:42",
        kind="music",
        url_or_id="artist:42",
        display_name="Some Artist",
        source="music",
        adapter="music_catalog",
    )

    stats = store.deduplicate_watch_targets()
    assert stats["mergedGroups"] == 3
    assert stats["removedTargets"] == 3

    # Verify Eporner survivor preserved mixed-case ID and merged all state
    ep = store.get_target(ep_canon)
    assert ep is not None
    assert ep["enabled_at"] == "2026-12-20T01:00:00+00:00"
    assert ep["watermark_published_at"] == "2026-12-25T12:00:00+00:00"
    assert ep["last_new_item_at"] == "2026-12-25T12:00:00+00:00"
    assert ep["last_status"] == "ok"
    assert ep["error_streak"] == 0
    assert ep["last_error"] == ""
    assert ep["paused"] is True
    assert ep["is_nsfw"] is True
    assert ep["watched_sections"] == ["videos", "albums"]
    assert ep["head_anchors"] == {"videos": ["new-a"], "albums": ["alb-a"]}
    assert ep["max_numeric_id"] == {"videos": 125}
    assert ep["pending_candidates"]["videos"]["cand-1"] == "2026-12-26T08:00:00+00:00"
    assert ep["pending_candidates"]["videos"]["cand-2"] == "2026-12-26T11:00:00+00:00"
    assert store.get_seen_ids(ep_canon) == {"ep-1", "ep-2"}
    assert store.count_seen(ep_www) == 0
    assert len(store.list_watch_events(target_key=ep_canon)) == 2
    assert store.get_meta(f"reseed_v5_done:{ep_canon}") is not None
    assert store.get_meta(f"reseed_v5_done:{ep_www}") is None

    # Verify X survivor merged backoff and seen_items
    x_row = store.get_target("creator:https://x.com/nasa")
    assert x_row is not None
    assert store.get_target("creator:https://x.com/NASA") is None
    assert store.get_seen_ids("creator:https://x.com/nasa") == {"tw-1"}
    assert x_row["error_streak"] == 5
    assert x_row["last_status"] == "deferred"
    assert x_row["last_error"] == "syndication_rate_limited"
    assert x_row["next_check_at"] == "2026-12-27T00:45:00+00:00"
    assert x_row["cadence_seconds"] == 900

    # Verify Pornpics survivor preserved /recent/ and cleared random max_numeric_id
    pp = store.get_target("creator:https://pornpics.com/ass")
    assert pp is not None
    assert pp["resolved_feed_url"] == "https://www.pornpics.com/ass/recent/"
    assert pp["max_numeric_id"] == {}
    assert store.get_seen_ids("creator:https://pornpics.com/ass") == {"pp-1", "pp-2"}

    # Verify opaque music target untouched
    assert store.get_target("music:artist:42") is not None

    # Idempotency check
    stats2 = store.deduplicate_watch_targets()
    assert stats2 == {"mergedGroups": 0, "removedTargets": 0, "migratedKeys": 0}


def test_notifications_service_startup_runs_cross_source_dedup(tmp_path: Path) -> None:
    store = NotificationsStore(tmp_path / "notifications.sqlite3")
    store.upsert_target("creator:https://www.pornhub.com/model/foo", kind="creator", url_or_id="https://www.pornhub.com/model/foo", source="pornhub_com")
    store.upsert_target("creator:https://pornhub.com/model/foo", kind="creator", url_or_id="https://www.pornhub.com/model/foo", source="pornhub_com")
    assert len(store.list_targets(kind="creator")) == 2

    svc = NotificationsService(data_dir=tmp_path)
    assert len(svc.store.list_targets(kind="creator")) == 1
    assert svc.store.get_target("creator:https://pornhub.com/model/foo") is not None


# ── 3. Temp-copy migration test against real user DB (read-only on source) ──


def test_live_db_temp_copy_dedup_no_data_loss_and_idempotent(tmp_path: Path) -> None:
    src_db = (_LIVE_DATA_DIR / "notifications.sqlite3") if _LIVE_DATA_DIR is not None else None
    if src_db is None or not src_db.exists():
        pytest.skip("Live notifications.sqlite3 not present in this environment")

    dst_db = tmp_path / "notifications.sqlite3"
    shutil.copy2(src_db, dst_db)
    for ext in ("-wal", "-shm"):
        side = _LIVE_DATA_DIR / f"notifications.sqlite3{ext}"
        if side.exists():
            shutil.copy2(side, tmp_path / f"notifications.sqlite3{ext}")

    # Snapshot seen_items & watch_events counts before dedup
    conn = sqlite3.connect(str(dst_db))
    before_targets = conn.execute("SELECT target_key, url_or_id, source FROM watch_targets").fetchall()
    before_events = conn.execute("SELECT COUNT(*) FROM watch_events").fetchone()[0]
    before_seen_pairs = conn.execute("SELECT target_key, section, item_id FROM seen_items").fetchall()
    conn.close()

    expected_unique_seen = {
        (f"creator:{canonicalize_watch_target_url(tk.removeprefix('creator:'))}", sec, iid)
        for tk, sec, iid in before_seen_pairs
    }

    store = NotificationsStore(dst_db)
    stats1 = store.deduplicate_watch_targets()

    after_targets = store.list_targets()
    by_source: dict[str, int] = {}
    for row in after_targets:
        by_source[row["source"]] = by_source.get(row["source"], 0) + 1

    # When run against a pre-dedup DB, duplicates collapse; against an already-deduped live DB it is a no-op.
    assert len(before_targets) >= len(after_targets)
    if len(before_targets) > len(after_targets):
        assert stats1["mergedGroups"] > 0
        assert stats1["removedTargets"] > 0
    else:
        assert stats1["mergedGroups"] == 0
        assert stats1["removedTargets"] == 0
    assert by_source.get("eporner_com") == 50
    assert by_source.get("pornhub_com") == 26
    assert by_source.get("xvideos_com") == 6
    assert by_source.get("x_public") == 1
    assert by_source.get("youtube") == 6
    assert by_source.get("hdpornpics_com") == 2
    assert by_source.get("pornpics_com") == 4  # 2 active + 2 orphans (iza-sala, kylie-shay)

    # Mixed-case Eporner IDs preserved
    assert store.get_target("creator:https://eporner.com/pornstar/abella-danger-Ew4IX") is not None
    assert store.get_target("creator:https://eporner.com/profile/JohnVijay") is not None
    # X handle lowercased and all seen items preserved (at least the original 20)
    assert store.get_target("creator:https://x.com/NASA") is None
    assert store.get_target("creator:https://x.com/nasa") is not None
    assert store.count_seen("creator:https://x.com/nasa") >= 20

    # Zero seen_items and zero watch_events lost
    conn = sqlite3.connect(str(dst_db))
    after_events = conn.execute("SELECT COUNT(*) FROM watch_events").fetchone()[0]
    after_seen_pairs = conn.execute("SELECT target_key, section, item_id FROM seen_items").fetchall()
    conn.close()
    assert after_events == before_events
    assert set(after_seen_pairs) == expected_unique_seen

    # Idempotent on second run
    stats2 = store.deduplicate_watch_targets()
    assert stats2 == {"mergedGroups": 0, "removedTargets": 0, "migratedKeys": 0}


# ── 4. Orphan target reconciliation ──────────────────────────────────────────


def test_sync_favorites_pauses_orphans_and_restores_refavorited(tmp_path: Path) -> None:
    svc = _make_svc(tmp_path)
    # Active target
    svc.store.upsert_target(
        "creator:https://pornpics.com/ass",
        kind="creator",
        url_or_id="https://www.pornpics.com/ass",
        display_name="Ass",
        source="pornpics_com",
        adapter="catalog_entity",
        last_status="ok",
    )
    # Orphan target (absent from favorites)
    svc.store.upsert_target(
        "creator:https://pornpics.com/pornstars/iza-sala",
        kind="creator",
        url_or_id="https://www.pornpics.com/pornstars/iza-sala",
        display_name="Iza Sala",
        source="pornpics_com",
        adapter="catalog_entity",
        last_status="ok",
    )
    svc.store.mark_seen_batch("creator:https://pornpics.com/pornstars/iza-sala", [("pp-orphan-1", None, "albums")])
    # User-muted target (must NOT be unpaused even if present in favorites)
    svc.store.upsert_target(
        "creator:https://x.com/muted",
        kind="creator",
        url_or_id="https://x.com/muted",
        display_name="Muted",
        source="x_public",
        adapter="x_public",
        paused=True,
        last_status="ok",
    )
    # Non-creator target (must NOT be touched)
    svc.store.upsert_target(
        "music:artist:99",
        kind="music",
        url_or_id="artist:99",
        display_name="Band",
        source="music",
        paused=False,
        last_status="ok",
    )
    # Saved directory URL (must NOT be paused)
    svc.store.upsert_target(
        "creator:https://eporner.com/pornstar-list",
        kind="creator",
        url_or_id="https://www.eporner.com/pornstar-list/",
        display_name="Eporner List",
        source="eporner_com",
        last_status="ok",
    )

    favs = [
        {"url": "https://www.pornpics.com/ass", "name": "Ass", "source": "pornpics_com"},
        {"url": "https://x.com/muted", "name": "Muted", "source": "x_public"},
    ]
    with (
        patch("src.server.notifications_pollers.load_favorite_profiles", return_value=favs),
        patch("src.server.notifications_pollers.is_http_watchable_creator", return_value=True),
        patch("src.server.notifications_pollers._classify_is_nsfw", return_value=False),
        patch("src.server.notifications_pollers._load_saved_directory_urls", return_value={"https://eporner.com/pornstar-list"}),
    ):
        npoll.sync_watch_targets_from_favorites(svc)

    orphan = svc.store.get_target("creator:https://pornpics.com/pornstars/iza-sala")
    assert orphan is not None
    assert orphan["paused"] is True
    assert orphan["last_status"] == "orphaned"
    assert orphan["last_error"] == "favorite_removed"
    assert svc.store.get_seen_ids(orphan["target_key"]) == {"pp-orphan-1"}

    assert svc.store.get_target("creator:https://pornpics.com/ass")["paused"] is False
    assert svc.store.get_target("creator:https://x.com/muted")["paused"] is True
    assert svc.store.get_target("music:artist:99")["paused"] is False
    assert svc.store.get_target("creator:https://eporner.com/pornstar-list")["paused"] is False

    # Re-favoriting restores orphaned target automatically, leaving user-muted target paused
    favs_restored = favs + [
        {"url": "https://www.pornpics.com/pornstars/iza-sala", "name": "Iza Sala", "source": "pornpics_com"},
    ]
    with (
        patch("src.server.notifications_pollers.load_favorite_profiles", return_value=favs_restored),
        patch("src.server.notifications_pollers.is_http_watchable_creator", return_value=True),
        patch("src.server.notifications_pollers._classify_is_nsfw", return_value=False),
        patch("src.server.notifications_pollers._load_saved_directory_urls", return_value=set()),
    ):
        npoll.sync_watch_targets_from_favorites(svc)

    restored = svc.store.get_target("creator:https://pornpics.com/pornstars/iza-sala")
    assert restored is not None and restored["paused"] is False
    assert restored["last_status"] == "pending"
    assert restored["last_error"] == ""
    assert svc.store.get_target("creator:https://x.com/muted")["paused"] is True


def test_sync_favorites_skips_orphan_pause_on_strict_failure_or_empty(tmp_path: Path) -> None:
    svc = _make_svc(tmp_path)
    tk = "creator:https://eporner.com/channel/blackedraw"
    svc.store.upsert_target(tk, kind="creator", url_or_id="https://www.eporner.com/channel/blackedraw", source="eporner_com", last_status="ok")

    def _boom_on_strict(strict=False, include_hidden=False):
        if strict:
            raise ValueError("corrupt favorite_profiles.json")
        return []

    with (
        patch("src.server.notifications_pollers.load_favorite_profiles", side_effect=_boom_on_strict),
        patch("src.server.notifications_pollers._classify_is_nsfw", return_value=False),
    ):
        npoll.sync_watch_targets_from_favorites(svc)
    assert svc.store.get_target(tk)["paused"] is False

    with (
        patch("src.server.notifications_pollers.load_favorite_profiles", return_value=[]),
        patch("src.server.notifications_pollers._classify_is_nsfw", return_value=False),
    ):
        npoll.sync_watch_targets_from_favorites(svc)
    assert svc.store.get_target(tk)["paused"] is False


# ── 5. Empty channel & X syndication_rate_limited backoff hygiene ────────────


@pytest.mark.asyncio
async def test_empty_channel_escalates_cadence_without_failing(tmp_path: Path) -> None:
    svc = _make_svc(tmp_path)
    tk = "creator:https://eporner.com/channel/drilled"
    svc.store.upsert_target(
        tk,
        kind="creator",
        url_or_id="https://www.eporner.com/channel/drilled",
        display_name="drilled",
        source="eporner_com",
        adapter="generic_portal",
        last_status="ok",
        cadence_seconds=180,
        next_check_at=NOW.isoformat(),
    )
    empty_res = cwa.CreatorFetchResult(items=[], adapter="generic_portal", tier="tier_b", http_status=200)

    with (
        patch("src.server.notifications_pollers.fetch_creator_recent_items", new=AsyncMock(return_value=empty_res)),
        patch("src.server.notifications_pollers._classify_is_nsfw", return_value=False),
        patch("src.server.notifications_pollers._is_safe_mode_locked", return_value=False),
    ):
        d1 = await npoll.poll_creator_watch(svc, target_key=tk, now=NOW, delay_seconds=0, return_details=True)
        d2 = await npoll.poll_creator_watch(svc, target_key=tk, now=NOW + timedelta(minutes=20), delay_seconds=0, return_details=True)
        d3 = await npoll.poll_creator_watch(svc, target_key=tk, now=NOW + timedelta(minutes=60), delay_seconds=0, return_details=True)

    assert d1["target"]["last_status"] == "empty" and d1["target"]["cadence_seconds"] == 900
    assert d2["target"]["last_status"] == "empty" and d2["target"]["cadence_seconds"] == 1800
    assert d3["target"]["last_status"] == "empty" and d3["target"]["cadence_seconds"] == 3600
    assert d3["target"]["error_streak"] == 0


@pytest.mark.asyncio
async def test_x_syndication_rate_limited_escalates_cadence_without_poisoning_x_host(tmp_path: Path) -> None:
    svc = _make_svc(tmp_path)
    svc.update_config({"watchCadenceSeconds": 600})
    gov = HostQuotaGovernor(svc.store)
    tk = "creator:https://x.com/nasa"
    svc.store.upsert_target(
        tk,
        kind="creator",
        url_or_id="https://x.com/NASA",
        display_name="NASA",
        source="x_public",
        adapter="x_public",
        tier="tier_c",
        last_status="deferred",
        error_streak=0,
        last_error="",
        cadence_seconds=600,
        next_check_at=NOW.isoformat(),
    )
    rl_res = cwa.CreatorFetchResult(
        items=[],
        adapter="x_public",
        tier="tier_c",
        http_status=0,
        error_detail="syndication_rate_limited",
    )

    with (
        patch("src.server.notifications_pollers.get_host_quota_governor", return_value=gov),
        patch("src.server.notifications_pollers.fetch_creator_recent_items", new=AsyncMock(return_value=rl_res)),
        patch("src.server.notifications_pollers._classify_is_nsfw", return_value=False),
        patch("src.server.notifications_pollers._is_safe_mode_locked", return_value=False),
    ):
        d1 = await npoll.poll_creator_watch(svc, target_key=tk, now=NOW, delay_seconds=0, return_details=True)
        d2 = await npoll.poll_creator_watch(svc, target_key=tk, now=NOW + timedelta(minutes=20), delay_seconds=0, return_details=True)

    assert d1["target"]["last_status"] == "deferred"
    assert d1["target"]["last_error"] == "syndication_rate_limited"
    assert d1["target"]["cadence_seconds"] == 900
    assert d2["target"]["cadence_seconds"] == 1800
    # x.com itself must NOT be poisoned with a circuit-breaker error
    assert gov.is_backed_off("https://x.com/nasa", now=NOW)[0] is False


def test_scheduler_no_spin_for_overdue_empty_or_orphaned(tmp_path: Path) -> None:
    svc = _make_svc(tmp_path)
    sched = npoll.NotificationsScheduler(svc, "6.5.0")
    overdue = (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat()
    svc.store.upsert_target(
        "creator:https://eporner.com/channel/drilled",
        kind="creator",
        url_or_id="https://www.eporner.com/channel/drilled",
        next_check_at=overdue,
        last_status="empty",
    )
    svc.store.upsert_target(
        "creator:https://pornpics.com/pornstars/iza-sala",
        kind="creator",
        url_or_id="https://www.pornpics.com/pornstars/iza-sala",
        next_check_at=overdue,
        last_status="orphaned",
    )
    assert sched._compute_creator_sleep_seconds(svc.get_config(safe_mode_enabled=False)) >= 60.0
