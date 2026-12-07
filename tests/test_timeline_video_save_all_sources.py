"""End-to-end tests for saving timeline videos across all sources into the video gallery."""
from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


def _build_isolated_saver_app(tmp_path: Path, resolver, safety_enabled: bool = False):
    from src.server import timeline_video_save
    from src.server.video_service import VideoService, sanitize_folder_name

    vid_dir = tmp_path / "videos"
    vid_dir.mkdir(parents=True, exist_ok=True)
    vid_svc = VideoService(str(vid_dir))

    safety = SimpleNamespace(
        is_enabled=lambda: safety_enabled,
        assert_url_allowed=lambda url, **kw: (
            (_ for _ in ()).throw(ValueError("nsfw_blocked"))
            if safety_enabled and "nsfw" in url.lower()
            else None
        ),
        classify_url=lambda url, **kw: SimpleNamespace(is_nsfw=safety_enabled and "nsfw" in url.lower()),
        classify_video=lambda entry: SimpleNamespace(is_nsfw=False),
    )

    saver = timeline_video_save.TimelineVideoSaver(
        vid_svc,
        resolver,
        sanitize_folder_name,
        tmp_path / "timeline-folders.sqlite3",
    )
    app = FastAPI()
    app.include_router(timeline_video_save.timeline_video_router(saver))
    return app, vid_svc, saver, safety


