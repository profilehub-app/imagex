"""Tests for YouTube channel URL canonicalization, SQLite target deduplication, and 404/410 backoff."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx
import pytest

from src.server import creator_watch_adapters as cwa
from src.server import notifications_pollers as npoll
from src.server.host_quota_governor import HostQuotaGovernor, get_host_quota_governor
from src.server.notifications_service import (
    NotificationsService,
    _normalize_url,
    canonicalize_youtube_channel_url,
)
from src.server.notifications_store import NotificationsStore

NOW = datetime(2026, 12, 26, 18, 0, 0, tzinfo=timezone.utc)


def _make_svc(tmp_path: Path) -> NotificationsService:
    svc = NotificationsService(data_dir=tmp_path)
    svc.update_config({"creatorWatchEnabled": True, "language": "pt-BR"})
    return svc


# ── 1. Canonicalization ──────────────────────────────────────────────────────


@pytest.mark.parametrize(
    "raw_url,expected",
    [
        ("https://www.youtube.com/@D.ShadowUP", "https://youtube.com/@d.shadowup"),
        ("https://www.youtube.com/@D.ShadowUP/videos", "https://youtube.com/@d.shadowup"),
        ("https://youtube.com/@d.shadowup/videos/", "https://youtube.com/@d.shadowup"),
        ("https://m.youtube.com/@AsmonTV/shorts", "https://youtube.com/@asmontv"),
        ("https://music.youtube.com/@AsmonTV/releases?view=0&sort=dd", "https://youtube.com/@asmontv"),
        ("http://youtube.com/@NASASpaceflight/videos/", "https://youtube.com/@nasaspaceflight"),
        ("https://mobile.youtube.com/@Whataboutit/community#tab", "https://youtube.com/@whataboutit"),
        ("https://www.youtube.com/@Whataboutit/playlists?view=0", "https://youtube.com/@whataboutit"),
        ("https://www.youtube.com/@Whataboutit/streams", "https://youtube.com/@whataboutit"),
        ("https://www.youtube.com/@Whataboutit/about", "https://youtube.com/@whataboutit"),
        ("https://www.youtube.com/@Whataboutit/featured", "https://youtube.com/@whataboutit"),
        ("https://www.youtube.com/channel/UCMO_tcdzNrGeCsuSvNpE4sg", "https://youtube.com/channel/UCMO_tcdzNrGeCsuSvNpE4sg"),
        ("https://m.youtube.com/channel/UCMO_tcdzNrGeCsuSvNpE4sg/videos?sort=dd", "https://youtube.com/channel/UCMO_tcdzNrGeCsuSvNpE4sg"),
        ("https://www.youtube.com/c/SomeCreator/videos", "https://youtube.com/c/somecreator"),
        ("https://www.youtube.com/user/OldCreator/featured", "https://youtube.com/user/oldcreator"),
    ],
)
def test_canonicalize_youtube_channel_url(raw_url: str, expected: str) -> None:
    assert canonicalize_youtube_channel_url(raw_url) == expected
    assert _normalize_url(raw_url) == expected


@pytest.mark.parametrize(
    "non_channel_url",
    [
        "https://www.youtube.com/watch?v=3NFkbVk_S0Y",
        "https://www.youtube.com/playlist?list=PL1234567890",
        "https://www.youtube.com/feeds/videos.xml?channel_id=UCQeRaTukNYft1_6AZPACnog",
        "https://www.youtube.com/shorts/AbCdEfGhIjK",
    ],
)
def test_non_channel_youtube_urls_preserve_query_and_case(non_channel_url: str) -> None:
    assert canonicalize_youtube_channel_url(non_channel_url) == ""
    norm = _normalize_url(non_channel_url)
    # Query strings must NOT be stripped for non-channel URLs
    if "?" in non_channel_url:
        assert norm.split("?", 1)[1] == non_channel_url.split("?", 1)[1]
    if "/shorts/" in non_channel_url:
        assert "AbCdEfGhIjK" in norm


# ── 2. SQLite Deduplication & Consolidation ──────────────────────────────────


def test_deduplicate_zeronetts_4x_nasaspaceflight_2x_and_handle_vs_channel(tmp_path: Path) -> None:
    store = NotificationsStore(tmp_path / "notifications.sqlite3")

    # Zeronetts: 4 duplicates with distinct enabled_at, watermark, seen_items
    zeronetts_cid = "UCMO_tcdzNrGeCsuSvNpE4sg"
    store.upsert_target(
        "creator:https://www.youtube.com/@D.ShadowUP",
        kind="creator",
        url_or_id="https://www.youtube.com/@D.ShadowUP",
        display_name="Zeronetts",
        source="youtube",
        adapter="youtube_atom",
        resolved_channel_id=zeronetts_cid,
        enabled_at="2026-12-20T01:00:00+00:00",
        watermark_published_at="2026-12-17T10:00:00+00:00",
        last_checked_at="2026-12-26T17:00:00+00:00",
        last_status="ok",
    )
    store.mark_seen_batch("creator:https://www.youtube.com/@D.ShadowUP", [("vid_a", "2026-12-17T10:00:00+00:00", "videos")])

    store.upsert_target(
        "creator:https://www.youtube.com/@D.ShadowUP/videos",
        kind="creator",
        url_or_id="https://www.youtube.com/@D.ShadowUP/videos",
        display_name="Zeronetts",
        source="youtube",
        adapter="youtube_atom",
        resolved_channel_id=zeronetts_cid,
        enabled_at="2026-12-21T01:00:00+00:00",
        watermark_published_at="2026-12-18T12:00:00+00:00",
        last_checked_at="2026-12-26T17:05:00+00:00",
        last_status="ok",
    )
    store.mark_seen_batch("creator:https://www.youtube.com/@D.ShadowUP/videos", [("vid_b", "2026-12-18T12:00:00+00:00", "videos")])

    store.upsert_target(
        "creator:https://youtube.com/@d.shadowup",
        kind="creator",
        url_or_id="https://www.youtube.com/@D.ShadowUP",
        display_name="Zeronetts",
        source="youtube",
        adapter="youtube_atom",
        resolved_channel_id=zeronetts_cid,
        enabled_at="2026-12-26T17:41:00+00:00",
        watermark_published_at="2026-12-19T15:00:00+00:00",
        last_checked_at="2026-12-26T17:45:00+00:00",
        last_status="ok",
    )
    store.mark_seen_batch("creator:https://youtube.com/@d.shadowup", [("vid_c", "2026-12-19T15:00:00+00:00", "videos")])

    store.upsert_target(
        "creator:https://youtube.com/@d.shadowup/videos",
        kind="creator",
        url_or_id="https://www.youtube.com/@D.ShadowUP/videos",
        display_name="Zeronetts",
        source="youtube",
        adapter="youtube_atom",
        resolved_channel_id=zeronetts_cid,
        enabled_at="2026-12-26T17:41:52+00:00",
        watermark_published_at="2026-12-17T22:11:46+00:00",
        last_checked_at="2026-12-26T17:50:00+00:00",
        last_status="error",
        error_streak=2,
        last_error="timeout",
    )
    store.mark_seen_batch("creator:https://youtube.com/@d.shadowup/videos", [("vid_d", "2026-12-17T22:11:46+00:00", "videos")])

    # NASASpaceflight: BOTH rows have /videos (neither has canonical target_key yet!)
    nasa_cid = "UCSUu1lih2RifWkKtDOJdsBA"
    store.upsert_target(
        "creator:https://www.youtube.com/@NASASpaceflight/videos",
        kind="creator",
        url_or_id="https://www.youtube.com/@NASASpaceflight/videos",
        display_name="NASASpaceflight",
        source="youtube",
        adapter="youtube_atom",
        resolved_channel_id=nasa_cid,
        enabled_at="2026-12-22T02:00:00+00:00",
        watermark_published_at="2026-12-24T02:16:48+00:00",
        last_checked_at="2026-12-26T17:00:00+00:00",
        last_status="ok",
    )
    store.mark_seen_batch("creator:https://www.youtube.com/@NASASpaceflight/videos", [("nasa_1", None, "videos")])

    store.upsert_target(
        "creator:https://youtube.com/@nasaspaceflight/videos",
        kind="creator",
        url_or_id="https://www.youtube.com/@NASASpaceflight/videos",
        display_name="NASASpaceflight",
        source="youtube",
        adapter="youtube_atom",
        resolved_channel_id=nasa_cid,
        enabled_at="2026-12-26T17:41:52+00:00",
        watermark_published_at="2026-12-23T02:16:48+00:00",
        last_checked_at="2026-12-26T17:42:00+00:00",
        last_status="ok",
    )
    store.mark_seen_batch("creator:https://youtube.com/@nasaspaceflight/videos", [("nasa_2", None, "videos")])

    # Handle vs /channel/UC... sharing same resolved_channel_id
    asm_cid = "UCQeRaTukNYft1_6AZPACnog"
    store.upsert_target(
        "creator:https://youtube.com/@asmontv",
        kind="creator",
        url_or_id="https://www.youtube.com/@AsmonTV",
        display_name="Asmongold TV",
        source="youtube",
        adapter="youtube_atom",
        resolved_channel_id=asm_cid,
        enabled_at="2026-12-25T10:00:00+00:00",
        last_status="ok",
    )
    store.upsert_target(
        f"creator:https://youtube.com/channel/{asm_cid}",
        kind="creator",
        url_or_id=f"https://www.youtube.com/channel/{asm_cid}",
        display_name="Asmongold TV",
        source="youtube",
        adapter="youtube_atom",
        resolved_channel_id=asm_cid,
        enabled_at="2026-12-26T10:00:00+00:00",
        last_status="ok",
    )
    store.mark_seen_batch(f"creator:https://youtube.com/channel/{asm_cid}", [("asm_1", None, "videos")])

    # Dead 404 channel: 2 entries both with /videos
    store.upsert_target(
        "creator:https://www.youtube.com/@IntrusiveThoughts13/videos",
        kind="creator",
        url_or_id="https://www.youtube.com/@IntrusiveThoughts13/videos",
        display_name="IntrusiveThoughtsGames",
        source="youtube",
        adapter="youtube_atom",
        enabled_at="2026-12-26T02:17:35+00:00",
        last_checked_at="2026-12-26T17:55:00+00:00",
        error_streak=40,
        last_error="channel_lookup_http_404",
        last_status="error",
    )
    store.upsert_target(
        "creator:https://youtube.com/@intrusivethoughts13/videos",
        kind="creator",
        url_or_id="https://www.youtube.com/@IntrusiveThoughts13/videos",
        display_name="IntrusiveThoughtsGames",
        source="youtube",
        adapter="youtube_atom",
        enabled_at="2026-12-26T17:41:52+00:00",
        last_checked_at="2026-12-26T17:56:00+00:00",
        error_streak=4,
        last_error="channel_lookup_http_404",
        last_status="error",
    )

    stats = store.deduplicate_youtube_watch_targets()
    assert stats["mergedGroups"] == 4
    assert stats["removedTargets"] == 8  # 3 (Zeronetts) + 2 (NASA migrated) + 1 (Asmon) + 2 (404 migrated)
    assert stats["migratedKeys"] == 2  # NASASpaceflight + IntrusiveThoughts13

    all_targets = store.list_targets(kind="creator")
    assert len(all_targets) == 4
    by_key = {t["target_key"]: t for t in all_targets}

    # Zeronetts consolidated cleanly
    zero = by_key["creator:https://youtube.com/@d.shadowup"]
    assert zero["enabled_at"] == "2026-12-20T01:00:00+00:00"
    assert zero["watermark_published_at"] == "2026-12-19T15:00:00+00:00"
    assert zero["last_status"] == "ok"
    assert zero["error_streak"] == 0
    assert zero["last_error"] == ""
    assert store.get_seen_ids(zero["target_key"]) == {"vid_a", "vid_b", "vid_c", "vid_d"}

    # NASASpaceflight migrated to canonical handle key without /videos
    nasa = by_key["creator:https://youtube.com/@nasaspaceflight"]
    assert nasa["enabled_at"] == "2026-12-22T02:00:00+00:00"
    assert nasa["watermark_published_at"] == "2026-12-24T02:16:48+00:00"
    assert store.get_seen_ids(nasa["target_key"]) == {"nasa_1", "nasa_2"}

    # Asmongold TV preferred handle form over /channel/UC...
    asm = by_key["creator:https://youtube.com/@asmontv"]
    assert asm["enabled_at"] == "2026-12-25T10:00:00+00:00"
    assert "/@asmontv" in asm["url_or_id"].lower()
    assert store.get_seen_ids(asm["target_key"]) == {"asm_1"}

    # Dead 404 channel migrated and upgraded to channel_not_found
    dead = by_key["creator:https://youtube.com/@intrusivethoughts13"]
    assert dead["error_streak"] == 40
    assert dead["last_error"] == "channel_lookup_http_404"
    assert dead["last_status"] == "channel_not_found"

    # Orphan seen_items removed
    assert store.count_seen("creator:https://www.youtube.com/@D.ShadowUP") == 0
    assert store.count_seen("creator:https://www.youtube.com/@NASASpaceflight/videos") == 0

    # Idempotent on second run
    stats2 = store.deduplicate_youtube_watch_targets()
    assert stats2 == {"mergedGroups": 0, "removedTargets": 0, "migratedKeys": 0}


@pytest.mark.asyncio
async def test_single_notification_after_dedup_and_no_re_alert_of_seen_items(tmp_path: Path) -> None:
    svc = _make_svc(tmp_path)
    cid = "UCMO_tcdzNrGeCsuSvNpE4sg"
    svc.store.upsert_target(
        "creator:https://www.youtube.com/@D.ShadowUP",
        kind="creator",
        url_or_id="https://www.youtube.com/@D.ShadowUP",
        display_name="Zeronetts",
        source="youtube",
        adapter="youtube_atom",
        resolved_channel_id=cid,
        enabled_at=(NOW - timedelta(hours=4)).isoformat(),
        last_status="ok",
    )
    svc.store.mark_seen_batch("creator:https://www.youtube.com/@D.ShadowUP", [("old_1", (NOW - timedelta(hours=2)).isoformat(), "videos")])
    svc.store.upsert_target(
        "creator:https://www.youtube.com/@D.ShadowUP/videos",
        kind="creator",
        url_or_id="https://www.youtube.com/@D.ShadowUP/videos",
        display_name="Zeronetts",
        source="youtube",
        adapter="youtube_atom",
        resolved_channel_id=cid,
        enabled_at=(NOW - timedelta(hours=2)).isoformat(),
        last_status="ok",
    )
    svc.store.mark_seen_batch("creator:https://www.youtube.com/@D.ShadowUP/videos", [("old_2", (NOW - timedelta(hours=1)).isoformat(), "videos")])

    svc.store.deduplicate_youtube_watch_targets()
    assert len(svc.store.list_targets(kind="creator")) == 1

    async def fake_fetch(_url: str) -> cwa.CreatorFetchResult:
        return cwa.CreatorFetchResult(
            items=[
                cwa.WatchedContentItem(
                    item_id="new_1",
                    title="Fresh Upload",
                    url="https://www.youtube.com/watch?v=new_1",
                    published_at=NOW - timedelta(minutes=5),
                    kind="video",
                    section="videos",
                    date_precision="exact",
                ),
                cwa.WatchedContentItem(
                    item_id="old_2",
                    title="Already Seen on Dup",
                    url="https://www.youtube.com/watch?v=old_2",
                    published_at=NOW - timedelta(minutes=30),
                    kind="video",
                    section="videos",
                    date_precision="exact",
                ),
                cwa.WatchedContentItem(
                    item_id="old_1",
                    title="Already Seen on Orig",
                    url="https://www.youtube.com/watch?v=old_1",
                    published_at=NOW - timedelta(minutes=45),
                    kind="video",
                    section="videos",
                    date_precision="exact",
                ),
            ],
            adapter="youtube_atom",
            resolved_channel_id=cid,
            tier="tier_a",
            http_status=200,
        )

    with (
        patch("src.server.notifications_pollers.load_favorite_profiles", return_value=[]),
        patch("src.server.notifications_pollers._classify_is_nsfw", return_value=False),
        patch("src.server.notifications_pollers._is_safe_mode_locked", return_value=False),
    ):
        notified = await npoll.poll_creator_watch(svc, fetcher=fake_fetch, due_only=True, now=NOW, delay_seconds=0)

    assert notified == 1
    feed = svc.get_feed(safe_mode_enabled=False)
    assert len(feed) == 1
    assert feed[0]["itemTitle"] == "Fresh Upload"


# ── 3. HTTP 404/410 Backoff & HostQuotaGovernor Isolation ────────────────────


@pytest.mark.asyncio
async def test_youtube_404_progressive_backoff_and_no_host_poisoning(tmp_path: Path) -> None:
    svc = _make_svc(tmp_path)
    gov = HostQuotaGovernor(svc.store)
    dead_url = "https://www.youtube.com/@IntrusiveThoughts13/videos"
    tk = f"creator:{_normalize_url(dead_url)}"
    svc.store.upsert_target(
        tk,
        kind="creator",
        url_or_id=dead_url,
        display_name="IntrusiveThoughtsGames",
        source="youtube",
        adapter="youtube_atom",
        tier="tier_a",
        enabled_at=(NOW - timedelta(days=1)).isoformat(),
        next_check_at=NOW.isoformat(),
    )

    resp_404 = cwa.CreatorFetchResult(
        items=[],
        adapter="youtube_atom",
        tier="tier_a",
        http_status=404,
        error_detail="channel_lookup_http_404",
    )

    with (
        patch("src.server.notifications_pollers.get_host_quota_governor", return_value=gov),
        patch("src.server.notifications_pollers.fetch_creator_recent_items", new=AsyncMock(return_value=resp_404)),
        patch("src.server.notifications_pollers._classify_is_nsfw", return_value=False),
        patch("src.server.notifications_pollers._is_safe_mode_locked", return_value=False),
    ):
        # Attempt 1 -> 1h (3600s)
        d1 = await npoll.poll_creator_watch(svc, target_key=tk, now=NOW, delay_seconds=0, return_details=True)
        assert isinstance(d1, dict) and d1["target"]["error_streak"] == 1
        assert d1["target"]["cadence_seconds"] == 3600
        assert d1["target"]["last_status"] == "error"

        # Attempt 2 -> 6h (21600s)
        d2 = await npoll.poll_creator_watch(svc, target_key=tk, now=NOW + timedelta(hours=1), delay_seconds=0, return_details=True)
        assert isinstance(d2, dict) and d2["target"]["error_streak"] == 2
        assert d2["target"]["cadence_seconds"] == 21600
        assert d2["target"]["last_status"] == "error"

        # Attempt 3 -> 24h (86400s) + channel_not_found + ok=False
        d3 = await npoll.poll_creator_watch(svc, target_key=tk, now=NOW + timedelta(hours=7), delay_seconds=0, return_details=True)
        assert isinstance(d3, dict)
        assert d3["ok"] is False
        assert d3["target"]["error_streak"] == 3
        assert d3["target"]["cadence_seconds"] == 86400
        assert d3["target"]["last_status"] == "channel_not_found"
        assert d3["target"]["last_error"] == "channel_lookup_http_404"

        # Attempt 4 -> stays at 24h (86400s)
        d4 = await npoll.poll_creator_watch(svc, target_key=tk, now=NOW + timedelta(hours=31), delay_seconds=0, return_details=True)
        assert isinstance(d4, dict) and d4["target"]["cadence_seconds"] == 86400
        assert d4["target"]["last_status"] == "channel_not_found"

    # Host circuit breaker for www.youtube.com MUST remain completely unpoisoned!
    assert gov.is_backed_off("www.youtube.com", now=NOW + timedelta(hours=31)) == (False, 0)

    # Scheduler must NOT tight-spin (15s) on overdue channel_not_found target
    sched = npoll.NotificationsScheduler(svc, "5.10.2")
    svc.store.upsert_target(tk, next_check_at=(NOW - timedelta(hours=2)).isoformat(), last_status="channel_not_found")
    assert sched._compute_creator_sleep_seconds(svc.get_config(safe_mode_enabled=False)) >= 60.0

    # Recovery: HTTP 200 clears error_streak and channel_not_found
    resp_ok = cwa.CreatorFetchResult(
        items=[
            cwa.WatchedContentItem(
                item_id="rec_1",
                title="Recovered",
                url="https://www.youtube.com/watch?v=rec_1",
                published_at=NOW + timedelta(hours=55),
                kind="video",
                section="videos",
                date_precision="exact",
            )
        ],
        adapter="youtube_atom",
        resolved_channel_id="UC_RECOVERED_12345678901",
        tier="tier_a",
        http_status=200,
    )
    with (
        patch("src.server.notifications_pollers.get_host_quota_governor", return_value=gov),
        patch("src.server.notifications_pollers.fetch_creator_recent_items", new=AsyncMock(return_value=resp_ok)),
        patch("src.server.notifications_pollers._classify_is_nsfw", return_value=False),
        patch("src.server.notifications_pollers._is_safe_mode_locked", return_value=False),
    ):
        d_rec = await npoll.poll_creator_watch(svc, target_key=tk, now=NOW + timedelta(hours=55), delay_seconds=0, return_details=True)
        assert isinstance(d_rec, dict)
        assert d_rec["ok"] is True
        assert d_rec["target"]["error_streak"] == 0
        assert d_rec["target"]["last_error"] == ""
        assert d_rec["target"]["last_status"] in ("ok", "seeded")


# ── 4. Prevention in sync_watch_targets_from_favorites & poll_creator_watch ──


def test_sync_favorites_prevents_duplicates_for_tabs_and_channel_id(tmp_path: Path) -> None:
    svc = _make_svc(tmp_path)
    cid = "UCQeRaTukNYft1_6AZPACnog"
    svc.store.upsert_target(
        "creator:https://youtube.com/@asmontv",
        kind="creator",
        url_or_id="https://www.youtube.com/@AsmonTV",
        display_name="Asmongold TV",
        source="youtube",
        adapter="youtube_atom",
        resolved_channel_id=cid,
        last_status="ok",
    )

    favs = [
        {"name": "Asmongold TV", "url": "https://www.youtube.com/@AsmonTV/videos", "source": "youtube"},
        {"name": "Asmongold TV", "url": f"https://www.youtube.com/channel/{cid}/shorts", "source": "youtube"},
        {"name": "Asmongold TV", "url": "https://m.youtube.com/@asmontv", "source": "youtube"},
    ]
    with (
        patch("src.server.notifications_pollers.load_favorite_profiles", return_value=favs),
        patch("src.server.notifications_pollers._classify_is_nsfw", return_value=False),
    ):
        npoll.sync_watch_targets_from_favorites(svc)

    targets = svc.store.list_targets(kind="creator")
    assert len(targets) == 1
    assert targets[0]["target_key"] == "creator:https://youtube.com/@asmontv"


@pytest.mark.asyncio
async def test_poll_creator_watch_dedups_work_items_on_check_now(tmp_path: Path) -> None:
    svc = _make_svc(tmp_path)
    cid = "UCQeRaTukNYft1_6AZPACnog"
    svc.store.upsert_target(
        "creator:https://youtube.com/@asmontv",
        kind="creator",
        url_or_id="https://www.youtube.com/@AsmonTV",
        display_name="Asmongold TV",
        source="youtube",
        adapter="youtube_atom",
        resolved_channel_id=cid,
        last_status="ok",
    )

    favs = [
        {"name": "Asmongold TV", "url": "https://www.youtube.com/@AsmonTV", "source": "youtube"},
        {"name": "Asmongold TV", "url": "https://m.youtube.com/@asmontv/videos", "source": "youtube"},
        {"name": "Asmongold TV", "url": f"https://www.youtube.com/channel/{cid}", "source": "youtube"},
    ]
    calls: list[str] = []

    async def counting_fetcher(url: str) -> cwa.CreatorFetchResult:
        calls.append(url)
        return cwa.CreatorFetchResult(items=[], adapter="youtube_atom", tier="tier_a", http_status=200)

    with (
        patch("src.server.notifications_pollers.load_favorite_profiles", return_value=favs),
        patch("src.server.notifications_pollers._classify_is_nsfw", return_value=False),
        patch("src.server.notifications_pollers._is_safe_mode_locked", return_value=False),
    ):
        await npoll.poll_creator_watch(svc, fetcher=counting_fetcher, due_only=False, now=NOW, delay_seconds=0)

    assert len(calls) == 1


@pytest.mark.asyncio
async def test_youtube_channel_id_cache_uses_canonical_key() -> None:
    cwa._YOUTUBE_CHANNEL_ID_CACHE.clear()
    cid = "UCQeRaTukNYft1_6AZPACnog"
    mock_get = AsyncMock(
        return_value=httpx.Response(
            200,
            text=f'<link rel="canonical" href="https://www.youtube.com/channel/{cid}">',
        )
    )
    with patch.object(cwa, "_conditional_get", new=mock_get):
        cid1, st1, _ = await cwa._resolve_youtube_channel_id_with_status("https://www.youtube.com/@AsmonTV/videos")
        cid2, st2, _ = await cwa._resolve_youtube_channel_id_with_status("https://m.youtube.com/@asmontv/shorts")
    assert cid1 == cid and st1 == 200
    assert cid2 == cid and st2 == 200
    assert mock_get.await_count == 1
    cwa._YOUTUBE_CHANNEL_ID_CACHE.clear()


# ── 5. Regression tests for Critical Auditor findings ────────────────────────


def test_mobile_youtube_detected_as_youtube_atom() -> None:
    assert cwa.detect_creator_adapter("https://mobile.youtube.com/@AsmonTV/videos") == "youtube_atom"


def test_sync_favorites_preserves_canonical_url_or_id_and_mute(tmp_path: Path) -> None:
    svc = _make_svc(tmp_path)
    cid = "UCQeRaTukNYft1_6AZPACnog"
    svc.store.upsert_target(
        "creator:https://youtube.com/@asmontv",
        kind="creator",
        url_or_id="https://www.youtube.com/@AsmonTV",
        display_name="Asmongold TV",
        source="youtube",
        adapter="youtube_atom",
        resolved_channel_id=cid,
        last_status="ok",
    )
    svc.toggle_creator_muted("https://www.youtube.com/@AsmonTV", True)

    favs = [
        {"name": "Asmongold TV", "url": f"https://www.youtube.com/channel/{cid}/shorts", "source": "youtube"},
    ]
    with (
        patch("src.server.notifications_pollers.load_favorite_profiles", return_value=favs),
        patch("src.server.notifications_pollers._classify_is_nsfw", return_value=False),
    ):
        npoll.sync_watch_targets_from_favorites(svc)

    row = svc.store.get_target("creator:https://youtube.com/@asmontv")
    assert row is not None
    # url_or_id MUST remain the clean handle URL so mutedCreators still matches!
    assert "/@asmontv" in row["url_or_id"].lower()
    assert _normalize_url(row["url_or_id"]) in svc.get_config(safe_mode_enabled=False)["mutedCreators"]


def test_on_favorite_changed_matches_by_resolved_channel_id(tmp_path: Path) -> None:
    svc = _make_svc(tmp_path)
    cid = "UCQeRaTukNYft1_6AZPACnog"
    svc.store.upsert_target(
        "creator:https://youtube.com/@asmontv",
        kind="creator",
        url_or_id="https://www.youtube.com/@AsmonTV",
        display_name="Asmongold TV",
        source="youtube",
        adapter="youtube_atom",
        resolved_channel_id=cid,
        last_status="ok",
    )

    # Re-favoriting via /channel/UC... must NOT create a second target or overwrite handle url_or_id
    svc.on_favorite_changed(
        f"https://www.youtube.com/channel/{cid}",
        True,
        profile_data={"name": "Asmongold TV", "source": "youtube"},
    )
    targets = svc.store.list_targets(kind="creator")
    assert len(targets) == 1
    assert targets[0]["target_key"] == "creator:https://youtube.com/@asmontv"
    assert "/@asmontv" in targets[0]["url_or_id"].lower()

    # Unfavoriting via /channel/UC... must delete the existing /@handle target
    res = svc.on_favorite_changed(f"https://www.youtube.com/channel/{cid}", False)
    assert res["action"] == "deleted"
    assert svc.store.list_targets(kind="creator") == []


def test_dedup_migrates_watch_events_and_normalizes_dead_404_cadence(tmp_path: Path) -> None:
    store = NotificationsStore(tmp_path / "notifications.sqlite3")
    old_k1 = "creator:https://www.youtube.com/@IntrusiveThoughts13/videos"
    old_k2 = "creator:https://youtube.com/@intrusivethoughts13/videos"
    store.upsert_target(
        old_k1,
        kind="creator",
        url_or_id="https://www.youtube.com/@IntrusiveThoughts13/videos",
        display_name="IntrusiveThoughtsGames",
        source="youtube",
        adapter="youtube_atom",
        last_checked_at="2026-12-26T17:00:00+00:00",
        next_check_at="2026-12-26T17:02:00+00:00",
        cadence_seconds=142,
        error_streak=40,
        last_error="channel_lookup_http_404",
        last_status="error",
    )
    store.upsert_target(
        old_k2,
        kind="creator",
        url_or_id="https://www.youtube.com/@IntrusiveThoughts13/videos",
        display_name="IntrusiveThoughtsGames",
        source="youtube",
        adapter="youtube_atom",
        last_checked_at="2026-12-26T17:05:00+00:00",
        next_check_at="2026-12-26T17:07:00+00:00",
        cadence_seconds=142,
        error_streak=4,
        last_error="channel_lookup_http_404",
        last_status="error",
    )
    store.record_watch_event(
        target_key=old_k1,
        provider="youtube",
        adapter="youtube_atom",
        event_type="poll_err",
        http_status=404,
        detail="channel_lookup_http_404",
    )
    store.record_watch_event(
        target_key=old_k2,
        provider="youtube",
        adapter="youtube_atom",
        event_type="poll_err",
        http_status=404,
        detail="channel_lookup_http_404",
    )

    store.deduplicate_youtube_watch_targets()
    survivor = store.get_target("creator:https://youtube.com/@intrusivethoughts13")
    assert survivor is not None
    assert survivor["last_status"] == "channel_not_found"
    assert survivor["cadence_seconds"] >= 86400
    assert survivor["next_check_at"] >= "2026-12-27T17:05:00+00:00"

    events = store.list_watch_events(target_key="creator:https://youtube.com/@intrusivethoughts13", limit=10)
    assert len(events) == 2
    assert store.list_watch_events(target_key=old_k1, limit=10) == []


@pytest.mark.asyncio
async def test_pre_eval_dedup_prevents_duplicate_alert_and_resurrection(tmp_path: Path) -> None:
    svc = _make_svc(tmp_path)
    cid = "UCMO_tcdzNrGeCsuSvNpE4sg"
    handle_url = "https://www.youtube.com/@D.ShadowUP"
    channel_url = f"https://www.youtube.com/channel/{cid}"

    # Row A: @handle, NOT yet resolved, 0 seen
    svc.store.upsert_target(
        "creator:https://youtube.com/@d.shadowup",
        kind="creator",
        url_or_id=handle_url,
        display_name="Zeronetts",
        source="youtube",
        adapter="youtube_atom",
        resolved_channel_id="",
        enabled_at=(NOW - timedelta(hours=3)).isoformat(),
        last_status="pending",
    )
    # Row B: /channel/UC..., ALREADY resolved with seen item vid_seen
    svc.store.upsert_target(
        f"creator:https://youtube.com/channel/{cid}",
        kind="creator",
        url_or_id=channel_url,
        display_name="Zeronetts",
        source="youtube",
        adapter="youtube_atom",
        resolved_channel_id=cid,
        enabled_at=(NOW - timedelta(hours=2)).isoformat(),
        last_status="ok",
    )
    svc.store.mark_seen_batch(f"creator:https://youtube.com/channel/{cid}", [("vid_seen", (NOW - timedelta(hours=1)).isoformat(), "videos")])

    favs = [
        {"name": "Zeronetts", "url": handle_url, "source": "youtube"},
        {"name": "Zeronetts", "url": channel_url, "source": "youtube"},
    ]

    async def fake_fetch(_url: str) -> cwa.CreatorFetchResult:
        return cwa.CreatorFetchResult(
            items=[
                cwa.WatchedContentItem(
                    item_id="vid_seen",
                    title="Already Seen On Channel Row",
                    url="https://www.youtube.com/watch?v=vid_seen",
                    published_at=NOW - timedelta(minutes=15),
                    kind="video",
                    section="videos",
                    date_precision="exact",
                )
            ],
            adapter="youtube_atom",
            resolved_channel_id=cid,
            tier="tier_a",
            http_status=200,
        )

    with (
        patch("src.server.notifications_pollers.load_favorite_profiles", return_value=favs),
        patch("src.server.notifications_pollers._classify_is_nsfw", return_value=False),
        patch("src.server.notifications_pollers._is_safe_mode_locked", return_value=False),
    ):
        notified = await npoll.poll_creator_watch(svc, fetcher=fake_fetch, due_only=False, now=NOW, delay_seconds=0)

    assert notified == 0
    targets = svc.store.list_targets(kind="creator")
    assert len(targets) == 1
    assert targets[0]["target_key"] == "creator:https://youtube.com/@d.shadowup"
    assert svc.store.has_seen(targets[0]["target_key"], "vid_seen", section="videos")


@pytest.mark.asyncio
async def test_consecutive_404_required_and_410_isolated(tmp_path: Path) -> None:
    svc = _make_svc(tmp_path)
    gov = HostQuotaGovernor(svc.store)
    url = "https://www.youtube.com/@FlakyThenGone"
    tk = f"creator:{_normalize_url(url)}"
    svc.store.upsert_target(
        tk,
        kind="creator",
        url_or_id=url,
        display_name="Flaky",
        source="youtube",
        adapter="youtube_atom",
        tier="tier_a",
        enabled_at=(NOW - timedelta(days=1)).isoformat(),
        error_streak=2,
        last_error="HTTP 503",
        last_status="error",
    )

    resp_410 = cwa.CreatorFetchResult(
        items=[],
        adapter="youtube_atom",
        tier="tier_a",
        http_status=410,
        error_detail="channel_lookup_http_410",
    )
    with (
        patch("src.server.notifications_pollers.get_host_quota_governor", return_value=gov),
        patch("src.server.notifications_pollers.fetch_creator_recent_items", new=AsyncMock(return_value=resp_410)),
        patch("src.server.notifications_pollers._classify_is_nsfw", return_value=False),
        patch("src.server.notifications_pollers._is_safe_mode_locked", return_value=False),
    ):
        d1 = await npoll.poll_creator_watch(svc, target_key=tk, now=NOW, delay_seconds=0, return_details=True)
        assert isinstance(d1, dict)
        # First 410 after 2x 503 MUST start at streak=1, 1h backoff, NOT channel_not_found
        assert d1["target"]["error_streak"] == 1
        assert d1["target"]["cadence_seconds"] == 3600
        assert d1["target"]["last_status"] == "error"
        assert d1["target"]["last_error"] == "channel_lookup_http_410"

    assert gov.is_backed_off("www.youtube.com", now=NOW) == (False, 0)

