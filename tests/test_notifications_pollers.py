from pathlib import Path
import pytest
import httpx

from src.server.notifications_service import NotificationsService
from src.server.notifications_pollers import (
    poll_announcements,
    poll_app_updates,
    poll_creator_watch,
    is_http_watchable_creator,
)


@pytest.mark.asyncio
async def test_announcements_poller_filters_version_expiry_bad_urls_and_dedups(tmp_path: Path, monkeypatch):
    svc = NotificationsService(data_dir=tmp_path)
    monkeypatch.setenv("IMAGEX_ANNOUNCEMENTS_URL", "https://raw.example/announcements.json")

    payload = {
        "announcements": [
            {
                "id": "ann-1",
                "title": {"en-US": "Hello", "pt-BR": "Olá"},
                "message": {"en-US": "Valid", "pt-BR": "Válido"},
                "type": "info",
                "minVersion": "5.0.0",
                "expiresAt": "2099-01-01T00:00:00Z",
                "actionUrl": "https://docs.example/news",
            },
            {
                "id": "ann-bad-url",
                "title": "Bad",
                "message": "Unsafe link stripped",
                "actionUrl": "javascript:alert(1)",
            },
            {
                "id": "ann-expired",
                "title": "Old",
                "message": "Expired",
                "expiresAt": "2020-01-01T00:00:00Z",
            },
            {
                "id": "ann-future-ver",
                "title": "Too new",
                "message": "Requires 9.0",
                "minVersion": "9.0.0",
            },
        ]
    }
    calls = {"n": 0}

    def handler(req: httpx.Request):
        calls["n"] += 1
        assert "authorization" not in req.headers
        if req.headers.get("if-none-match") == '"v1"':
            return httpx.Response(304)
        return httpx.Response(200, json=payload, headers={"ETag": '"v1"'})

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        added_first = await poll_announcements(svc, "5.9.0", client=client)
        added_second = await poll_announcements(svc, "5.9.0", client=client)

    assert added_first == 2
    assert added_second == 0
    assert calls["n"] == 2
    feed = svc.get_feed(safe_mode_enabled=False)
    by_title = {n["title"]: n for n in feed}
    assert by_title["Hello"]["actionUrl"] == "https://docs.example/news"
    assert not by_title["Bad"].get("actionUrl")


@pytest.mark.asyncio
async def test_creator_watch_baselines_first_then_consolidates_new_posts(tmp_path: Path, monkeypatch):
    svc = NotificationsService(data_dir=tmp_path)
    svc.update_config({"creatorWatchEnabled": True, "language": "en-US"})

    favorites = [
        {"url": "https://portal.example/creator-a", "name": "Creator A", "source": "portal_grid"},
        {"url": "https://portal.example/creator-muted", "name": "Muted", "source": "portal_grid"},
        {
            "url": "https://session.example/creator-b",
            "name": "Browser Only",
            "source": "session",
            "requiresBrowserSession": True,
        },
    ]
    svc.toggle_creator_muted("https://portal.example/creator-muted", True)
    monkeypatch.setattr("src.server.notifications_pollers.load_favorite_profiles", lambda **kw: favorites)
    monkeypatch.setattr("src.server.notifications_pollers._classify_is_nsfw", lambda p: False)
    monkeypatch.setattr("src.server.notifications_pollers._is_safe_mode_locked", lambda: False)
    monkeypatch.setattr(
        "src.server.notifications_pollers.is_http_watchable_creator",
        lambda p: not p.get("requiresBrowserSession"),
    )

    batches = [
        {"https://portal.example/creator-a": ["post-1"]},
        {"https://portal.example/creator-a": ["post-3", "post-2", "post-1"]},
    ]

    async def fake_fetcher(url: str):
        return batches[0].get(url, [])

    first_count = await poll_creator_watch(svc, fetcher=fake_fetcher, delay_seconds=0)
    assert first_count == 0  # baseline only, no spam

    batches.pop(0)
    second_count = await poll_creator_watch(svc, fetcher=fake_fetcher, delay_seconds=0)
    assert second_count == 1
    feed = svc.get_feed(safe_mode_enabled=False)
    assert any("Creator A" in n["title"] and "2" in n["message"] for n in feed)