def test_save_and_status_succeed_across_all_sources_without_collisions(tmp_path, monkeypatch):
    from src.server import timeline_video_save

    async def fake_resolve(_video_id, page_url):
        return {
            "stream_url": f"https://cdn.stream.example/media?src={page_url}",
            "width": 1920,
            "height": 1080,
            "duration_seconds": 120,
            "thumbnail_url": "https://cdn.stream.example/thumb.jpg",
        }

    app, vid_svc, _saver, safety = _build_isolated_saver_app(tmp_path, fake_resolve)
    monkeypatch.setattr(timeline_video_save, "get_content_safety_service", lambda: safety)
    client = TestClient(app)

    sources = [
        {
            "label": "youtube_handle_videos",
            "profile_url": "https://www.youtube.com/@NASASpaceflight/videos",
            "profile_name": "NASASpaceflight",
            "video_url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "alt_url": "https://youtu.be/dQw4w9WgXcQ",
            "video_id": "yt-1",
            "title": "Starship Flight 16",
        },
        {
            "label": "youtube_channel_videos",
            "profile_url": "https://www.youtube.com/channel/UCSUu1lih2RifWkKtDOJdsBA/videos",
            "profile_name": "NASASpaceflight Channel",
            "video_url": "https://www.youtube.com/shorts/abcdefghijk",
            "alt_url": "https://www.youtube.com/watch?v=abcdefghijk",
            "video_id": "yt-short",
            "title": "Booster Catch Short",
        },
        {
            "label": "xvideos",
            "profile_url": "https://www.xvideos.com/profiles/creator-alpha",
            "profile_name": "Creator Alpha",
            "video_url": "https://www.xvideos.com/video.abc123/sample_clip",
            "alt_url": "https://m.xvideos.com/video.abc123/sample_clip",
            "video_id": "xv-1",
            "title": "XVideos Clip",
        },
        {
            "label": "eporner_same_id_no_collision",
            "profile_url": "https://www.eporner.com/pornstar/creator-beta/",
            "profile_name": "Creator Beta",
            "video_url": "https://www.eporner.com/video-abc123/sample-clip/",
            "alt_url": "https://eporner.com/video-abc123/sample-clip/",
            "video_id": "ep-1",
            "title": "Eporner Clip",
        },
        {
            "label": "pornhub_regional",
            "profile_url": "https://pt.pornhub.com/model/creator-gamma",
            "profile_name": "Creator Gamma",
            "video_url": "https://pt.pornhub.com/view_video.php?viewkey=ph123456",
            "alt_url": "https://www.pornhub.com/view_video.php?viewkey=ph123456",
            "video_id": "ph-1",
            "title": "Pornhub Clip",
        },
        {
            "label": "xhamster",
            "profile_url": "https://xhamster.com/creators/creator-delta",
            "profile_name": "Creator Delta",
            "video_url": "https://xhamster.com/videos/demo-clip-xh12345",
            "alt_url": "https://m.xhamster.com/videos/demo-clip-xh12345",
            "video_id": "xh-1",
            "title": "XHamster Clip",
        },
        {
            "label": "x_twitter",
            "profile_url": "https://x.com/spacex",
            "profile_name": "SpaceX",
            "video_url": "https://x.com/spacex/status/1234567890123456789",
            "alt_url": "https://twitter.com/spacex/status/1234567890123456789",
            "video_id": "x-1",
            "title": "SpaceX Launch",
        },
        {
            "label": "instagram",
            "profile_url": "https://www.instagram.com/nasa/",
            "profile_name": "NASA",
            "video_url": "https://www.instagram.com/reel/C1234567890/",
            "alt_url": "https://instagram.com/reel/C1234567890",
            "video_id": "ig-1",
            "title": "NASA Reel",
        },
        {
            "label": "tiktok",
            "profile_url": "https://www.tiktok.com/@nasa",
            "profile_name": "NASA TikTok",
            "video_url": "https://www.tiktok.com/@nasa/video/7123456789012345678",
            "alt_url": "https://m.tiktok.com/@nasa/video/7123456789012345678",
            "video_id": "tt-1",
            "title": "NASA TikTok Clip",
        },
        {
            "label": "custom_video_portal",
            "profile_url": "https://custom-portal.example/creator/alice",
            "profile_name": "Alice Custom",
            "video_url": "https://custom-portal.example/watch/clip-99",
            "alt_url": "https://www.custom-portal.example/watch/clip-99/",
            "video_id": "cp-1",
            "title": "Custom Portal Clip",
        },
    ]

    saved_ids = {}
    for src in sources:
        resp = client.post(
            "/api/profile-hub/timeline/save-video",
            json={
                "profile_url": src["profile_url"],
                "profile_name": src["profile_name"],
                "video_url": src["video_url"],
                "video_id": src["video_id"],
                "title": src["title"],
                "thumbnail_url": "https://cdn.stream.example/poster.jpg",
            },
        )
        assert resp.status_code == 200, f"{src['label']} failed: {resp.text}"
        body = resp.json()
        assert body["already_saved"] is False
        assert body["folder"] == src["profile_name"]
        saved_ids[src["label"]] = body

        # Idempotent re-save returns already_saved=True
        again = client.post(
            "/api/profile-hub/timeline/save-video",
            json={
                "profile_url": src["profile_url"],
                "profile_name": src["profile_name"],
                "video_url": src["alt_url"],
                "video_id": src["video_id"],
                "title": src["title"],
            },
        )
        assert again.status_code == 200, f"{src['label']} alt failed: {again.text}"
        assert again.json() == {"id": body["id"], "folder": body["folder"], "already_saved": True}

    # Verify XVideos and Eporner with identical ID 'abc123' produced distinct saved gallery IDs
    assert saved_ids["xvideos"]["id"] != saved_ids["eporner_same_id_no_collision"]["id"]

    # Verify all saved entries exist in metadata on disk and status endpoint matches canonical/alt URLs
    meta = json.loads(Path(vid_svc.metadata_file).read_text(encoding="utf-8"))
    assert len(meta) == len(sources)
    for src in sources:
        vid_id = saved_ids[src["label"]]["id"]
        assert meta[vid_id]["storage_location"] == "stream_url"
        assert meta[vid_id]["custom_stream_url"].startswith("/api/proxy-video-stream?url=")

    status_resp = client.post(
        "/api/profile-hub/timeline/saved-video-status",
        json={"urls": [src["alt_url"] for src in sources] + ["https://custom-portal.example/watch/unsaved"]},
    )
    assert status_resp.status_code == 200
    items = status_resp.json()["items"]
    assert len(items) == len(sources) + 1
    for idx, src in enumerate(sources):
        assert items[idx] == {"id": saved_ids[src["label"]]["id"], "folder": src["profile_name"]}
    assert items[-1] is None


