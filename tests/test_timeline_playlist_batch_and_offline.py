"""Tests for Timeline Playlist batch remove/move and offline video resolution."""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from src.server import profile_hub_library as lib
from src.server.timeline_video_save import TimelineVideoInput, TimelineVideoSaver


def _make_item(key: str, title: str, thumb: str = "https://example.com/t.jpg") -> dict:
    return {
        "key": key,
        "id": key,
        "kind": "video",
        "title": title,
        "thumbnailUrl": thumb,
        "sourceUrl": f"https://example.com/v/{key}",
        "addedAt": 1700000000000,
    }


class _FakeSafety:
    def is_enabled(self) -> bool:
        return False

    def assert_url_allowed(self, *args, **kwargs) -> None:
        return None

    def classify_library_item(self, item: dict):
        verdict = MagicMock()
        verdict.is_nsfw = False
        verdict.to_dict.return_value = {"status": "sfw", "is_nsfw": False}
        return verdict

    def classify_playlist(self, playlist: dict):
        verdict = MagicMock()
        verdict.is_nsfw = False
        verdict.to_dict.return_value = {"status": "sfw", "is_nsfw": False}
        items = list(playlist.get("items") or [])
        return verdict, items, playlist.get("coverUrl") or ""


@pytest.fixture()
def isolated_library(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    pl_file = tmp_path / "profile_hub_playlists.json"
    pl_file.write_text("[]", encoding="utf-8")
    monkeypatch.setattr(lib, "PLAYLISTS_FILE", pl_file)
    fake_safety = _FakeSafety()
    monkeypatch.setattr(
        "src.server.content_safety_service.get_content_safety_service",
        lambda: fake_safety,
    )
    return pl_file


def test_batch_remove_playlist_items(isolated_library: Path):
    created = lib.create_playlist("Source", "desc")["playlist"]
    pid = created["id"]
    lib.set_playlist_item(pid, _make_item("v1", "One", "https://example.com/1.jpg"), True)
    lib.set_playlist_item(pid, _make_item("v2", "Two", "https://example.com/2.jpg"), True)
    r3 = lib.set_playlist_item(pid, _make_item("v3", "Three", "https://example.com/3.jpg"), True)
    keys_by_title = {it["title"]: it["key"] for it in r3["playlist"]["items"]}

    res = lib.batch_remove_playlist_items(pid, [keys_by_title["One"], keys_by_title["Three"]])
    assert res["removedCount"] == 2
    remaining_keys = [it["key"] for it in res["playlist"]["items"]]
    assert remaining_keys == [keys_by_title["Two"]]
    assert res["playlist"]["coverUrl"] == "https://example.com/2.jpg"


def test_batch_remove_rejects_empty(isolated_library: Path):
    created = lib.create_playlist("Source")["playlist"]
    with pytest.raises(ValueError):
        lib.batch_remove_playlist_items(created["id"], [])


def test_batch_move_playlist_items_atomic_and_deduped(isolated_library: Path):
    src = lib.create_playlist("Source")["playlist"]
    dst = lib.create_playlist("Dest")["playlist"]
    lib.set_playlist_item(src["id"], _make_item("v1", "One"), True)
    lib.set_playlist_item(src["id"], _make_item("v2", "Two"), True)
    r3 = lib.set_playlist_item(src["id"], _make_item("v3", "Three"), True)
    keys_by_title = {it["title"]: it["key"] for it in r3["playlist"]["items"]}
    # Pre-existing item in destination to verify deduplication
    lib.set_playlist_item(dst["id"], _make_item("v2", "Two"), True)

    res = lib.batch_move_playlist_items(src["id"], dst["id"], [keys_by_title["One"], keys_by_title["Two"]])
    assert res["movedCount"] == 2
    assert [it["title"] for it in res["playlist"]["items"]] == ["Three"]
    assert sorted(it["title"] for it in res["targetPlaylist"]["items"]) == ["One", "Two"]


def test_batch_move_rejects_same_playlist(isolated_library: Path):
    src = lib.create_playlist("Source")["playlist"]
    with pytest.raises(ValueError):
        lib.batch_move_playlist_items(src["id"], src["id"], ["v1"])


def test_resolve_offline_direct_mp4_and_hls(monkeypatch: pytest.MonkeyPatch):
    fake_safety = _FakeSafety()
    monkeypatch.setattr(
        "src.server.timeline_video_save.get_content_safety_service",
        lambda: fake_safety,
    )

    service = MagicMock()
    async def _fake_resolve(_vid, _page):
        return {"stream_url": "https://cdn.example.com/hls/master.m3u8", "duration_seconds": 42}

    saver = TimelineVideoSaver(
        service,
        sanitize_folder=lambda s: s,
        folder_db=Path(":memory:"),
        resolve=_fake_resolve,
    )

    direct_item = TimelineVideoInput(
        video_id="123",
        video_url="https://example.com/watch/123",
        profile_url="https://example.com/u/alice",
        profile_name="Alice",
        title="Direct MP4",
        stream_url="https://cdn.example.com/media/video.mp4",
    )
    direct = asyncio.run(saver.resolve_offline(direct_item))
    assert direct["is_hls"] is False
    assert direct["mime_type"] == "video/mp4"
    assert "/api/proxy-video-stream?" in direct["proxy_url"]

    hls_item = TimelineVideoInput(
        video_id="456",
        video_url="https://example.com/watch/456",
        profile_url="https://example.com/u/alice",
        profile_name="Alice",
        title="HLS Stream",
        stream_url="https://cdn.example.com/hls/master.m3u8",
    )
    hls = asyncio.run(saver.resolve_offline(hls_item))
    assert hls["is_hls"] is True
    assert hls["mime_type"] == "video/mp4"
    assert "/api/profile-hub/timeline/offline-mp4?" in hls["proxy_url"]

    # Regression test: xHamster master HLS playlists end in "_TPL_.av1.mp4" (no .m3u8 suffix)
    # and MUST NEVER be misclassified as progressive MP4 (which saved a 575-byte #EXTM3U file).
    async def _fake_tpl_resolve(_vid, _page):
        return {
            "stream_url": "https://video-nss-b.xhcdn.com/tok,123/media=hls4/multi=256x144:144p:,1280x720:720p:/026/299/096/_TPL_.av1.mp4",
            "height": 720,
        }

    tpl_saver = TimelineVideoSaver(
        service,
        sanitize_folder=lambda s: s,
        folder_db=Path(":memory:"),
        resolve=_fake_tpl_resolve,
    )
    tpl_item = TimelineVideoInput(
        video_id="789",
        video_url="https://example.com/videos/sample-789",
        profile_url="https://example.com/u/bob",
        profile_name="Bob",
        title="HLS TPL MP4 Regression",
        stream_url=None,
    )
    tpl = asyncio.run(tpl_saver.resolve_offline(tpl_item))
    assert tpl["is_hls"] is True
    assert "/api/profile-hub/timeline/offline-mp4?" in tpl["proxy_url"]


def test_resolve_offline_volatile_cdn_skips_fast_path_and_remuxes_hls(monkeypatch: pytest.MonkeyPatch):
    """Regression: volatile/signed CDN .mp4 URLs must NOT hit the fast path and must re-resolve to offline-mp4."""
    from src.server.timeline_video_save import _VOLATILE_CDN_HOSTS, _is_volatile_cdn_url

    fake_safety = _FakeSafety()
    monkeypatch.setattr(
        "src.server.timeline_video_save.get_content_safety_service",
        lambda: fake_safety,
    )

    service = MagicMock()
    resolve_calls: list[str] = []

    async def _fake_resolve(_vid, page):
        resolve_calls.append(page)
        return {
            "stream_url": "https://cdn.example.com/hls/master.m3u8",
            "duration_seconds": 600,
        }

    saver = TimelineVideoSaver(
        service,
        sanitize_folder=lambda s: s,
        folder_db=Path(":memory:"),
        resolve=_fake_resolve,
    )

    volatile_host_url = "https://" + "pix-fl." + _VOLATILE_CDN_HOSTS[1] + "/videos/original_72798275.mp4"
    assert _is_volatile_cdn_url(volatile_host_url) is True
    assert _is_volatile_cdn_url("https://cdn.example.com/media/video.mp4") is False

    volatile_host_item = TimelineVideoInput(
        video_id="volatile-host-1",
        video_url="https://example.com/watch/123",
        profile_url="https://example.com/u/alice",
        profile_name="Alice",
        title="Volatile CDN Host MP4",
        stream_url=volatile_host_url,
    )
    res = asyncio.run(saver.resolve_offline(volatile_host_item))
    assert len(resolve_calls) == 1
    assert res["is_hls"] is True
    assert res["mime_type"] == "video/mp4"
    assert "/api/profile-hub/timeline/offline-mp4?" in res["proxy_url"]

    # Signed token URL (hdnea= / e=&h=) on a generic CDN must also skip the fast path
    signed_item = TimelineVideoInput(
        video_id="signed-1",
        video_url="https://example.com/watch/123",
        profile_url="https://example.com/u/alice",
        profile_name="Alice",
        title="Signed MP4",
        stream_url="https://cdn.example.com/media/video.mp4" + "?hdnea=st=100~exp=200~hmac=abc",
    )
    res_signed = asyncio.run(saver.resolve_offline(signed_item))
    assert len(resolve_calls) == 2
    assert res_signed["is_hls"] is True
    assert "/api/profile-hub/timeline/offline-mp4?" in res_signed["proxy_url"]

    eh_item = TimelineVideoInput(
        video_id="eh-1",
        video_url="https://example.com/watch/123",
        profile_url="https://example.com/u/alice",
        profile_name="Alice",
        title="Signed E+H MP4",
        stream_url="https://cdn.example.com/media/video.mp4" + "?e=1798244644&h=deadbeef",
    )
    res_eh = asyncio.run(saver.resolve_offline(eh_item))
    assert len(resolve_calls) == 3
    assert res_eh["is_hls"] is True
    assert "/api/profile-hub/timeline/offline-mp4?" in res_eh["proxy_url"]

    # False-positive guards & path-token / proxy-unwrap guards (Backend Auditor checks)
    assert _is_volatile_cdn_url("https://cdn.example.com/media/video.mp4" + "?rehash=0") is False
    assert _is_volatile_cdn_url("https://cdn.example.com/media/video.mp4" + "?regex_exp=1&export=true") is False
    assert _is_volatile_cdn_url("https://cdn.example.com/media/video.mp4" + "?next_token=page1") is False
    assert _is_volatile_cdn_url("https://cdn.example.com/media/video.mp4" + "?e=5&h=720") is False
    assert _is_volatile_cdn_url("https://cdn.example.com/" + "e=1798244644/video.mp4") is True
    assert _is_volatile_cdn_url("/api/profile-hub/timeline/offline-mp4?url=" + volatile_host_url) is True

    # Regression: expired placeholder video (/na.mp4, e.g. Eporner) must NEVER hit fast path
    from src.server.timeline_video_save import _is_placeholder_video_url
    na_url = "https://cdn.example.com/media/" + "na.mp4"
    assert _is_placeholder_video_url(na_url) is True
    assert _is_placeholder_video_url("https://cdn.example.com/media/video.mp4") is False
    na_item = TimelineVideoInput(
        video_id="na-1",
        video_url="https://example.com/watch/123",
        profile_url="https://example.com/u/alice",
        profile_name="Alice",
        title="Expired Placeholder Video",
        stream_url=na_url,
    )
    res_na = asyncio.run(saver.resolve_offline(na_item))
    assert len(resolve_calls) == 4
    assert res_na["is_hls"] is True
    assert "/api/profile-hub/timeline/offline-mp4?" in res_na["proxy_url"]


def test_resolve_offline_gvideo_placeholder_http_410_and_quality_forwarding(monkeypatch: pytest.MonkeyPatch):
    """Regression: gvideo.eporner.com is rejected, SourceVideoUnavailableError returns HTTP 410, and quality params forward."""
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from src.server.timeline_video_save import _is_placeholder_video_url, timeline_video_router
    from src.server.video_playback_diagnostics import SourceVideoUnavailableError

    assert _is_placeholder_video_url("https://gvideo.eporner.com/abc123/abc123.mp4") is True

    fake_safety = _FakeSafety()
    monkeypatch.setattr(
        "src.server.timeline_video_save.get_content_safety_service",
        lambda: fake_safety,
    )

    seen_kwargs: list[dict] = []

    async def _unavail_resolve(_vid, page, preferred_height=None, quality_mode="auto"):
        seen_kwargs.append({"page": page, "preferred_height": preferred_height, "quality_mode": quality_mode})
        if "deleted" in page:
            raise SourceVideoUnavailableError("removed", status_code=410, source_url=page)
        return {
            "stream_url": "https://cdn.example.com/hls/master.m3u8",
            "duration_seconds": 120,
        }

    saver = TimelineVideoSaver(
        MagicMock(),
        sanitize_folder=lambda s: s,
        folder_db=Path(":memory:"),
        resolve=_unavail_resolve,
    )
    app = FastAPI()
    app.include_router(timeline_video_router(saver))
    client = TestClient(app)

    r_410 = client.post(
        "/api/profile-hub/timeline/resolve-offline-video",
        json={
            "video_id": "del-1",
            "video_url": "https://www.eporner.com/video-deleted/clip/",
            "profile_url": "https://www.eporner.com/video-deleted/clip/",
            "profile_name": "Test",
            "title": "Deleted",
            "preferred_height": 720,
            "quality_mode": "cap",
        },
    )
    assert r_410.status_code == 410
    assert r_410.json()["detail"] == "source_unavailable"
    assert seen_kwargs[0]["preferred_height"] == 720
    assert seen_kwargs[0]["quality_mode"] == "cap"

    r_ok = client.post(
        "/api/profile-hub/timeline/resolve-offline-video",
        json={
            "video_id": "ok-1",
            "video_url": "https://www.xvideos.com/video.abc/clip",
            "profile_url": "https://www.xvideos.com/video.abc/clip",
            "profile_name": "Test",
            "title": "Live",
            "preferred_height": 1080,
            "quality_mode": "cap",
        },
    )
    assert r_ok.status_code == 200
    assert "preferred_height=1080" in r_ok.json()["proxy_url"]
    assert "quality_mode=cap" in r_ok.json()["proxy_url"]
