"""Tests for configurable Music Hub Safe Mode policy (allowMusicHubInSafeMode)."""
from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from src.server import profile_favorites_service, server
from src.server.content_safety_router import stream_content_safety_events
from src.server.content_safety_service import (
    ContentSafetyService,
    reset_content_safety_service_for_tests,
)
from src.server.music_lan_app import create_music_lan_app
from src.server.music_library import MusicLibrary
from src.server.music_notifications_poller import (
    emit_music_import_notification,
    poll_music_watches,
)
from src.server.music_router import create_music_router
from src.server.music_sources.podcast_rss import derive_episode_id, derive_feed_id
from src.server.notifications_service import NotificationsService

VALID_TOKEN = "imagex-lan-policy-token-0123456789abcdef"


def _make_dist(tmp_path: Path) -> Path:
    dist = tmp_path / "dist"
    (dist / "assets").mkdir(parents=True, exist_ok=True)
    (dist / "index.html").write_text("<!doctype html><html><body>Music</body></html>", encoding="utf-8")
    (dist / "sw.js").write_text("self.addEventListener('fetch', () => {});", encoding="utf-8")
    return dist


def _seed_episode(lib: MusicLibrary, feed_id: str, guid: str, title: str, pub_iso: str) -> str:
    ep_id = derive_episode_id(feed_id, guid)
    lib.upsert_podcast_episodes(
        feed_id,
        [
            {
                "episode_id": ep_id,
                "guid": guid,
                "title": title,
                "published_at": pub_iso,
                "duration_ms": 600000,
                "description": title,
                "explicit": False,
                "enclosure_url": f"https://cdn.example.com/{guid}.mp3",
                "enclosure_mime": "audio/mpeg",
                "chapters": [],
            }
        ],
    )
    return ep_id


def test_default_allow_music_hub_in_safe_mode_and_persistence(tmp_path: Path):
    state_path = tmp_path / "content_safety.json"
    svc = ContentSafetyService(state_path)

    # Default policy is True
    assert svc.get_policies().allow_music_hub_in_safe_mode is True
    assert svc.get_status_payload()["policies"]["allowMusicHubInSafeMode"] is True
    assert svc.is_enabled() is False
    assert svc.is_music_hub_blocked() is False

    # Enable Safe Mode -> global enabled=True, but Music Hub remains allowed by default
    svc.toggle(True)
    assert svc.is_enabled() is True
    assert svc.is_music_hub_blocked() is False

    # Strict policy -> allowMusicHubInSafeMode=False blocks Music Hub and persists to JSON
    updated = svc.update_config(policies={"allowMusicHubInSafeMode": False})
    assert updated["policies"]["allowMusicHubInSafeMode"] is False
    assert svc.is_enabled() is True
    assert svc.is_music_hub_blocked() is True

    reloaded = ContentSafetyService(state_path)
    assert reloaded.get_policies().allow_music_hub_in_safe_mode is False
    assert reloaded.get_status_payload()["policies"]["allowMusicHubInSafeMode"] is False
    assert reloaded.is_music_hub_blocked() is True

    # Re-enabling allowMusicHubInSafeMode while Safe Mode is ON immediately unblocks Music Hub
    reloaded.update_config(policies={"allowMusicHubInSafeMode": True})
    assert reloaded.is_enabled() is True
    assert reloaded.is_music_hub_blocked() is False


def test_music_routes_respect_allow_music_hub_in_safe_mode_policy(tmp_path: Path):
    svc = reset_content_safety_service_for_tests(tmp_path / "content_safety.json")
    try:
        app = FastAPI()
        app.include_router(
            create_music_router(
                tmp_path / "music",
                None,
                lambda: svc.is_music_hub_blocked(),
                desktop_host=True,
            )
        )
        client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000))

        # Safe Mode ON + default allowMusicHubInSafeMode=True -> routes return 200 OK
        svc.toggle(True)
        assert svc.is_enabled() is True
        assert svc.is_music_hub_blocked() is False

        for route in (
            "/api/music/catalog/v1/providers",
            "/api/music/catalog",
            "/api/music/metadata/releases",
            "/api/music/local-folders",
            "/api/music/notifications/feed",
        ):
            res = client.get(route)
            assert res.status_code == 200, f"Expected 200 for {route}, got {res.status_code}: {res.text}"

        # Strict policy: allowMusicHubInSafeMode=False -> routes return 403 music_unclassified_in_safe_mode
        svc.update_config(policies={"allowMusicHubInSafeMode": False})
        assert svc.is_music_hub_blocked() is True

        for route in (
            "/api/music/catalog/v1/providers",
            "/api/music/catalog",
            "/api/music/metadata/releases",
            "/api/music/local-folders",
            "/api/music/notifications/feed",
        ):
            res = client.get(route)
            assert res.status_code == 403, f"Expected 403 for {route}, got {res.status_code}"
            assert res.json()["detail"] == "music_unclassified_in_safe_mode"
    finally:
        reset_content_safety_service_for_tests(tmp_path / "cleanup.json")