def test_direct_stream_url_fallback_used_when_resolver_cannot_extract(tmp_path, monkeypatch):
    from src.server import timeline_video_save
    from src.server.profile_hub_execution import ExecutionError

    async def failing_resolve(_video_id, _page_url):
        raise ExecutionError("video_stream_unresolved")

    app, vid_svc, _saver, safety = _build_isolated_saver_app(tmp_path, failing_resolve)
    monkeypatch.setattr(timeline_video_save, "get_content_safety_service", lambda: safety)
    client = TestClient(app)

    for label, prof, vid, direct in (
        ("x", "https://x.com/spacex", "https://x.com/spacex/status/999", "https://video.twimg.com/ext_tw_video/999/pu/vid/1280x720/clip.mp4"),
        ("ig", "https://www.instagram.com/nasa/", "https://www.instagram.com/reel/C999/", "https://scontent.cdninstagram.com/v/reel_999.mp4"),
    ):
        resp = client.post(
            "/api/profile-hub/timeline/save-video",
            json={
                "profile_url": prof,
                "profile_name": f"Creator {label}",
                "video_url": vid,
                "video_id": label,
                "title": f"Direct fallback {label}",
                "stream_url": direct,
            },
        )
        assert resp.status_code == 200, f"{label} fallback failed: {resp.text}"
        saved = json.loads(Path(vid_svc.metadata_file).read_text(encoding="utf-8"))[resp.json()["id"]]
        assert "url=" in saved["custom_stream_url"]
        assert direct.split("://", 1)[1].split("/", 1)[0] in saved["custom_stream_url"]


def test_security_and_safety_invariants_remain_enforced(tmp_path, monkeypatch):
    from src.server import timeline_video_save

    async def fake_resolve(_video_id, _page_url):
        return {"stream_url": "https://cdn.stream.example/video.mp4"}

    app, _vid_svc, _saver, safety = _build_isolated_saver_app(tmp_path, fake_resolve, safety_enabled=True)
    monkeypatch.setattr(timeline_video_save, "get_content_safety_service", lambda: safety)
    client = TestClient(app)

    # Non-HTTPS rejected
    r_http = client.post("/api/profile-hub/timeline/save-video", json={
        "profile_url": "http://example.com/user/a",
        "profile_name": "A",
        "video_url": "https://example.com/watch/1",
        "video_id": "1",
    })
    assert r_http.status_code in (400, 422)

    # Localhost rejected
    r_local = client.post("/api/profile-hub/timeline/save-video", json={
        "profile_url": "https://localhost/user/a",
        "profile_name": "A",
        "video_url": "https://example.com/watch/1",
        "video_id": "1",
    })
    assert r_local.status_code in (400, 422)

    # Bare homepage rejected
    r_home = client.post("/api/profile-hub/timeline/save-video", json={
        "profile_url": "https://example.com/user/a",
        "profile_name": "A",
        "video_url": "https://example.com/",
        "video_id": "1",
    })
    assert r_home.status_code == 409
    assert r_home.json()["detail"] == "unsupported_media_route"

    # Safe Mode blocks NSFW URLs (including stream_url)
    r_nsfw = client.post("/api/profile-hub/timeline/save-video", json={
        "profile_url": "https://example.com/user/a",
        "profile_name": "A",
        "video_url": "https://example.com/watch/nsfw-clip",
        "video_id": "1",
    })
    assert r_nsfw.status_code == 400


