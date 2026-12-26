from pathlib import Path
import httpx
import pytest
from src.server.notifications_service import NotificationsService


def test_defaults_and_corrupt_file_recovery(tmp_path: Path):
    (tmp_path / "notifications_config.json").write_text("not-json", encoding="utf-8")
    (tmp_path / "notifications_state.json").write_text("{bad", encoding="utf-8")
    svc = NotificationsService(data_dir=tmp_path)
    cfg = svc.get_config(safe_mode_enabled=False)
    assert cfg["creatorWatchEnabled"] is False
    assert cfg["announcementsEnabled"] is True
    assert cfg["updateAlertsEnabled"] is True
    assert cfg["creatorWatchIntervalMinutes"] == 30
    assert cfg["discreetLockScreen"] is False
    assert cfg["ntfyEnabled"] is False


def test_first_run_welcome_notice_created_once(tmp_path: Path):
    svc = NotificationsService(data_dir=tmp_path)
    first = svc.ensure_welcome_announcement_notice()
    second = svc.ensure_welcome_announcement_notice()
    assert first is not None
    assert first["category"] == "announcement"
    assert first["linkViewId"] == "settings"
    assert first["settingsSection"] == "notifications"
    assert second is None


def test_safe_mode_filters_nsfw_feed_and_redacts_muted_creators(tmp_path: Path, monkeypatch):
    svc = NotificationsService(data_dir=tmp_path)
    svc.add_notification(
        {"title": "SFW Update", "message": "Hi", "category": "announcement", "isNsfw": False},
        dispatch_push=False,
    )
    svc.add_notification(
        {
            "title": "NSFW Creator",
            "message": "New post",
            "category": "creator",
            "creatorUrl": "https://nsfw.example/u1",
            "isNsfw": True,
        },
        dispatch_push=False,
    )
    svc.toggle_creator_muted("https://nsfw.example/u1", True)
    svc.toggle_creator_muted("https://sfw.example/u2", True)

    monkeypatch.setattr(svc, "_is_creator_url_nsfw", lambda url: "nsfw.example" in url)

    unlocked_feed = svc.get_feed(safe_mode_enabled=False)
    locked_feed = svc.get_feed(safe_mode_enabled=True)
    assert len(unlocked_feed) == 2
    assert [n["title"] for n in locked_feed] == ["SFW Update"]

    locked_cfg = svc.get_config(safe_mode_enabled=True)
    assert locked_cfg["mutedCreators"] == ["https://sfw.example/u2"]


def test_ntfy_token_is_masked_on_read_and_preserved_on_unrelated_update(tmp_path: Path):
    svc = NotificationsService(data_dir=tmp_path)
    svc.update_config({"ntfyEnabled": True, "ntfyTopic": "imagex-abc", "ntfyToken": "secret-tok"})
    cfg = svc.get_config(safe_mode_enabled=False)
    assert "ntfyToken" not in cfg
    assert cfg["ntfyTokenConfigured"] is True

    svc.update_config({"discreetLockScreen": True})
    assert svc._raw_ntfy_token() == "secret-tok"


@pytest.mark.asyncio
async def test_dispatch_to_channels_prunes_expired_subscriptions(tmp_path: Path):
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric import ec
    import base64

    svc = NotificationsService(data_dir=tmp_path)
    sub_priv = ec.generate_private_key(ec.SECP256R1())
    pub_bytes = sub_priv.public_key().public_bytes(
        encoding=serialization.Encoding.X962,
        format=serialization.PublicFormat.UncompressedPoint,
    )
    p256dh = base64.urlsafe_b64encode(pub_bytes).rstrip(b"=").decode()
    auth = base64.urlsafe_b64encode(b"0123456789abcdef").rstrip(b"=").decode()

    svc.add_subscription(
        {"endpoint": "https://push.example/expired", "keys": {"p256dh": p256dh, "auth": auth}},
        device_label="Old Android",
    )
    svc.add_subscription(
        {"endpoint": "https://push.example/active", "keys": {"p256dh": p256dh, "auth": auth}},
        device_label="New Android",
    )

    def handler(req: httpx.Request):
        if str(req.url).endswith("/expired"):
            return httpx.Response(410)
        return httpx.Response(201)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        res = await svc.dispatch_to_channels(
            {"id": "n1", "title": "Hi", "message": "Body", "category": "announcement", "isNsfw": False},
            channel="web_push",
            client=client,
        )

    assert res["webPushSent"] == 1
    assert res["webPushPruned"] == 1
    remaining = svc.list_subscriptions()
    assert [s["deviceLabel"] for s in remaining] == ["New Android"]


