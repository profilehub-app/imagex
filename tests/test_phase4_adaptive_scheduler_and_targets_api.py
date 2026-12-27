"""Unit and API tests for Phase 4 HostQuotaGovernor circuit breaker, adaptive scheduler, Targets API, and favorite hooks."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from email.utils import format_datetime
from pathlib import Path
from urllib.parse import urlsplit

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from src.server.host_quota_governor import HostQuotaGovernor, parse_retry_after_seconds
from src.server import notifications_pollers as np_mod
from src.server import notifications_router as nr_mod
from src.server.notifications_router import create_notifications_router
from src.server.notifications_service import NotificationsService
from src.server.notifications_store import NotificationsStore


NOW = datetime(2026, 12, 25, 18, 0, 0, tzinfo=timezone.utc)


def _make_app(tmp_path: Path):
    svc = NotificationsService(data_dir=tmp_path)
    app = FastAPI()
    app.include_router(create_notifications_router(service=svc, current_version="6.6.0"))
    return app, svc


def test_host_quota_governor_circuit_breaker_and_retry_after(tmp_path: Path):
    store = NotificationsStore(tmp_path)
    gov = HostQuotaGovernor(store)
    host = "slow.example.com"

    # First 2 errors below threshold -> no backoff yet
    assert gov.record_error(host, status_code=503, now=NOW) == 0
    assert gov.record_error(host, status_code=503, now=NOW) == 0
    assert gov.is_backed_off(host, now=NOW) == (False, 0)

    # 3rd consecutive error -> 15m (900s)
    assert gov.record_error(host, status_code=503, now=NOW) == 900
    blocked, rem = gov.is_backed_off(host, now=NOW + timedelta(seconds=100))
    assert blocked is True
    assert rem == 800

    # 4th -> 30m (1800s), 5th -> 1h (3600s), 6th -> 4h (14400s), 7th -> capped at 4h
    assert gov.record_error(host, status_code=503, now=NOW) == 1800
    assert gov.record_error(host, status_code=503, now=NOW) == 3600
    assert gov.record_error(host, status_code=503, now=NOW) == 14400
    assert gov.record_error(host, status_code=503, now=NOW) == 14400

    # Success clears circuit breaker and error streak
    gov.record_success(host, status_code=200)
    assert gov.is_backed_off(host, now=NOW) == (False, 0)

    # Retry-After delta seconds & HTTP-date parsing
    assert parse_retry_after_seconds("120", now=NOW) == 120
    future_http_date = format_datetime(NOW + timedelta(seconds=600), usegmt=True)
    parsed_date = parse_retry_after_seconds(future_http_date, now=NOW)
    assert parsed_date is not None
    assert 595 <= parsed_date <= 605


def test_adaptive_next_check_cadence_per_tier_and_fast_recheck(monkeypatch):
    # Deterministic jitter = 1.0
    monkeypatch.setattr(np_mod.random, "uniform", lambda _a, _b: 1.0)

    # Fast recheck for Layer 3 pending candidates is always 75s
    assert (
        np_mod._compute_next_cadence_seconds(
            "tier_c", "generic_portal", needs_fast_recheck=True, base_cadence=300
        )
        == 75
    )

    # Tier A (YouTube Atom / Pinterest RSS): faster range (floor 120..300, cap 600)
    tier_a_fresh = np_mod._compute_next_cadence_seconds(
        "tier_a", "youtube_atom", got_new_item=True, base_cadence=120
    )
    tier_a_idle = np_mod._compute_next_cadence_seconds(
        "tier_a", "youtube_atom", consecutive_304=10, base_cadence=120
    )
    assert tier_a_fresh == 120
    assert tier_a_fresh < tier_a_idle <= 600

    # Tier B: medium range (floor max(180, min(300, base_cadence)), cap 900 -> 180..900 with ±20% jitter => 144..900)
    tier_b = np_mod._compute_next_cadence_seconds(
        "tier_b", "catalog_entity", base_cadence=120
    )
    assert 144 <= tier_b <= 900

    # Tier C (experimental/generic_portal): slowest range (floor >= 600, cap 1800)
    tier_c = np_mod._compute_next_cadence_seconds(
        "tier_c", "x_public", base_cadence=120
    )
    assert 600 <= tier_c <= 1800
    assert tier_a_fresh <= tier_b <= tier_c

    # Higher user-configured cadences (15m / 30m) must be respected across all tiers
    for user_cadence in (900, 1800):
        assert (
            np_mod._compute_next_cadence_seconds(
                "tier_a", "youtube_atom", base_cadence=user_cadence
            )
            == user_cadence
        )
        assert (
            np_mod._compute_next_cadence_seconds(
                "tier_b", "catalog_entity", base_cadence=user_cadence
            )
            == user_cadence
        )
        assert (
            np_mod._compute_next_cadence_seconds(
                "tier_c", "x_public", base_cadence=user_cadence
            )
            == user_cadence
        )


def test_targets_api_safe_mode_cooldown_patch_events_read_and_x_session(tmp_path: Path, monkeypatch):
    app, svc = _make_app(tmp_path)
    safe_locked = {"value": False}
    monkeypatch.setattr(svc, "_is_safe_mode_locked", lambda override=None: safe_locked["value"])
    monkeypatch.setattr(svc, "_is_music_safe_mode_locked", lambda safe_mode_enabled=None: False)
    # Keep test hermetic from the developer's local favorite_profiles.json / dedup key rewriting
    monkeypatch.setattr(nr_mod, "sync_watch_targets_from_favorites", lambda _svc: None)
    monkeypatch.setattr(
        nr_mod,
        "get_x_session_status",
        lambda: {"connected": True, "hasSavedProfile": True, "tier": "tier_b"},
        raising=False,
    )
    monkeypatch.setattr(
        "src.server.x_watch_adapter.get_x_session_status",
        lambda: {"connected": True, "hasSavedProfile": True, "tier": "tier_b"},
    )

    safe_url = "https://www.youtube.com/@SafeCreatorTargets"
    nsfw_url = "https://nsfw.example/models/secret"
    svc.store.upsert_target(
        safe_url,
        kind="creator",
        url_or_id=safe_url,
        display_name="Safe Creator",
        source="youtube",
        adapter="youtube_atom",
        tier="tier_a",
        is_nsfw=False,
    )
    svc.store.upsert_target(
        nsfw_url,
        kind="creator",
        url_or_id=nsfw_url,
        display_name="NSFW Creator",
        source="portal_grid",
        adapter="generic_portal",
        tier="tier_b",
        is_nsfw=True,
    )
    svc.store.mark_seen_batch(safe_url, [("vid-1", None)], section="videos")
    svc.store.record_watch_event(
        target_key=safe_url,
        provider="youtube",
        adapter="youtube_atom",
        event_type="poll_ok",
        http_status=200,
    )
    svc.store.record_watch_event(
        target_key=nsfw_url,
        provider="portal_grid",
        adapter="generic_portal",
        event_type="poll_ok",
        http_status=200,
    )

    client = TestClient(app)

    # GET /api/notifications/x-session-status
    xs = client.get("/api/notifications/x-session-status")
    assert xs.status_code == 200
    assert xs.json() == {"connected": True, "hasSavedProfile": True, "tier": "tier_b"}

    # GET /api/notifications/targets with Safe Mode OFF -> both visible
    t_all = client.get("/api/notifications/targets")
    assert t_all.status_code == 200
    assert {t["targetKey"] for t in t_all.json()["targets"]} == {safe_url, nsfw_url}
    assert t_all.json()["xSession"]["connected"] is True

    # GET /api/notifications/targets with Safe Mode ON -> NSFW hidden!
    safe_locked["value"] = True
    t_safe = client.get("/api/notifications/targets")
    assert t_safe.status_code == 200
    assert [t["targetKey"] for t in t_safe.json()["targets"]] == [safe_url]

    # GET /api/notifications/events with Safe Mode ON -> NSFW events hidden!
    ev_safe = client.get("/api/notifications/events?limit=50")
    assert ev_safe.status_code == 200
    assert all(e["targetKey"] == safe_url for e in ev_safe.json()["events"])

    # PATCH /api/notifications/targets: pause, watchedSections, resume, resetBaseline
    p_res = client.patch(
        "/api/notifications/targets",
        json={"targetKey": safe_url, "paused": True, "watchedSections": ["videos"]},
    )
    assert p_res.status_code == 200
    assert p_res.json()["target"]["paused"] is True
    assert p_res.json()["target"]["watchedSections"] == ["videos"]

    r_res = client.patch(
        "/api/notifications/targets",
        json={"targetKey": safe_url, "paused": False, "resetBaseline": True},
    )
    assert r_res.status_code == 200
    assert r_res.json()["target"]["paused"] is False
    assert r_res.json()["target"]["seenCount"] == 0

    # POST /api/notifications/targets/check-one -> succeeds, then 429 inside 30s cooldown
    async def _fake_poll(service, *, target_key=None, return_details=False, **_kwargs):
        assert target_key == safe_url
        return {"freshCount": 1, "status": "ok", "target": service.store.get_target(target_key)}

    monkeypatch.setattr(nr_mod, "poll_creator_watch", _fake_poll)
    c1 = client.post("/api/notifications/targets/check-one", json={"targetKey": safe_url})
    assert c1.status_code == 200
    assert c1.json()["ok"] is True
    assert c1.json()["freshCount"] == 1

    c2 = client.post("/api/notifications/targets/check-one", json={"targetKey": safe_url})
    assert c2.status_code == 429

    # Feed mark-read (single item) + DELETE /feed?read_only=true
    safe_locked["value"] = False
    svc.add_notification({"id": "n-keep", "title": "Unread", "message": "Stay"})
    svc.add_notification({"id": "n-drop", "title": "ReadMe", "message": "Go"})

    mr = client.post("/api/notifications/feed/n-drop/read", json={"isRead": True})
    assert mr.status_code == 200
    assert mr.json()["ok"] is True
    assert mr.json()["updated"] == 1

    del_res = client.delete("/api/notifications/feed?read_only=true")
    assert del_res.status_code == 200
    assert del_res.json()["removed"] == 1
    remaining_ids = [n["id"] for n in svc.get_feed(safe_mode_enabled=False)]
    assert remaining_ids == ["n-keep"]


def test_on_favorite_changed_creates_watch_target_and_wakes_scheduler(tmp_path: Path):
    svc = NotificationsService(data_dir=tmp_path)
    wakeups: list[str] = []
    svc.register_wakeup_callback(lambda reason: wakeups.append(reason))

    fav_url = "https://www.youtube.com/@BrandNewFav"
    svc.on_favorite_changed(
        fav_url,
        True,
        profile_data={
            "name": "Brand New Fav",
            "source": "youtube",
            "avatarUrl": "https://cdn.example/avatar.jpg",
            "isNsfw": False,
        },
    )

    target = svc.store.get_target(fav_url)
    if target is None:
        # Fallback if normalized key differs in casing
        matches = [t for t in svc.store.list_targets(kind="creator") if urlsplit(t["url_or_id"]).path.lower() == "/@brandnewfav"]
        assert len(matches) == 1
        target = matches[0]

    assert target["kind"] == "creator"
    assert target["display_name"] == "Brand New Fav"
    assert target["adapter"] == "youtube_atom"
    assert target["tier"] == "tier_a"
    assert "favorite_added" in wakeups
    assert svc.get_config(safe_mode_enabled=False)["creatorWatchEnabled"] is True

    # Unfavoriting removes the watch target
    svc.on_favorite_changed(fav_url, False)
    assert svc.store.get_target(target["target_key"]) is None


@pytest.mark.asyncio
async def test_host_quota_normalizes_www_and_no_double_503_and_deferred_youtube(tmp_path: Path, monkeypatch):
    from unittest.mock import AsyncMock, patch
    from src.server import creator_watch_adapters as cwa

    svc = NotificationsService(data_dir=tmp_path)
    gov = HostQuotaGovernor(svc.store)

    # 1. www.youtube.com, m.youtube.com, and youtube.com share one canonical host key
    gov.record_error("https://www.youtube.com/feeds/videos.xml?channel_id=UC123", status_code=503, now=NOW)
    row = svc.store.get_host_quota("youtube.com")
    assert row is not None
    assert row["consecutive_errors"] == 1
    gov.record_error("https://youtube.com/@example", status_code=503, now=NOW)
    row2 = svc.store.get_host_quota("youtube.com")
    assert row2["consecutive_errors"] == 2
    gov.record_error("https://m.youtube.com/@example", status_code=503, now=NOW)
    blocked, rem = gov.is_backed_off("https://www.youtube.com/feeds/videos.xml?channel_id=UC123", now=NOW)
    assert blocked is True
    assert rem > 0

    # 2. A single HTTP 503 with error_recorded=True must NOT double-increment consecutive_errors
    svc2 = NotificationsService(data_dir=tmp_path / "case2")
    gov2 = HostQuotaGovernor(svc2.store)
    tk = "creator:https://youtube.com/@singleshot"
    svc2.store.upsert_target(
        tk,
        kind="creator",
        url_or_id="https://www.youtube.com/@SingleShot",
        display_name="Single Shot",
        source="youtube",
        adapter="youtube_atom",
        tier="tier_a",
        last_status="ok",
        error_streak=0,
        cadence_seconds=900,
        next_check_at=NOW.isoformat(),
    )
    gov2.record_error("https://www.youtube.com/feeds/videos.xml?channel_id=UC1234567890123456789012", status_code=503, now=NOW)
    err_res = cwa.CreatorFetchResult(
        items=[],
        adapter="youtube_atom",
        tier="tier_a",
        http_status=503,
        error_recorded=True,
    )
    with (
        patch("src.server.notifications_pollers.get_host_quota_governor", return_value=gov2),
        patch("src.server.notifications_pollers.fetch_creator_recent_items", new=AsyncMock(return_value=err_res)),
        patch("src.server.notifications_pollers._classify_is_nsfw", return_value=False),
        patch("src.server.notifications_pollers._is_safe_mode_locked", return_value=False),
    ):
        await np_mod.poll_creator_watch(svc2, target_key=tk, now=NOW, delay_seconds=0)
    assert svc2.store.get_host_quota("youtube.com")["consecutive_errors"] == 1

    # 3. fetch_youtube_atom returning response=None must emit error_detail="deferred" and NOT record an error
    with (
        patch.object(cwa, "_resolve_youtube_channel_id_with_status", new=AsyncMock(return_value=("UC1234567890123456789012", 200, ""))),
        patch.object(cwa, "_conditional_get", new=AsyncMock(return_value=None)),
    ):
        def_res = await cwa.fetch_youtube_atom("https://youtube.com/@example")
    assert def_res.http_status == 0
    assert def_res.error_detail == "deferred"
    assert svc2.store.get_host_quota("youtube.com")["consecutive_errors"] == 1


def test_update_config_propagates_watch_cadence_to_active_targets(tmp_path: Path):
    svc = NotificationsService(data_dir=tmp_path)
    last_chk = (datetime.now(timezone.utc) - timedelta(minutes=2)).isoformat()

    svc.store.upsert_target(
        "creator:https://youtube.com/@active_a",
        kind="creator",
        url_or_id="https://youtube.com/@active_a",
        adapter="youtube_atom",
        tier="tier_a",
        paused=False,
        error_streak=0,
        last_status="ok",
        cadence_seconds=140,
        last_checked_at=last_chk,
    )
    svc.store.upsert_target(
        "creator:https://portal.example/paused",
        kind="creator",
        url_or_id="https://portal.example/paused",
        adapter="generic_portal",
        tier="tier_b",
        paused=True,
        error_streak=0,
        last_status="ok",
        cadence_seconds=140,
        last_checked_at=last_chk,
    )
    svc.store.upsert_target(
        "creator:https://youtube.com/@missing",
        kind="creator",
        url_or_id="https://youtube.com/@missing",
        adapter="youtube_atom",
        tier="tier_a",
        paused=False,
        error_streak=41,
        last_status="channel_not_found",
        cadence_seconds=86400,
        last_checked_at=last_chk,
    )
    svc.store.upsert_target(
        "creator:https://youtube.com/@errored",
        kind="creator",
        url_or_id="https://youtube.com/@errored",
        adapter="youtube_atom",
        tier="tier_a",
        paused=False,
        error_streak=3,
        last_status="error",
        cadence_seconds=3600,
        last_checked_at=last_chk,
    )

    svc.update_config({"watchCadenceSeconds": 900})

    assert svc.store.get_target("creator:https://youtube.com/@active_a")["cadence_seconds"] == 900
    assert svc.store.get_target("creator:https://portal.example/paused")["cadence_seconds"] == 140
    assert svc.store.get_target("creator:https://youtube.com/@missing")["cadence_seconds"] == 86400
    assert svc.store.get_target("creator:https://youtube.com/@errored")["cadence_seconds"] == 3600