def test_nsfw_video_to_audio_bridge_stays_blocked_when_music_allowed(tmp_path: Path, monkeypatch):
    svc = reset_content_safety_service_for_tests(tmp_path / "content_safety.json")
    try:
        svc.set_override("videos", "vid_nsfw_1", "nsfw")
        svc.toggle(True)
        assert svc.is_enabled() is True
        assert svc.is_music_hub_blocked() is False

        video_file = tmp_path / "nsfw_clip.mp4"
        video_file.write_bytes(b"fake-mp4")

        monkeypatch.setattr(
            server.video_service,
            "get_video_by_id",
            lambda vid, include_hidden=True: (
                {
                    "id": "vid_nsfw_1",
                    "title": "Restricted Clip",
                    "full_path": str(video_file),
                    "storage_location": "local",
                }
                if vid == "vid_nsfw_1"
                else None
            ),
        )
        monkeypatch.setattr(server, "_load_creator_folder_map", lambda: {})
        monkeypatch.setattr(profile_favorites_service, "load_favorite_profiles", lambda include_hidden=True: [])

        def _downloaded_video(video_id: str):
            video = server._assert_video_safe_or_block(video_id, check_trash=True)
            if not video:
                return None
            return Path(video["full_path"]), str(video.get("title") or "")

        app = FastAPI()
        app.include_router(
            create_music_router(
                tmp_path / "music",
                None,
                lambda: svc.is_music_hub_blocked(),
                downloaded_video=_downloaded_video,
                desktop_host=True,
            )
        )
        client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000))
        res = client.post(
            "/api/music/offline/videos/vid_nsfw_1",
            headers={"Origin": "http://127.0.0.1"},
        )
        assert res.status_code == 403
        assert res.json()["detail"]["code"] == "SAFE_MODE_BLOCKED"
    finally:
        reset_content_safety_service_for_tests(tmp_path / "cleanup.json")


@pytest.mark.asyncio
async def test_notifications_and_poller_separate_nsfw_and_music_policies(tmp_path: Path):
    safety_svc = reset_content_safety_service_for_tests(tmp_path / "content_safety.json")
    try:
        notif_svc = NotificationsService(data_dir=tmp_path / "notif")
        notif_svc.add_notification(
            {
                "id": "nsfw-1",
                "title": "NSFW Creator",
                "message": "New adult post",
                "category": "creator",
                "isNsfw": True,
            }
        )
        notif_svc.add_notification(
            {
                "id": "music-1",
                "title": "Synth Weekly",
                "message": "New episode",
                "category": "music",
                "isNsfw": False,
            }
        )

        # Safe Mode ON + default allowMusicHubInSafeMode=True:
        # NSFW stays hidden/blocked, music remains visible and markable
        safety_svc.toggle(True)
        assert safety_svc.is_enabled() is True
        assert safety_svc.is_music_hub_blocked() is False

        feed_allowed = notif_svc.get_feed()
        ids_allowed = [item["id"] for item in feed_allowed]
        assert "music-1" in ids_allowed
        assert "nsfw-1" not in ids_allowed

        dispatch_nsfw = await notif_svc.dispatch_to_channels(
            {"id": "nsfw-2", "title": "NSFW", "message": "Hidden", "category": "creator", "isNsfw": True},
            channel="web_push",
        )
        assert dispatch_nsfw.get("skipped") == "safe_mode"

        dispatch_music = await notif_svc.dispatch_to_channels(
            {"id": "music-2", "title": "Music", "message": "Visible", "category": "music", "isNsfw": False},
            channel="web_push",
        )
        assert "skipped" not in dispatch_music

        # Poller & import emitter work under Safe Mode when allowMusicHubInSafeMode=True
        music_dir = tmp_path / "music"
        lib = MusicLibrary(music_dir / "library.sqlite")
        fid = derive_feed_id("https://feeds.example.com/policy.xml")
        lib.upsert_podcast_feed(feed_id=fid, feed_url="https://feeds.example.com/policy.xml", title="Policy Cast")
        now_utc = datetime.now(timezone.utc)
        _seed_episode(lib, fid, "ep-1", "Ep 1", (now_utc - timedelta(days=3)).isoformat().replace("+00:00", "Z"))
        notif_svc.update_config({"musicPodcastsEnabled": True, "language": "pt-BR"}, safe_mode_enabled=False)

        assert await poll_music_watches(notif_svc, music_data_dir=music_dir) == 0  # silent baseline
        _seed_episode(lib, fid, "ep-2", "Ep 2", (now_utc - timedelta(hours=2)).isoformat().replace("+00:00", "Z"))
        assert await poll_music_watches(notif_svc, music_data_dir=music_dir) == 1

        imp_allowed = await emit_music_import_notification(
            notif_svc, job_id="job_allow", title="Mix", matched=5, review=0
        )
        assert imp_allowed is not None

        # Switch to strict policy: allowMusicHubInSafeMode=False
        safety_svc.update_config(policies={"allowMusicHubInSafeMode": False})
        assert safety_svc.is_music_hub_blocked() is True

        # Music notifications now hidden, unread-marked=0, dispatch skipped, poller/import suspended
        assert notif_svc.get_feed(category="music") == []
        assert notif_svc.mark_all_read(category="music") == 0

        dispatch_music_blocked = await notif_svc.dispatch_to_channels(
            {"id": "music-3", "title": "Music", "message": "Blocked", "category": "music", "isNsfw": False},
            channel="web_push",
        )
        assert dispatch_music_blocked.get("skipped") == "safe_mode"

        _seed_episode(lib, fid, "ep-3", "Ep 3", now_utc.isoformat().replace("+00:00", "Z"))
        assert await poll_music_watches(notif_svc, music_data_dir=music_dir) == 0
        assert (
            await emit_music_import_notification(
                notif_svc, job_id="job_block", title="Mix 2", matched=3, review=0
            )
            is None
        )
    finally:
        reset_content_safety_service_for_tests(tmp_path / "cleanup.json")