@pytest.mark.asyncio
async def test_creator_watch_handles_80_plus_items_without_false_alerts_and_uses_recent_profile(tmp_path: Path, monkeypatch):
    from src.server.notifications_pollers import _default_creator_fetcher

    called = {"recent": 0}

    async def fake_read_recent(url: str):
        called["recent"] += 1
        return {
            "canonical_videos": [{"id": f"v-{i}"} for i in range(80)],
        }

    monkeypatch.setattr("src.server.notifications_pollers.read_recent_profile", fake_read_recent)
    extracted = await _default_creator_fetcher("https://portal.example/creator-a")
    assert called["recent"] == 1
    assert len(extracted) == 80

    svc = NotificationsService(data_dir=tmp_path)
    svc.update_config({"creatorWatchEnabled": True, "language": "en-US"})
    favorites = [{"url": "https://portal.example/creator-a", "name": "Prolific Creator"}]
    monkeypatch.setattr("src.server.notifications_pollers.load_favorite_profiles", lambda **kw: favorites)
    monkeypatch.setattr("src.server.notifications_pollers._classify_is_nsfw", lambda p: False)
    monkeypatch.setattr("src.server.notifications_pollers._is_safe_mode_locked", lambda: False)
    monkeypatch.setattr("src.server.notifications_pollers.is_http_watchable_creator", lambda p: True)

    items_80 = [f"post-{i}" for i in range(80, 0, -1)]
    items_82 = ["post-82", "post-81", *items_80]
    cycles = [items_80, items_80, items_82]

    async def fetcher(url: str):
        return cycles[0]

    assert await poll_creator_watch(svc, fetcher=fetcher, delay_seconds=0) == 0
    cycles.pop(0)
    assert await poll_creator_watch(svc, fetcher=fetcher, delay_seconds=0) == 0  # must NOT spam when unchanged
    cycles.pop(0)
    assert await poll_creator_watch(svc, fetcher=fetcher, delay_seconds=0) == 1
    latest = svc.get_feed(safe_mode_enabled=False)[0]
    assert "2 new items" in latest["message"]


def test_is_http_watchable_creator_requires_positive_http_support(monkeypatch):
    monkeypatch.setattr("src.server.notifications_pollers.find_connector_for_url", lambda url: object() if "catalog.example" in url else None)
    monkeypatch.setattr("src.server.notifications_pollers.native_adapter_for_url", lambda url: None)
    monkeypatch.setattr("src.server.notifications_pollers.recent_source", lambda url: "catalog_a" if "recent.example" in url else (_ for _ in ()).throw(ValueError("unsupported")))

    assert is_http_watchable_creator({"url": "https://catalog.example/artist"}) is True
    assert is_http_watchable_creator({"url": "https://recent.example/channel"}) is True
    assert is_http_watchable_creator({"url": "https://social.example/user", "source": "social"}) is False
    assert is_http_watchable_creator({"url": "https://catalog.example/artist", "requiresBrowserSession": True}) is False


@pytest.mark.asyncio
async def test_announcements_version_mismatch_delivers_after_upgrade(tmp_path: Path, monkeypatch):
    svc = NotificationsService(data_dir=tmp_path)
    monkeypatch.setenv("IMAGEX_ANNOUNCEMENTS_URL", "https://raw.example/announcements.json")

    payload = {
        "announcements": [
            {
                "id": "ann-v9",
                "title": "Future Release",
                "message": "Now live!",
                "minVersion": "9.0.0",
            }
        ]
    }
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda req: httpx.Response(200, json=payload))) as client:
        assert await poll_announcements(svc, "5.9.0", client=client) == 0
        assert await poll_announcements(svc, "9.0.0", client=client) == 1


@pytest.mark.asyncio
async def test_poll_app_updates_deduplicates_version_and_reads_html_url(tmp_path: Path, monkeypatch):
    svc = NotificationsService(data_dir=tmp_path)
    monkeypatch.setattr(
        "src.server.notifications_pollers.check_for_updates",
        lambda current, force=False: {
            "update_available": True,
            "latest_version": "6.0.0",
            "html_url": "https://github.com/profilehub-app/imagex/releases/tag/v6.0.0",
        },
    )
    assert await poll_app_updates(svc, "5.9.0") is True
    assert await poll_app_updates(svc, "5.9.0") is False
    feed = svc.get_feed(safe_mode_enabled=False)
    assert feed[0]["actionUrl"] == "https://github.com/profilehub-app/imagex/releases/tag/v6.0.0"
