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