def test_music_lan_app_status_new_kwargs_and_backwards_compat(tmp_path: Path, monkeypatch):
    monkeypatch.setenv("IMAGEX_MUSIC_LAN_TOKEN", VALID_TOKEN)
    dist = _make_dist(tmp_path)

    # 1. Backwards-compatible mode (omitting new kwargs)
    legacy_state = {"locked": False}
    legacy_app = create_music_lan_app(
        data_dir=tmp_path / "music_legacy",
        dist_dir=dist,
        ffprobe=None,
        safe_mode_enabled=lambda: legacy_state["locked"],
    )
    legacy_client = TestClient(legacy_app, base_url="https://192.168.1.10:61084", client=("192.168.1.50", 50000))

    r0 = legacy_client.get("/api/content-safety/status").json()
    assert r0 == {
        "enabled": False,
        "hydrated": True,
        "locked": False,
        "policies": {"allowMusicHubInSafeMode": True},
        "musicHubBlocked": False,
    }

    legacy_state["locked"] = True
    r1 = legacy_client.get("/api/content-safety/status").json()
    assert r1 == {
        "enabled": True,
        "hydrated": True,
        "locked": True,
        "policies": {"allowMusicHubInSafeMode": False},
        "musicHubBlocked": True,
    }

    # 2. Policy-aware mode (with global_safe_mode_enabled + allow_music_hub_in_safe_mode)
    policy_state = {"enabled": True, "allow_music": True}
    policy_app = create_music_lan_app(
        data_dir=tmp_path / "music_policy",
        dist_dir=dist,
        ffprobe=None,
        safe_mode_enabled=lambda: bool(policy_state["enabled"] and not policy_state["allow_music"]),
        global_safe_mode_enabled=lambda: policy_state["enabled"],
        allow_music_hub_in_safe_mode=lambda: policy_state["allow_music"],
    )
    lan = TestClient(policy_app, base_url="https://192.168.1.10:61084", client=("192.168.1.50", 50000))

    p0 = lan.get("/api/content-safety/status").json()
    assert p0 == {
        "enabled": True,
        "hydrated": True,
        "locked": True,
        "policies": {"allowMusicHubInSafeMode": True},
        "musicHubBlocked": False,
    }

    # Paired client can access Music API when Safe Mode is ON + allowMusicHubInSafeMode=True
    pair = lan.post("/api/music/lan/pair", json={"token": VALID_TOKEN}, headers={"Origin": "https://192.168.1.10:61084"})
    assert pair.status_code == 200
    assert lan.get("/api/music/metadata/releases").status_code == 200

    # Flip allow_music to False -> status reflects blocked and Music API returns 403
    policy_state["allow_music"] = False
    p1 = lan.get("/api/content-safety/status").json()
    assert p1 == {
        "enabled": True,
        "hydrated": True,
        "locked": True,
        "policies": {"allowMusicHubInSafeMode": False},
        "musicHubBlocked": True,
    }
    assert lan.get("/api/music/metadata/releases").status_code == 403


@pytest.mark.asyncio
async def test_content_safety_sse_ready_and_updates_include_music_policy(tmp_path: Path):
    svc = reset_content_safety_service_for_tests(tmp_path / "content_safety.json")
    try:
        svc.toggle(True)
        sse_resp = await stream_content_safety_events()
        try:
            first_chunk = await asyncio.wait_for(anext(sse_resp.body_iterator), timeout=1.0)
            ready = json.loads(first_chunk.removeprefix("data: ").strip())
            assert ready["type"] == "ready"
            assert ready["enabled"] is True
            assert ready["allowMusicHubInSafeMode"] is True
            assert ready["musicHubBlocked"] is False

            svc.update_config(policies={"allowMusicHubInSafeMode": False})
            second_chunk = await asyncio.wait_for(anext(sse_resp.body_iterator), timeout=1.0)
            cfg_evt = json.loads(second_chunk.removeprefix("data: ").strip())
            assert cfg_evt["type"] == "config_updated"
            assert cfg_evt["enabled"] is True
            assert cfg_evt["allowMusicHubInSafeMode"] is False
            assert cfg_evt["musicHubBlocked"] is True
        finally:
            await sse_resp.body_iterator.aclose()
    finally:
        reset_content_safety_service_for_tests(tmp_path / "cleanup.json")
