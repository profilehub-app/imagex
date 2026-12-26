"""Unit tests for Phase 5 rich notifications, 10-minute smart digest grouping, Quiet Hours, discreet redaction, and canonical deep links."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from src.server import notifications_service as ns_mod
from src.server.notifications_service import NotificationsService
from src.server.push_dispatchers import build_external_push_payload


def test_smart_digest_grouping_merges_three_videos_within_10m_and_respects_boundaries(tmp_path: Path):
    svc = NotificationsService(data_dir=tmp_path)
    svc.update_config({"language": "pt-BR"})
    base = datetime(2026, 12, 25, 18, 0, 0, tzinfo=timezone.utc)
    creator_url = "https://www.youtube.com/@StudioDemo"

    first = svc.add_notification(
        {
            "id": "vid-notif-1",
            "title": "Studio Demo",
            "message": "Publicou vídeo 1",
            "category": "creator",
            "creatorUrl": creator_url,
            "creatorName": "Studio Demo",
            "contentKind": "video",
            "itemTitle": "Video One",
            "watchUrl": "https://www.youtube.com/watch?v=111",
            "thumbnailUrl": "https://i.ytimg.com/vi/111/hqdefault.jpg",
            "createdAt": base.isoformat(),
        }
    )
    digest_id = first["id"]

    # Insert an unrelated notification so we verify digest moves back to top
    svc.add_notification(
        {
            "id": "other-1",
            "title": "Other",
            "message": "System notice",
            "category": "local",
            "createdAt": (base + timedelta(minutes=1)).isoformat(),
        }
    )

    second = svc.add_notification(
        {
            "id": "vid-notif-2",
            "title": "Studio Demo",
            "message": "Publicou vídeo 2",
            "category": "creator",
            "creatorUrl": creator_url,
            "creatorName": "Studio Demo",
            "contentKind": "video",
            "itemTitle": "Video Two",
            "watchUrl": "https://www.youtube.com/watch?v=222",
            "thumbnailUrl": "https://i.ytimg.com/vi/222/hqdefault.jpg",
            "createdAt": (base + timedelta(minutes=3)).isoformat(),
        }
    )
    third = svc.add_notification(
        {
            "id": "vid-notif-3",
            "title": "Studio Demo",
            "message": "Publicou vídeo 3",
            "category": "creator",
            "creatorUrl": creator_url,
            "creatorName": "Studio Demo",
            "contentKind": "video",
            "itemTitle": "Video Three",
            "watchUrl": "https://www.youtube.com/watch?v=333",
            "thumbnailUrl": "https://i.ytimg.com/vi/333/hqdefault.jpg",
            "createdAt": (base + timedelta(minutes=6)).isoformat(),
        }
    )

    assert second["id"] == digest_id
    assert third["id"] == digest_id
    assert third["itemCount"] == 3
    assert len(third["groupedItems"]) == 3
    assert third["groupedItems"][0]["title"] == "Video Three"  # newest first
    assert third["watchUrl"] == "https://www.youtube.com/watch?v=333"
    assert third["thumbnailUrl"] == "https://i.ytimg.com/vi/333/hqdefault.jpg"
    assert "3" in third["message"]

    # Digest card moved to top of feed
    feed = svc.get_feed(safe_mode_enabled=False)
    assert feed[0]["id"] == digest_id
    assert len(feed) == 2

    # >10 minutes later -> must NOT merge into prior digest!
    later = svc.add_notification(
        {
            "id": "vid-notif-4",
            "title": "Studio Demo",
            "message": "Publicou vídeo 4",
            "category": "creator",
            "creatorUrl": creator_url,
            "creatorName": "Studio Demo",
            "contentKind": "video",
            "itemTitle": "Video Four",
            "watchUrl": "https://www.youtube.com/watch?v=444",
            "createdAt": (base + timedelta(minutes=25)).isoformat(),
        }
    )
    assert later["id"] != digest_id

    # Mark latest notification read -> next item within 10m must NOT merge!
    svc.mark_read(later["id"], is_read=True)
    after_read = svc.add_notification(
        {
            "id": "vid-notif-5",
            "title": "Studio Demo",
            "message": "Publicou vídeo 5",
            "category": "creator",
            "creatorUrl": creator_url,
            "creatorName": "Studio Demo",
            "contentKind": "video",
            "itemTitle": "Video Five",
            "watchUrl": "https://www.youtube.com/watch?v=555",
            "createdAt": (base + timedelta(minutes=27)).isoformat(),
        }
    )
    assert after_read["id"] != later["id"]


@pytest.mark.asyncio
async def test_quiet_hours_overnight_and_same_day_silences_and_skips_push(tmp_path: Path, monkeypatch):
    svc = NotificationsService(data_dir=tmp_path)

    # Overnight window 23:00 -> 07:00
    svc.update_config(
        {
            "quietHoursEnabled": True,
            "quietHoursStart": "23:00",
            "quietHoursEnd": "07:00",
        }
    )
    assert svc.is_quiet_hours_active(datetime(2026, 12, 25, 23, 30)) is True
    assert svc.is_quiet_hours_active(datetime(2026, 12, 26, 6, 45)) is True
    assert svc.is_quiet_hours_active(datetime(2026, 12, 26, 12, 0)) is False

    # Same-day window 01:00 -> 06:00
    svc.update_config({"quietHoursStart": "01:00", "quietHoursEnd": "06:00"})
    assert svc.is_quiet_hours_active(datetime(2026, 12, 25, 3, 15)) is True
    assert svc.is_quiet_hours_active(datetime(2026, 12, 25, 0, 45)) is False
    assert svc.is_quiet_hours_active(datetime(2026, 12, 25, 6, 15)) is False

    # Validate invalid HH:MM rejected
    with pytest.raises(ValueError):
        svc.update_config({"quietHoursStart": "25:99"})

    # During Quiet Hours: publish_notification persists silent=True & skips external push
    push_called = False

    async def _fail_push(*_a, **_kw):
        nonlocal push_called
        push_called = True
        raise AssertionError("External push must be skipped during Quiet Hours")

    monkeypatch.setattr(svc, "is_quiet_hours_active", lambda now_local=None: True)
    monkeypatch.setattr(ns_mod, "send_web_push", _fail_push)
    monkeypatch.setattr(ns_mod, "send_ntfy", _fail_push)

    stored, dispatch_summary = await svc.publish_notification(
        {
            "id": "quiet-1",
            "title": "Creator",
            "message": "Late upload",
            "category": "creator",
        },
        channel="all",
    )
    assert stored["silent"] is True
    assert dispatch_summary.get("skipped") == "quiet_hours"
    result = await svc.dispatch_to_channels(stored, channel="all")
    assert result.get("skipped") == "quiet_hours"
    assert push_called is False


def test_discreet_lock_screen_push_payload_redacts_completely():
    item = {
        "id": "c-secret",
        "title": "Secret Creator Name",
        "message": "Private Album Title",
        "category": "creator",
        "creatorName": "Secret Creator Name",
        "creatorUrl": "https://secret.example/creator",
        "watchUrl": "https://secret.example/album/999",
        "thumbnailUrl": "https://cdn.secret.example/thumb.jpg",
        "contentKind": "album",
    }
    payload_pt = build_external_push_payload(item, discreet=True, language="pt-BR")
    payload_en = build_external_push_payload(item, discreet=True, language="en-US")

    for p in (payload_pt, payload_en):
        assert p["title"] == "ImageX"
        assert "image" not in p
        assert "Secret Creator" not in str(p)
        assert "Private Album" not in str(p)
        assert "secret.example" not in str(p)
        assert p["url"] == "/#/timeline-preview"


def test_canonical_deep_link_urls_never_use_legacy_watch_or_profile_hub():
    video_payload = build_external_push_payload(
        {
            "id": "v1",
            "title": "Channel",
            "message": "New Video",
            "category": "creator",
            "contentKind": "video",
            "watchUrl": "https://www.youtube.com/watch?v=abc123",
            "creatorUrl": "https://www.youtube.com/@Channel",
            "itemTitle": "My Cool Video",
            "sourceId": "youtube",
            "thumbnailUrl": "https://i.ytimg.com/vi/abc123/hqdefault.jpg",
        },
        discreet=False,
        language="en-US",
    )
    assert video_payload["url"].startswith("/#/timeline-preview?open=video&")
    assert "/#/watch" not in video_payload["url"]
    assert "/#/profile-hub" not in video_payload["url"]
    assert video_payload["image"] == "https://i.ytimg.com/vi/abc123/hqdefault.jpg"

    album_payload = build_external_push_payload(
        {
            "id": "a1",
            "title": "Artist",
            "message": "New Album",
            "category": "creator",
            "contentKind": "album",
            "watchUrl": "https://cat.example/galleries/set-1/",
            "creatorUrl": "https://cat.example/artists/artist/",
        },
        discreet=False,
        language="en-US",
    )
    assert album_payload["url"].startswith("/#/timeline-preview?open=album&")
    assert "/#/profile-hub" not in album_payload["url"]

    thread_payload = build_external_push_payload(
        {
            "id": "f1",
            "title": "Board",
            "message": "New Reply",
            "category": "creator",
            "contentKind": "forum_post",
            "watchUrl": "https://board.example/threads/topic.42/post-101",
            "creatorUrl": "https://board.example/threads/topic.42/",
        },
        discreet=False,
        language="en-US",
    )
    assert thread_payload["url"].startswith("/#/timeline-preview?open=forum_thread&")

    profile_payload = build_external_push_payload(
        {
            "id": "p1",
            "title": "Creator",
            "message": "Update",
            "category": "creator",
            "creatorUrl": "https://portal.example/model/jane",
        },
        discreet=False,
        language="en-US",
    )
    assert profile_payload["url"].startswith("/#/timeline-preview?open=profile&")
    assert "/#/profile-hub" not in profile_payload["url"]
