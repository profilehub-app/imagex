"""Unit tests for the 4-layer change detection engine (`watch_change_detector.py`)."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from src.server.creator_watch_adapters import WatchedContentItem
from src.server.watch_change_detector import evaluate_target_changes


NOW = datetime(2026, 12, 25, 18, 0, 0, tzinfo=timezone.utc)


def _item(
    item_id: str,
    *,
    kind: str = "video",
    section: str = "",
    published_at: datetime | None = None,
    date_precision: str = "unknown",
    numeric_id: int | None = None,
    is_pinned: bool = False,
) -> WatchedContentItem:
    return WatchedContentItem(
        item_id=item_id,
        title=f"Item {item_id}",
        url=f"https://example.com/{kind}/{item_id}",
        published_at=published_at,
        kind=kind,
        section=section,
        date_precision=date_precision,
        numeric_id=numeric_id,
        is_pinned=is_pinned,
    )


def test_first_scan_seeds_baseline_silently_and_excludes_pinned_from_anchors():
    items = [
        _item("pin-1", section="videos", is_pinned=True),
        _item("v-10", section="videos", published_at=NOW - timedelta(hours=2), date_precision="exact"),
        _item("v-9", section="videos", published_at=NOW - timedelta(days=5), date_precision="exact"),
        _item("v-8", section="videos", published_at=NOW - timedelta(days=10), date_precision="exact"),
    ]
    report = evaluate_target_changes(items, seen_ids_by_section={}, now=NOW)

    assert report.is_first_scan is True
    assert report.fresh_items == []
    assert report.needs_fast_recheck is False
    assert report.updated_head_anchors["videos"] == ["v-10", "v-9", "v-8"]
    assert "pin-1" not in report.updated_head_anchors["videos"]
    marked_ids = {row[0] for row in report.items_to_mark_seen}
    assert marked_ids == {"pin-1", "v-10", "v-9", "v-8"}


def test_layer1_temporal_proof_exact_day_backfill_and_approx_relative():
    baseline_seen = {"videos": {"v-old-1", "v-old-2"}}
    prev_anchors = {"videos": ["v-old-1", "v-old-2"]}
    items = [
        # Exact timestamp within 24h -> confirmed via Layer 1
        _item("v-exact-ok", section="videos", published_at=NOW - timedelta(hours=23), date_precision="exact"),
        # Exact timestamp older than 24h -> rejected permanently
        _item("v-exact-stale", section="videos", published_at=NOW - timedelta(hours=25), date_precision="exact"),
        # Day precision within 48h -> confirmed via Layer 1
        _item("v-day-ok", section="videos", published_at=NOW - timedelta(hours=40), date_precision="day"),
        # Day precision older than 48h -> rejected permanently
        _item("v-day-stale", section="videos", published_at=NOW - timedelta(hours=49), date_precision="day"),
        # Existing seen anchor
        _item("v-old-1", section="videos", published_at=NOW - timedelta(days=10), date_precision="exact"),
        _item("v-old-2", section="videos", published_at=NOW - timedelta(days=20), date_precision="exact"),
        # approx_relative BELOW seen items -> must NOT trigger Layer 1 or Layer 3
        _item("v-approx-below", section="videos", published_at=NOW - timedelta(minutes=30), date_precision="approx_relative"),
    ]
    report = evaluate_target_changes(
        items,
        seen_ids_by_section=baseline_seen,
        previous_head_anchors=prev_anchors,
        section_orders={"videos": "verified_latest"},
        now=NOW,
    )

    assert report.is_first_scan is False
    fresh_ids = [it.item_id for it in report.fresh_items]
    assert fresh_ids == ["v-exact-ok", "v-day-ok"]
    reasons = report.section_reports["videos"].reasons
    assert reasons["v-exact-ok"] == "layer1_temporal"
    assert reasons["v-day-ok"] == "layer1_temporal"
    assert "v-approx-below" not in reasons
    assert "v-exact-stale" not in reasons
    assert "v-day-stale" not in reasons


def test_layer1_approx_relative_never_triggers_layer1_on_non_chronological():
    items = [
        _item("v-approx", section="videos", published_at=NOW - timedelta(minutes=5), date_precision="approx_relative"),
        _item("v-seen-1", section="videos"),
        _item("v-seen-2", section="videos"),
    ]
    report = evaluate_target_changes(
        items,
        seen_ids_by_section={"videos": {"v-seen-1", "v-seen-2"}},
        previous_head_anchors={"videos": ["v-seen-1", "v-seen-2"]},
        section_orders={"videos": "non_chronological"},
        now=NOW,
    )
    assert report.fresh_items == []
    assert report.section_reports["videos"].reasons == {}


def test_layer2_monotonic_numeric_id_proof_forum_and_x_snowflake():
    # Forum post_id (undated)
    forum_items = [
        _item("post-105", kind="forum_post", section="replies", published_at=None, numeric_id=105),
        _item("post-102", kind="forum_post", section="replies", published_at=None, numeric_id=102),
        _item("post-101", kind="forum_post", section="replies", published_at=None, numeric_id=101),
    ]
    r_forum = evaluate_target_changes(
        forum_items,
        seen_ids_by_section={"replies": {"post-102", "post-101"}},
        previous_head_anchors={"replies": ["post-102", "post-101"]},
        previous_max_numeric_id={"replies": 102},
        section_orders={"replies": "non_chronological"},  # Proves Layer 2 works independently of Layer 3
        now=NOW,
    )
    assert [it.item_id for it in r_forum.fresh_items] == ["post-105"]
    assert r_forum.section_reports["replies"].reasons["post-105"] == "layer2_monotonic_id"
    assert r_forum.updated_max_numeric_id["replies"] == 105

    # Forum thread_id (undated) — older bumped thread below max_numeric_id does NOT alert
    thread_items = [
        _item("thread-50", kind="forum_thread", section="threads", published_at=None, numeric_id=50),
        _item("thread-205", kind="forum_thread", section="threads", published_at=None, numeric_id=205),
        _item("thread-200", kind="forum_thread", section="threads", published_at=None, numeric_id=200),
        _item("thread-199", kind="forum_thread", section="threads", published_at=None, numeric_id=199),
    ]
    r_threads = evaluate_target_changes(
        thread_items,
        seen_ids_by_section={"threads": {"thread-200", "thread-199"}},
        previous_head_anchors={"threads": ["thread-200", "thread-199"]},
        previous_max_numeric_id={"threads": 200},
        section_orders={"threads": "unverified_top"},
        now=NOW,
    )
    assert [it.item_id for it in r_threads.fresh_items] == ["thread-205"]
    assert r_threads.section_reports["threads"].reasons["thread-205"] == "layer2_monotonic_id"
    assert r_threads.updated_max_numeric_id["threads"] == 205

    # 64-bit X Snowflake IDs (undated)
    sf_base = 1871000000000000000
    sf_new = sf_base + 50_000_000_000
    r_x = evaluate_target_changes(
        [
            _item(str(sf_new), kind="post", section="posts", published_at=None, numeric_id=sf_new),
            _item(str(sf_base), kind="post", section="posts", published_at=None, numeric_id=sf_base),
        ],
        seen_ids_by_section={"posts": {str(sf_base)}},
        previous_head_anchors={"posts": [str(sf_base)]},
        previous_max_numeric_id={"posts": sf_base},
        section_orders={"posts": "non_chronological"},
        now=NOW,
    )
    assert [it.item_id for it in r_x.fresh_items] == [str(sf_new)]
    assert r_x.section_reports["posts"].reasons[str(sf_new)] == "layer2_monotonic_id"
    assert r_x.updated_max_numeric_id["posts"] == sf_new


def test_layer3_verified_latest_confirms_on_scan1_above_anchors():
    items = [
        _item("alb-new", kind="album", section="albums"),
        _item("alb-3", kind="album", section="albums"),
        _item("alb-2", kind="album", section="albums"),
        _item("alb-1", kind="album", section="albums"),
    ]
    report = evaluate_target_changes(
        items,
        seen_ids_by_section={"albums": {"alb-3", "alb-2", "alb-1"}},
        previous_head_anchors={"albums": ["alb-3", "alb-2", "alb-1"]},
        section_orders={"albums": "verified_latest"},
        now=NOW,
    )
    assert [it.item_id for it in report.fresh_items] == ["alb-new"]
    assert report.section_reports["albums"].reasons["alb-new"] == "layer3_verified_head_diff"
    assert report.needs_fast_recheck is False
    assert report.updated_head_anchors["albums"][0] == "alb-new"


def test_layer3_unverified_top_two_scan_confirmation():
    items = [
        _item("alb-cand", kind="album", section="albums"),
        _item("alb-3", kind="album", section="albums"),
        _item("alb-2", kind="album", section="albums"),
        _item("alb-1", kind="album", section="albums"),
    ]
    seen = {"albums": {"alb-3", "alb-2", "alb-1"}}
    anchors = {"albums": ["alb-3", "alb-2", "alb-1"]}

    # Scan 1: stages candidate as pending, does NOT alert or mark seen
    scan1 = evaluate_target_changes(
        items,
        seen_ids_by_section=seen,
        previous_head_anchors=anchors,
        section_orders={"albums": "unverified_top"},
        now=NOW,
    )
    assert scan1.fresh_items == []
    assert scan1.needs_fast_recheck is True
    assert "alb-cand" in scan1.updated_pending_candidates["albums"]
    assert "alb-cand" not in scan1.updated_head_anchors["albums"]
    marked1 = {row[0] for row in scan1.items_to_mark_seen}
    assert "alb-cand" not in marked1

    # Scan 2: candidate still present above surviving anchors -> confirmed!
    scan2 = evaluate_target_changes(
        items,
        seen_ids_by_section=seen,
        previous_head_anchors=scan1.updated_head_anchors,
        previous_pending_candidates=scan1.updated_pending_candidates,
        section_orders={"albums": "unverified_top"},
        now=NOW + timedelta(seconds=75),
    )
    assert [it.item_id for it in scan2.fresh_items] == ["alb-cand"]
    assert scan2.section_reports["albums"].reasons["alb-cand"] == "layer3_two_scan_confirmed"
    assert scan2.needs_fast_recheck is False
    assert scan2.updated_pending_candidates["albums"] == {}
    assert scan2.updated_head_anchors["albums"][0] == "alb-cand"


def test_layer3_deletion_shift_below_anchors_never_alerts():
    # Previous top: [a1, a2, a3]. a41 rolled onto page 1 BELOW surviving anchors after an older deletion.
    items = [
        _item("a1", kind="album", section="albums"),
        _item("a2", kind="album", section="albums"),
        _item("a3", kind="album", section="albums"),
        _item("a41", kind="album", section="albums"),
    ]
    report = evaluate_target_changes(
        items,
        seen_ids_by_section={"albums": {"a1", "a2", "a3"}},
        previous_head_anchors={"albums": ["a1", "a2", "a3"]},
        section_orders={"albums": "verified_latest"},
        now=NOW,
    )
    assert report.fresh_items == []
    assert report.needs_fast_recheck is False
    assert "a41" in {row[0] for row in report.items_to_mark_seen}


def test_pinned_items_never_alert_and_never_become_anchors():
    items = [
        _item("pin-new", kind="album", section="albums", is_pinned=True),
        _item("a1", kind="album", section="albums"),
        _item("a2", kind="album", section="albums"),
    ]
    report = evaluate_target_changes(
        items,
        seen_ids_by_section={"albums": {"a1", "a2"}},
        previous_head_anchors={"albums": ["a1", "a2"]},
        section_orders={"albums": "verified_latest"},
        now=NOW,
    )
    assert report.fresh_items == []
    assert "pin-new" not in report.updated_head_anchors["albums"]
    assert "pin-new" in {row[0] for row in report.items_to_mark_seen}


def test_layer4_drift_guard_holds_alerts_and_reanchors_on_consistent_repeat():
    old_seen = {f"old-{i}" for i in range(10)}
    old_anchors = ["old-0", "old-1", "old-2", "old-3", "old-4"]
    redesigned_items = [_item(f"new-{i}", kind="album", section="albums") for i in range(8)]

    # Scan 1: >60% unseen & 0 surviving anchors & no Layer 1/2 proof -> drift_guard holds alerts
    scan1 = evaluate_target_changes(
        redesigned_items,
        seen_ids_by_section={"albums": old_seen},
        section_seen_counts={"albums": len(old_seen)},
        previous_head_anchors={"albums": old_anchors},
        section_orders={"albums": "verified_latest"},
        now=NOW,
    )
    assert scan1.drift_guard_triggered is True
    assert scan1.section_reports["albums"].drift_guard_triggered is True
    assert scan1.fresh_items == []
    # Anchors stay untouched during hold
    assert scan1.updated_head_anchors["albums"] == old_anchors
    assert any(k.startswith("__drift__:") for k in scan1.updated_pending_candidates["albums"])
    assert scan1.items_to_mark_seen == []

    # Scan 2: consistent repeat -> silently re-anchors with 0 alerts
    scan2 = evaluate_target_changes(
        redesigned_items,
        seen_ids_by_section={"albums": old_seen},
        section_seen_counts={"albums": len(old_seen)},
        previous_head_anchors=scan1.updated_head_anchors,
        previous_pending_candidates=scan1.updated_pending_candidates,
        section_orders={"albums": "verified_latest"},
        now=NOW + timedelta(minutes=5),
    )
    assert scan2.drift_guard_triggered is True
    assert scan2.fresh_items == []
    assert scan2.updated_pending_candidates["albums"] == {}
    assert scan2.updated_head_anchors["albums"] == ["new-0", "new-1", "new-2", "new-3", "new-4"]
    assert {row[0] for row in scan2.items_to_mark_seen} == {f"new-{i}" for i in range(8)}


def test_multi_section_isolation_old_videos_never_suppress_new_undated_album():
    # Videos already have seen items & anchors (all old). Albums section gets a brand-new undated album.
    items = [
        _item("vid-1", kind="video", section="videos", published_at=NOW - timedelta(days=30), date_precision="exact"),
        _item("vid-2", kind="video", section="videos", published_at=NOW - timedelta(days=40), date_precision="exact"),
        _item("alb-brand-new", kind="album", section="albums"),
        _item("alb-2", kind="album", section="albums"),
        _item("alb-1", kind="album", section="albums"),
    ]
    report = evaluate_target_changes(
        items,
        seen_ids_by_section={
            "videos": {"vid-1", "vid-2"},
            "albums": {"alb-2", "alb-1"},
        },
        previous_head_anchors={
            "videos": ["vid-1", "vid-2"],
            "albums": ["alb-2", "alb-1"],
        },
        section_orders={"videos": "verified_latest", "albums": "verified_latest"},
        now=NOW,
    )
    assert report.is_first_scan is False
    assert [it.item_id for it in report.fresh_items] == ["alb-brand-new"]
    assert report.section_reports["videos"].confirmed_new == []
    assert report.section_reports["albums"].reasons["alb-brand-new"] == "layer3_verified_head_diff"