def test_timeline_video_resolve_picks_progressive_stream_and_propagates_safe_mode(monkeypatch):
    from fastapi.responses import Response
    from src.server import server

    async def fake_qualities(url: str, referer=None, _t=None):
        payload = {
            "is_hls": False,
            "master_hls_url": None,
            "progressive_stream_url": "/api/proxy-video-stream?url=https%3A%2F%2Fcdn.example%2Fprogressive.mp4&referer=https%3A%2F%2Fx.com%2Fu%2Fstatus%2F1",
            "target_page": url,
            "qualities": [],
            "current_height": 720,
        }
        return Response(content=json.dumps(payload), media_type="application/json")

    monkeypatch.setattr(server, "get_video_stream_qualities", fake_qualities)
    res = asyncio.run(server._timeline_video_resolve("1", "https://x.com/u/status/1"))
    assert res == {"stream_url": "https://cdn.example/progressive.mp4", "height": 720}

    async def blocked_qualities(url: str, referer=None, _t=None):
        raise server.SafeModeBlockedError("nsfw_blocked")

    monkeypatch.setattr(server, "get_video_stream_qualities", blocked_qualities)
    with pytest.raises(server.SafeModeBlockedError):
        asyncio.run(server._timeline_video_resolve("1", "https://x.com/u/status/1"))


def test_select_playable_format_single_dict_and_hls_url_extraction(monkeypatch):
    from src.server import timeline_video_save

    single = {
        "url": "https://cdn.example/direct.mp4",
        "ext": "mp4",
        "acodec": "mp4a.40.2",
        "vcodec": "avc1.4d401f",
        "height": 720,
    }
    assert timeline_video_save.select_playable_format(single)["stream_url"] == "https://cdn.example/direct.mp4"

    webm = {
        "formats": [
            {"url": "https://cdn.example/clip.webm", "ext": "webm", "acodec": "opus", "vcodec": "vp09", "height": 1080}
        ]
    }
    assert timeline_video_save.select_playable_format(webm)["stream_url"] == "https://cdn.example/clip.webm"

    # resolve_progressive_video inspects fmt['url'] for m3u8_native and forwards headers
    seen_headers = {}

    class FakeYDL:
        def __init__(self, opts):
            self.cookiejar = None
        def __enter__(self):
            return self
        def __exit__(self, *args):
            return False
        def extract_info(self, url, download=False):
            return {
                "duration": 42,
                "thumbnail": "https://cdn.example/t.jpg",
                "formats": [
                    {"url": "https://cdn.example/hls/master.m3u8", "protocol": "m3u8_native", "ext": "mp4"},
                ],
            }

    async def fake_fetch_hls(url, headers=None, *, cookie_origin=None):
        seen_headers.update(headers or {})
        return url, "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720,CODECS=\"avc1.4d401f,mp4a.40.2\"\nseg.m3u8\n"

    import yt_dlp
    monkeypatch.setattr(yt_dlp, "YoutubeDL", FakeYDL)
    monkeypatch.setattr(timeline_video_save, "fetch_hls_master", fake_fetch_hls)
    monkeypatch.setattr(
        timeline_video_save,
        "get_content_safety_service",
        lambda: SimpleNamespace(assert_url_allowed=lambda *a, **kw: None, assert_ytdlp_info_allowed=lambda *a, **kw: None),
    )
    resolved = asyncio.run(
        timeline_video_save.resolve_progressive_video(
            "v1",
            "https://portal.example/watch/v1",
            lambda _u, _r: {"User-Agent": "TestUA/1.0", "Referer": "https://portal.example/"},
            lambda *a: None,
        )
    )
    assert resolved["stream_url"] == "https://cdn.example/hls/master.m3u8"
    assert seen_headers.get("User-Agent") == "TestUA/1.0"
    assert seen_headers.get("Referer") == "https://portal.example/"

def test_hls_headers_keep_cookie_on_its_origin_only():
    from src.server.timeline_video_save import _hls_request_headers

    headers = {'Cookie': 'session=fixture', 'User-Agent': 'Fixture', 'Authorization': 'fixture'}
    origin = 'https://media.example/watch'
    assert _hls_request_headers('https://media.example:443/index.m3u8', headers, origin) == {
        'Accept-Encoding': 'identity', 'User-Agent': 'Fixture', 'Cookie': 'session=fixture',
    }
    for url, scope in (
        ('https://cdn.example/index.m3u8', origin),
        ('https://media.example:8443/index.m3u8', origin),
        ('https://media.example/index.m3u8', None),
    ):
        assert _hls_request_headers(url, headers, scope) == {
            'Accept-Encoding': 'identity', 'User-Agent': 'Fixture',
        }