def test_clear_feed_respects_safe_mode_and_preserves_baselines(tmp_path: Path):
    svc = NotificationsService(data_dir=tmp_path)
    svc.update_poller_state(
        seenAnnouncementIds=["ann-1"],
        lastNotifiedAppVersion="v6.4.0",
        creatorWatchBaselines={"https://creator.example": "post-1"},
    )
    svc.add_notification({"id": "n-sfw", "title": "SFW", "message": "ok", "category": "announcement", "isNsfw": False})
    svc.add_notification({"id": "n-music", "title": "Music", "message": "track", "category": "music", "isNsfw": False})
    svc.add_notification({"id": "n-nsfw", "title": "NSFW", "message": "hidden", "category": "creator", "isNsfw": True})

    # When Safe Mode is locked, only visible non-NSFW, non-music items are cleared
    removed_locked = svc.clear_feed(safe_mode_enabled=True)
    assert removed_locked == 1
    assert {item["id"] for item in svc.get_feed(safe_mode_enabled=False)} == {"n-music", "n-nsfw"}

    # When Safe Mode is unlocked, all remaining items are cleared
    removed_unlocked = svc.clear_feed(safe_mode_enabled=False)
    assert removed_unlocked == 2
    assert svc.get_feed(safe_mode_enabled=False) == []

    # Poller baselines remain untouched so dismissed alerts never re-appear on next poll
    poller_state = svc.get_poller_state()
    assert poller_state["seenAnnouncementIds"] == ["ann-1"]
    assert poller_state["lastNotifiedAppVersion"] == "v6.4.0"
    assert poller_state["creatorWatchBaselines"] == {"https://creator.example": "post-1"}


def test_publish_notification_preserves_published_at_precision_and_digest_merge(tmp_path: Path):
    svc = NotificationsService(data_dir=tmp_path)

    first = svc.add_notification(
        {
            "id": "c-1",
            "title": "Creator",
            "message": "Video 1",
            "itemTitle": "Video 1",
            "category": "creator",
            "creatorUrl": "https://xhamster.com/users/testcreator",
            "contentKind": "video",
            "watchUrl": "https://xhamster.com/videos/v1",
            "publishedAt": "2026-12-26T00:00:00+00:00",
            "publishedAtPrecision": "day",
            "groupedItems": [
                {
                    "id": "v1",
                    "title": "Video 1",
                    "url": "https://xhamster.com/videos/v1",
                    "kind": "video",
                    "publishedAt": "2026-12-26T00:00:00+00:00",
                    "publishedAtPrecision": "day",
                }
            ],
        }
    )
    assert first["publishedAtPrecision"] == "day"
    assert first["groupedItems"][0]["publishedAtPrecision"] == "day"

    # Merge a second unread video with exact precision -> lead precision updates to exact
    merged = svc.add_notification(
        {
            "id": "c-2",
            "title": "Creator",
            "message": "Video 2",
            "itemTitle": "Video 2",
            "category": "creator",
            "creatorUrl": "https://xhamster.com/users/testcreator",
            "contentKind": "video",
            "watchUrl": "https://xhamster.com/videos/v2",
            "publishedAt": "2026-12-26T06:39:16+00:00",
            "publishedAtPrecision": "exact",
        }
    )
    assert merged["publishedAt"] == "2026-12-26T06:39:16+00:00"
    assert merged["publishedAtPrecision"] == "exact"
    by_id = {g["id"]: g for g in merged["groupedItems"]}
    assert by_id["v1"]["publishedAtPrecision"] == "day"
    assert by_id["c-2"]["publishedAtPrecision"] == "exact"

    # Merge a third video that replaces publishedAt without publishedAtPrecision -> stale precision cleared
    merged_stale = svc.add_notification(
        {
            "id": "c-3",
            "title": "Creator",
            "message": "Video 3",
            "itemTitle": "Video 3",
            "category": "creator",
            "creatorUrl": "https://xhamster.com/users/testcreator",
            "contentKind": "video",
            "watchUrl": "https://xhamster.com/videos/v3",
            "publishedAt": "2026-12-26T07:00:00+00:00",
        }
    )
    assert merged_stale["publishedAt"] == "2026-12-26T07:00:00+00:00"
    assert "publishedAtPrecision" not in merged_stale

    # Invalid root publishedAtPrecision is rejected
    invalid = svc.add_notification(
        {
            "id": "c-invalid",
            "title": "Creator",
            "message": "Bad precision",
            "category": "announcement",
            "publishedAt": "2026-12-26T08:00:00+00:00",
            "publishedAtPrecision": "bogus_value",
        }
    )
    assert "publishedAtPrecision" not in invalid

    # Digest merge WITHOUT publishedAt must NOT overwrite existing publishedAtPrecision
    base_exact = svc.add_notification(
        {
            "id": "c-exact-base",
            "title": "Creator 2",
            "message": "Exact base",
            "itemTitle": "Exact base",
            "category": "creator",
            "creatorUrl": "https://xhamster.com/users/testcreator2",
            "contentKind": "video",
            "watchUrl": "https://xhamster.com/videos/e1",
            "publishedAt": "2026-12-26T05:00:00+00:00",
            "publishedAtPrecision": "exact",
        }
    )
    assert base_exact["publishedAtPrecision"] == "exact"

    merged_no_pub = svc.add_notification(
        {
            "id": "c-exact-followup",
            "title": "Creator 2",
            "message": "No publishedAt",
            "itemTitle": "No publishedAt",
            "category": "creator",
            "creatorUrl": "https://xhamster.com/users/testcreator2",
            "contentKind": "video",
            "watchUrl": "https://xhamster.com/videos/e2",
            "publishedAtPrecision": "unknown",
        }
    )
    assert merged_no_pub["publishedAt"] == "2026-12-26T05:00:00+00:00"
    assert merged_no_pub["publishedAtPrecision"] == "exact"
