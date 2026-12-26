"""Comprehensive regression tests for Notification Engine v5 audit fixes."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import inspect
import json
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
import httpx
import pytest

from src.core.runtime_paths import get_app_base_dir
from src.server import creator_watch_adapters as cwa
from src.server import notifications_pollers as npoll
from src.server import notifications_router as nrouter
from src.server import profile_favorites_service as pfav
from src.server import profile_hub_workers as phw
from src.server import push_dispatchers as pdisp
from src.server import x_watch_adapter as xwa
from src.server.host_quota_governor import HostQuotaGovernor
from src.server.music_library import MusicLibrary
from src.server.music_notifications_poller import poll_music_watches
from src.server.notifications_service import NotificationsService, _normalize_url
from src.server.notifications_store import NotificationsStore
from src.server.watch_change_detector import evaluate_target_changes

NOW = datetime(2026, 12, 26, 18, 0, 0, tzinfo=timezone.utc)


def _make_svc(tmp_path: Path) -> NotificationsService:
    svc = NotificationsService(data_dir=tmp_path)
    svc.update_config({"creatorWatchEnabled": True, "language": "en-US"})
    return svc


# ── 1. watch_change_detector.py ──────────────────────────────────────────────


def test_snowflake_64bit_large_jump_vs_sequential_cap():
    # X Snowflakes advance by ~10^15 per day; > 40m gap (say 90 days ~ 3.2e16) must pass Layer 2
    base_sf = 1900000000000000000
    jump_sf = base_sf + 32_000_000_000_000_000
    item = cwa.WatchedContentItem(
        item_id=str(jump_sf),
        title="Fresh X post",
        url=f"https://x.com/alice/status/{jump_sf}",
        published_at=None,
        kind="post",
        section="posts",
        numeric_id=jump_sf,
    )
    rep = evaluate_target_changes(
        [item],
        seen_ids_by_section={"posts": {str(base_sf)}},
        section_seen_counts={"posts": 5},
        previous_head_anchors={"posts": [str(base_sf)]},
        previous_max_numeric_id={"posts": base_sf},
        now=NOW,
    )
    assert [it.item_id for it in rep.fresh_items] == [str(jump_sf)]
    assert rep.section_reports["posts"].reasons[str(jump_sf)] == "layer2_monotonic_id"

    # Sequential ID jump > 10_000_000 must NOT pass Layer 2
    seq_base = 500
    seq_wild = 500 + 20_000_000
    wild_item = cwa.WatchedContentItem(
        item_id=f"thread-{seq_wild}",
        title="Wild ID",
        url="https://forum.example/threads/wild",
        published_at=None,
        kind="forum_thread",
        section="threads",
        numeric_id=seq_wild,
    )
    rep_seq = evaluate_target_changes(
        [wild_item],
        seen_ids_by_section={"threads": {"thread-500"}},
        section_seen_counts={"threads": 5},
        previous_head_anchors={"threads": ["thread-500"]},
        previous_max_numeric_id={"threads": seq_base},
        section_orders={"threads": "non_chronological"},
        now=NOW,
    )
    assert rep_seq.fresh_items == []


def test_day_precision_same_day_upload_passes_cutoff():
    enabled_at = datetime(2026, 12, 26, 15, 0, 0, tzinfo=timezone.utc)
    same_day = datetime(2026, 12, 26, 0, 0, 0, tzinfo=timezone.utc)
    item = cwa.WatchedContentItem(
        item_id="v-same-day",
        title="Same day upload",
        url="https://site.example/v/same-day",
        published_at=same_day,
        date_precision="day",
        section="videos",
    )
    rep = evaluate_target_changes(
        [item],
        seen_ids_by_section={"videos": {"v-old"}},
        section_seen_counts={"videos": 3},
        previous_head_anchors={"videos": ["v-old"]},
        enabled_at=enabled_at,
        now=NOW,
    )
    assert [it.item_id for it in rep.fresh_items] == ["v-same-day"]


def test_unknown_precision_rejected_from_layer1_and_future_date_rejected():
    unknown_prec = cwa.WatchedContentItem(
        item_id="u1",
        title="Unknown precision",
        url="https://site.example/u1",
        published_at=NOW - timedelta(minutes=5),
        date_precision="unknown",
        section="videos",
    )
    future_item = cwa.WatchedContentItem(
        item_id="f1",
        title="Future date",
        url="https://site.example/f1",
        published_at=NOW + timedelta(days=5),
        date_precision="exact",
        section="videos",
    )
    rep = evaluate_target_changes(
        [unknown_prec, future_item],
        seen_ids_by_section={"videos": {"v-base"}},
        section_seen_counts={"videos": 3},
        previous_head_anchors={"videos": ["v-base"]},
        section_orders={"videos": "non_chronological"},
        now=NOW,
    )
    assert rep.fresh_items == []


def test_approx_relative_three_zones():
    stale_30d = cwa.WatchedContentItem(
        item_id="r-old",
        title="30 days ago",
        url="https://site.example/r-old",
        published_at=NOW - timedelta(days=30),
        date_precision="approx_relative",
        section="videos",
    )
    grey_deferred = cwa.WatchedContentItem(
        item_id="r-grey-def",
        title="5 days ago deferred",
        url="https://site.example/r-grey-def",
        published_at=NOW - timedelta(days=5),
        date_precision="approx_relative",
        section="videos",
        probe_status="deferred",
    )
    grey_neg = cwa.WatchedContentItem(
        item_id="r-grey-neg",
        title="5 days ago not found",
        url="https://site.example/r-grey-neg",
        published_at=NOW - timedelta(days=5),
        date_precision="approx_relative",
        section="videos",
        probe_status="not_found",
    )
    fresh_1h = cwa.WatchedContentItem(
        item_id="r-fresh",
        title="1 hour ago",
        url="https://site.example/r-fresh",
        published_at=NOW - timedelta(hours=1),
        date_precision="approx_relative",
        section="videos",
    )
    base = cwa.WatchedContentItem(
        item_id="v-base",
        title="Base",
        url="https://site.example/base",
        published_at=None,
        section="videos",
    )

    rep_verified = evaluate_target_changes(
        [fresh_1h, grey_deferred, grey_neg, stale_30d, base],
        seen_ids_by_section={"videos": {"v-base"}},
        section_seen_counts={"videos": 5},
        previous_head_anchors={"videos": ["v-base"]},
        section_orders={"videos": "verified_latest"},
        now=NOW,
    )
    assert [it.item_id for it in rep_verified.fresh_items] == ["r-fresh"]
    reasons = rep_verified.section_reports["videos"].reasons
    assert reasons["r-old"] == "stale_approx_relative"
    assert reasons["r-grey-def"] == "approx_relative_grey_zone_pending"
    assert reasons["r-grey-neg"] == "approx_relative_probe_negative"
    marked_ids = {row[0] for row in rep_verified.items_to_mark_seen}
    assert "r-old" in marked_ids
    assert "r-grey-neg" in marked_ids
    assert "r-grey-def" not in marked_ids

    # Under unverified_top, <=2d approx_relative must NOT pass Layer 3
    rep_unverified = evaluate_target_changes(
        [fresh_1h, base],
        seen_ids_by_section={"videos": {"v-base"}},
        section_seen_counts={"videos": 5},
        previous_head_anchors={"videos": ["v-base"]},
        section_orders={"videos": "unverified_top"},
        now=NOW,
    )
    assert rep_unverified.fresh_items == []
    assert rep_unverified.section_reports["videos"].reasons["r-fresh"] == "approx_relative_unverified_order"


def test_bumped_forum_numeric_id_lte_prev_max_rejected_before_layer3():
    bumped = cwa.WatchedContentItem(
        item_id="thread-90",
        title="Old thread bumped",
        url="https://forum.example/threads/old.90",
        published_at=None,
        kind="forum_thread",
        section="threads",
        numeric_id=90,
    )
    base = cwa.WatchedContentItem(
        item_id="thread-100",
        title="Current head",
        url="https://forum.example/threads/curr.100",
        published_at=None,
        kind="forum_thread",
        section="threads",
        numeric_id=100,
    )
    rep = evaluate_target_changes(
        [bumped, base],
        seen_ids_by_section={"threads": {"thread-100"}},
        section_seen_counts={"threads": 5},
        previous_head_anchors={"threads": ["thread-100"]},
        previous_max_numeric_id={"threads": 100},
        section_orders={"threads": "verified_latest"},
        now=NOW,
    )
    assert rep.fresh_items == []
    assert rep.section_reports["threads"].reasons["thread-90"] == "stale_numeric_id"
    assert "thread-90" in {r[0] for r in rep.items_to_mark_seen}


def test_drift_guard_not_disabled_by_single_strong_proof_item():
    strong_item = cwa.WatchedContentItem(
        item_id="new-real",
        title="Verified new",
        url="https://site.example/new-real",
        published_at=NOW - timedelta(minutes=10),
        date_precision="exact",
        section="videos",
    )
    unproved = [
        cwa.WatchedContentItem(
            item_id=f"redesign-{i}",
            title=f"Redesigned {i}",
            url=f"https://site.example/redesign-{i}",
            published_at=None,
            section="videos",
        )
        for i in range(6)
    ]
    rep = evaluate_target_changes(
        [strong_item, *unproved],
        seen_ids_by_section={"videos": {f"old-{i}" for i in range(10)}},
        section_seen_counts={"videos": 10},
        previous_head_anchors={"videos": ["old-0", "old-1", "old-2"]},
        section_orders={"videos": "verified_latest"},
        now=NOW,
    )
    assert rep.drift_guard_triggered is True
    assert [it.item_id for it in rep.fresh_items] == ["new-real"]


# ── 2. x_watch_adapter & creator_watch_adapters ──────────────────────────────


def test_x_watch_adapter_imports_social_timeline_not_service():
    src = Path(xwa.__file__).read_text(encoding="utf-8")
    assert "_social_timeline_service" not in src
    assert "from .server import _social_timeline" in src


@pytest.mark.asyncio
async def test_x_profile_syndication_is_unverified_top_and_no_fxtwitter_dead_code():
    cwa_src = Path(cwa.__file__).read_text(encoding="utf-8")
    assert "api.fxtwitter.com" not in cwa_src

    requested_urls: list[str] = []
    next_data = {
        "props": {
            "pageProps": {
                "timeline": {
                    "entries": [
                        {
                            "content": {
                                "tweet": {
                                    "id_str": "1900000000000000001",
                                    "full_text": "Hello X",
                                    "created_at": "Sat Dec 26 17:00:00 +0000 2026",
                                }
                            }
                        }
                    ]
                }
            }
        }
    }
    html_body = f'<script id="__NEXT_DATA__" type="application/json">{json.dumps(next_data)}</script>'

    def handler(req: httpx.Request) -> httpx.Response:
        requested_urls.append(str(req.url))
        if "syndication.twitter.com" in str(req.url):
            return httpx.Response(200, text=html_body)
        return httpx.Response(404)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        res = await cwa.fetch_x_profile("https://x.com/alice", x_authenticated=False, client=client, now=NOW)
    assert res.section_orders["posts"] == "unverified_top"
    assert not any("fxtwitter" in u for u in requested_urls)


@pytest.mark.asyncio
async def test_x_profile_propagates_auth_required_when_fallback_empty():
    async def fake_auth(handle: str, *, now=None):
        return [], "", True

    async def fake_get(*args, **kwargs):
        return None

    with (
        patch("src.server.x_watch_adapter.fetch_x_authenticated_profile", new=fake_auth),
        patch.object(cwa, "_conditional_get", new=fake_get),
    ):
        res = await cwa.fetch_x_profile("https://x.com/alice", x_authenticated=True, now=NOW)
    assert res.auth_required is True


def test_pinterest_rss_validates_channel_link_and_sorts_desc():
    rss_wrong_user = """<rss version="2.0"><channel>
      <link>https://www.pinterest.com/bob/</link>
      <item><title>Wrong</title><link>https://www.pinterest.com/pin/111/</link><pubDate>Sat, 26 Dec 2026 17:00:00 GMT</pubDate></item>
    </channel></rss>"""
    assert cwa.parse_pinterest_rss_xml(rss_wrong_user, expected_username="alice", now=NOW) == []

    rss_unsorted = """<rss version="2.0"><channel>
      <link>https://www.pinterest.com/alice/</link>
      <item><title>Older</title><link>https://www.pinterest.com/pin/111/</link><pubDate>Fri, 25 Dec 2026 10:00:00 GMT</pubDate></item>
      <item><title>Newer</title><link>https://www.pinterest.com/pin/222/</link><pubDate>Sat, 26 Dec 2026 17:00:00 GMT</pubDate></item>
    </channel></rss>"""
    parsed = cwa.parse_pinterest_rss_xml(rss_unsorted, expected_username="alice", now=NOW)
    assert [it.item_id for it in parsed] == ["222", "111"]


def test_pinterest_session_uses_authenticated_api():
    src = Path(cwa.__file__).read_text(encoding="utf-8")
    assert "session_mgr.get_status()" not in src
    assert "has_authenticated_session" in src
    assert "get_session_status" in src


@pytest.mark.asyncio
async def test_youtube_channel_id_ignores_browseid_and_sends_consent_cookie():
    cwa._YOUTUBE_CHANNEL_ID_CACHE.clear()
    seen_cookies: list[str] = []
    html_only_browse = '"browseId":"UC1234567890123456789012"'
    html_with_meta = (
        '<meta itemprop="channelId" content="UCabcdefghijklmnopqrstuv">'
        + (" " * 700_000)
    )

    def handler_bad(req: httpx.Request) -> httpx.Response:
        seen_cookies.append(req.headers.get("cookie", ""))
        return httpx.Response(200, text=html_only_browse)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler_bad)) as client:
        assert await cwa.resolve_youtube_channel_id("https://www.youtube.com/@badchan", client=client) == ""
    assert any("SOCS=" in c and "CONSENT=" in c for c in seen_cookies)

    def handler_good(req: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text=html_with_meta)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler_good)) as client:
        assert (
            await cwa.resolve_youtube_channel_id("https://www.youtube.com/@goodchan", client=client)
            == "UCabcdefghijklmnopqrstuv"
        )


def test_manifest_shorts_before_gifs_dedup_and_relative_regex():
    manifest = {
        "canonical_shorts": [
            {"id": "s1", "title": "Short One", "originalUrl": "https://site.example/s/1", "timeAgo": "yesterday"}
        ],
        "canonical_gifs": [
            {"id": "s1-dup", "title": "Dup Short", "originalUrl": "https://site.example/s/1", "timeAgo": "yesterday"},
            {"id": "g1", "title": "Real Gif", "originalUrl": "https://site.example/g/1", "timeAgo": "agora"},
        ],
    }
    items = cwa.extract_watched_items_from_manifest(manifest, base_url="https://site.example", now=NOW)
    assert [it.item_id for it in items] == ["s1", "g1"]
    assert items[0].kind == "short"
    assert items[0].date_precision == "approx_relative"
    assert items[1].date_precision == "approx_relative"


def test_forum_vbulletin_selector_showthread_and_rss_id_unification():
    vb_html = """
    <div id="post_message_999"><div class="content">Noise</div></div>
    <div id="post_thanks_999"><div class="content">Thanks</div></div>
    <li id="post_12345" class="postbitlegacy"><a class="username">Alice</a><div class="postcontent">Real post</div></li>
    """
    posts = cwa.parse_forum_thread_posts_html(vb_html, "https://viper.example/showthread.php?t=77", now=NOW)
    assert [p.item_id for p in posts] == ["post_12345"]
    assert cwa._build_forum_page_url("https://viper.example/showthread.php?t=77", 3, is_xf=False) == (
        "https://viper.example/showthread.php?t=77&page=3"
    )

    rss_xml = """<rss version="2.0"><channel><item>
      <title>New thread</title>
      <link>https://viper.example/threads/sample.4321/</link>
      <guid>guid-4321</guid>
      <pubDate>Sat, 26 Dec 2026 17:00:00 GMT</pubDate>
    </item></channel></rss>"""
    rss_items = cwa.parse_forum_rss_xml(rss_xml, now=NOW)
    assert [it.item_id for it in rss_items] == ["thread-4321"]

    dt_mdy = cwa.parse_published_at("03-07-2026 12:30", now=NOW, date_order="mdy")
    dt_dmy = cwa.parse_published_at("03-07-2026 12:30", now=NOW, date_order="dmy")
    assert dt_mdy is not None and dt_mdy.month == 3 and dt_mdy.day == 7
    assert dt_dmy is not None and dt_dmy.day == 3 and dt_dmy.month == 7


def test_imgur_skips_mp4_thumb_and_separates_favorites():
    payload = {
        "data": [
            {"id": "vid1", "title": "Clip", "link": "https://i.imgur.com/abc.mp4", "datetime": int(NOW.timestamp())},
            {"id": "fav1", "title": "Fav", "link": "https://imgur.com/gallery/fav1", "favorite": True, "datetime": int(NOW.timestamp())},
        ]
    }
    items = cwa.parse_imgur_json(payload, "user", "alice", now=NOW)
    by_id = {it.item_id: it for it in items}
    assert by_id["imgur:vid1"].thumbnail_url == ""
    assert by_id["imgur:vid1"].section == "submissions"
    assert by_id["imgur:fav1"].section == "favorites"


# ── 3. profile_hub_workers.py strict_watch_scope ─────────────────────────────


def test_profile_hub_workers_strict_watch_scope():
    html = """
    <div id="profileVideos">
      <ul>
        <li class="videoBox">
          <a href="/view_video.php?viewkey=abc123" title="Mine"><img src="https://cdn.example/1.jpg" /></a>
          <div class="videoUploaderBlock"><a href="/model/alice-demo">Alice</a></div>
        </li>
        <li class="videoBox">
          <a href="/view_video.php?viewkey=other999" title="Other"><img src="https://cdn.example/2.jpg" /></a>
          <div class="videoUploaderBlock"><a href="/model/bob-other">Bob</a></div>
        </li>
        <li class="videoBox">
          <a href="/view_video.php?viewkey=noun111" title="NoUp"><img src="https://cdn.example/3.jpg" /></a>
        </li>
      </ul>
    </div>
    <div class="related-videos">
      <li class="videoBox"><a href="/view_video.php?viewkey=rel777" title="Rel"><img src="https://cdn.example/r.jpg" /></a></li>
    </div>
    """
    canon_default, _ = phw.extract_portal_tube_videos_lexbor("https://tube.example/model/alice-demo", html)
    assert len(canon_default) == 4  # default False unchanged

    scoped = phw.extract_portal_tube_videos_lexbor(
        "https://tube.example/model/alice-demo", html, strict_watch_scope=True
    )
    canon_scoped, _ = scoped
    assert scoped.container_not_found is False
    assert len(canon_scoped) == 3  # related excluded
    matches = {c["id"]: c["uploaderMatch"] for c in canon_scoped}
    assert matches["v-abc123"] == "match"
    assert matches["v-other999"] == "mismatch"
    assert matches["v-noun111"] == "missing"

    missing_res = phw.extract_portal_tube_videos_lexbor(
        "https://tube.example/model/alice-demo", "<html><body><p>Empty</p></body></html>", strict_watch_scope=True
    )
    assert missing_res.container_not_found is True
    assert missing_res[0] == []


# ── 4. notifications_pollers.py, store, service, router ──────────────────────


@pytest.mark.asyncio
async def test_http_status_zero_treated_as_error_never_poll_ok(tmp_path: Path):
    svc = _make_svc(tmp_path)
    profile = {"name": "Alice", "url": "https://www.youtube.com/channel/UC1234567890123456789012", "source": "youtube"}

    async def zero_fetcher(_url: str):
        return cwa.CreatorFetchResult(items=[], adapter="youtube_atom", tier="tier_a", http_status=0)

    with (
        patch("src.server.notifications_pollers.load_favorite_profiles", return_value=[profile]),
        patch("src.server.notifications_pollers._classify_is_nsfw", return_value=False),
        patch("src.server.notifications_pollers._is_safe_mode_locked", return_value=False),
    ):
        await npoll.poll_creator_watch(svc, fetcher=zero_fetcher, now=NOW, delay_seconds=0)

    events = svc.store.list_watch_events(limit=5)
    assert events and events[0]["eventType"] == "poll_err"
    target = svc.store.get_target("creator:https://youtube.com/channel/UC1234567890123456789012")
    assert target is not None and target["last_status"] == "error" and target["error_streak"] == 1


@pytest.mark.asyncio
async def test_watch_window_40_per_section_preserves_albums_and_shorts(tmp_path: Path):
    svc = _make_svc(tmp_path)
    profile = {"name": "Alice", "url": "https://tube.example/model/alice", "source": "tube"}
    many_videos = [
        cwa.WatchedContentItem(
            item_id=f"vid-{i}", title=f"V{i}", url=f"https://tube.example/v/{i}", published_at=None, kind="video", section="videos"
        )
        for i in range(50)
    ]
    album = cwa.WatchedContentItem(
        item_id="alb-1", title="A1", url="https://tube.example/a/1", published_at=None, kind="album", section="albums"
    )
    short = cwa.WatchedContentItem(
        item_id="sh-1", title="S1", url="https://tube.example/s/1", published_at=None, kind="short", section="shorts"
    )

    async def multi_fetcher(_url: str):
        return cwa.CreatorFetchResult(items=[*many_videos, album, short], adapter="generic_portal", http_status=200)

    with (
        patch("src.server.notifications_pollers.load_favorite_profiles", return_value=[profile]),
        patch("src.server.notifications_pollers.is_http_watchable_creator", return_value=True),
        patch("src.server.notifications_pollers._classify_is_nsfw", return_value=False),
        patch("src.server.notifications_pollers._is_safe_mode_locked", return_value=False),
    ):
        await npoll.poll_creator_watch(svc, fetcher=multi_fetcher, now=NOW, delay_seconds=0)

    tk = "creator:https://tube.example/model/alice"
    assert svc.store.count_seen(tk, section="videos") == 40
    assert svc.store.has_seen(tk, "alb-1", section="albums")
    assert svc.store.has_seen(tk, "sh-1", section="shorts")


def test_reset_baseline_clears_legacy_json_and_syncs_mute_pause(tmp_path: Path):
    svc = _make_svc(tmp_path)
    app = FastAPI()
    app.include_router(nrouter.create_notifications_router(service=svc))
    client = TestClient(app)

    raw_url = "https://www.twitter.com/@Alice"
    norm = _normalize_url(raw_url)
    assert norm == "https://x.com/alice"

    tk = f"creator:{norm}"
    svc.store.upsert_target(target_key=tk, kind="creator", url_or_id=raw_url, display_name="Alice", source="x")
    svc.store.mark_seen_batch(tk, [("old-1", None, "posts", 1)])
    svc.update_poller_state(creatorWatchBaselines={norm: json.dumps(["old-1"]), f"{norm}#sort_latest_v2": "1"})

    # PATCH resetBaseline clears SQLite AND legacy JSON entry
    r_reset = client.patch("/api/notifications/targets", json={"targetKey": tk, "resetBaseline": True})
    assert r_reset.status_code == 200
    assert svc.store.count_seen(tk) == 0
    assert norm not in svc.get_poller_state()["creatorWatchBaselines"]

    # Mute <-> pause synchronization
    svc.toggle_creator_muted("https://m.twitter.com/@ALICE", True)
    assert svc.store.get_target(tk)["paused"] is True
    r_unpause = client.patch("/api/notifications/targets", json={"targetKey": tk, "paused": False})
    assert r_unpause.status_code == 200
    assert svc.get_config(safe_mode_enabled=False)["mutedCreators"] == []


def test_scheduler_sleep_no_15s_spin_for_muted_or_failed_overdue(tmp_path: Path):
    svc = _make_svc(tmp_path)
    sched = npoll.NotificationsScheduler(svc, "5.10.2")
    overdue = (datetime.now(timezone.utc) - timedelta(minutes=10)).isoformat()
    svc.store.upsert_target(
        target_key="creator:https://x.com/muted",
        kind="creator",
        url_or_id="https://x.com/muted",
        next_check_at="",
        paused=False,
    )
    svc.toggle_creator_muted("https://x.com/muted", True)
    svc.store.upsert_target(
        target_key="creator:https://x.com/failed",
        kind="creator",
        url_or_id="https://x.com/failed",
        next_check_at=overdue,
        last_status="error",
    )
    sleep_sec = sched._compute_creator_sleep_seconds(svc.get_config(safe_mode_enabled=False))
    assert sleep_sec >= 60.0


def test_safe_mode_filters_health_and_host_quotas(tmp_path: Path, monkeypatch):
    svc = _make_svc(tmp_path)
    svc.store.upsert_target(
        target_key="creator:https://nsfw.example/a",
        kind="creator",
        url_or_id="https://nsfw.example/a",
        is_nsfw=True,
    )
    svc.store.upsert_target(
        target_key="creator:https://www.youtube.com/@safe",
        kind="creator",
        url_or_id="https://www.youtube.com/@safe",
        is_nsfw=False,
    )
    svc.store.upsert_host_quota("nsfw.example", consecutive_errors=2)
    svc.store.upsert_host_quota("youtube.com", consecutive_errors=0)

    monkeypatch.setattr(svc, "_is_safe_mode_locked", lambda override=None: True)
    monkeypatch.setattr(svc, "_is_creator_url_nsfw", lambda u: "nsfw.example" in u)

    health = svc.get_health()
    assert health["targets"]["totalTargets"] == 1

    app = FastAPI()
    app.include_router(nrouter.create_notifications_router(service=svc))
    client = TestClient(app)
    resp = client.get("/api/notifications/targets")
    assert resp.status_code == 200
    hosts = {q["host"] for q in resp.json()["hostQuotas"]}
    assert "nsfw.example" not in hosts
    assert "youtube.com" in hosts


def test_store_chunking_and_atomic_precision_rank(tmp_path: Path):
    store = NotificationsStore(tmp_path / "test.sqlite3")
    urls = [f"https://site.example/v/{i}" for i in range(1100)]
    for u in urls[:600]:
        store.upsert_media_date(
            canonical_url=u,
            provider="site.example",
            published_at="2026-12-26T10:00:00+00:00",
            date_precision="exact",
            date_source="json_ld",
            status="ok",
            fetched_at="2026-12-26T12:00:00+00:00",
            expires_at="2027-06-01T00:00:00+00:00",
        )
    got = store.get_media_dates(urls, now_iso="2026-12-26T12:00:00+00:00")
    assert len(got) == 600

    # Downgrade attempt must be blocked atomically inside NotificationsStore.upsert_media_date
    store.upsert_media_date(
        canonical_url=urls[0],
        provider="site.example",
        published_at=None,
        date_precision="unknown",
        date_source="none",
        status="transient_err",
        fetched_at="2026-12-26T12:05:00+00:00",
        expires_at="2026-12-26T12:20:00+00:00",
    )
    after = store.get_media_dates([urls[0]], now_iso="2026-12-26T12:05:00+00:00")[urls[0]]
    assert after["status"] == "ok"
    assert after["date_precision"] == "exact"

    # Verify WAL pragma only in _init_schema (not _connect)
    connect_src = inspect.getsource(NotificationsStore._connect)
    assert "journal_mode" not in connect_src


def test_push_dispatchers_rich_fields_and_offline_discreet():
    rich = pdisp.build_external_push_payload(
        {
            "id": "n-1",
            "title": "Alice",
            "message": "New video",
            "category": "creator",
            "creatorUrl": "https://x.com/alice",
            "watchUrl": "https://x.com/alice/status/1",
            "creatorName": "Alice",
            "contentKind": "video",
            "badgeCount": 3,
        },
        discreet=False,
        language="en-US",
    )
    assert rich["creatorUrl"] == "https://x.com/alice"
    assert rich["watchUrl"] == "https://x.com/alice/status/1"
    assert rich["badgeCount"] == 3

    disc_pt = pdisp.build_external_push_payload(
        {"category": "music", "offlineReady": True}, discreet=True, language="pt-BR"
    )
    disc_en = pdisp.build_external_push_payload(
        {"category": "music", "offlineReady": True}, discreet=True, language="en-US"
    )
    assert disc_pt["body"] == "Download offline pronto"
    assert disc_en["body"] == "Offline download ready"


def test_imgur_quota_separates_daily_client_from_hourly_user():
    gov = HostQuotaGovernor()
    # Daily Client quota exhausted (50/12500), even though hourly UserReset is in the past
    past_reset = int((NOW - timedelta(minutes=5)).timestamp())
    gov.update_imgur_headers(
        {
            "X-RateLimit-ClientRemaining": "50",
            "X-RateLimit-ClientLimit": "12500",
            "X-RateLimit-UserRemaining": "500",
            "X-RateLimit-UserReset": str(past_reset),
        },
        now=NOW,
    )
    allowed, reason = gov.allow_imgur_request("low", now=NOW)
    assert allowed is False
    assert "imgur_emergency_reserve" in reason


def test_favorites_file_uses_app_base_dir():
    expected = get_app_base_dir() / "data" / "favorite_profiles.json"
    assert pfav.FAVORITES_FILE == expected


@pytest.mark.asyncio
async def test_music_poller_no_fail_open_when_prev_episode_outside_window(tmp_path: Path):
    svc = NotificationsService(data_dir=tmp_path)
    svc.update_config({"musicPodcastsEnabled": True, "language": "en-US"})
    music_dir = tmp_path / "music"
    music_dir.mkdir(parents=True, exist_ok=True)
    lib = MusicLibrary(music_dir / "catalogue.sqlite3")
    lib.upsert_podcast_feed(feed_id="feed-1", feed_url="https://pod.example/rss", title="Show One")
    lib.upsert_podcast_episodes(
        "feed-1",
        [
            {"guid": f"guid-{i}", "episode_id": f"ep-{i}", "title": f"Episode {i}", "enclosure_url": f"https://pod.example/{i}.mp3"}
            for i in range(5)
        ],
    )
    # Set baseline to an episode ID that fell outside the window
    svc.update_poller_state(musicWatchBaselines={"podcast:feed-1": "ep-gone"})
    sent = await poll_music_watches(
        svc,
        music_data_dir=music_dir,
        safe_mode_enabled=lambda: False,
        now_override=NOW,
    )
    assert sent == 0
    assert svc.get_feed() == []
