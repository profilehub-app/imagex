"""Targeted unit tests for Plan v4: Safe Mode video gallery, proxy unwrap, provenance, heuristics, and OS hider."""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import quote

from fastapi.testclient import TestClient
import pytest

from src.server import connector_registry, content_safety_service, server
from src.server.content_safety_service import unwrap_internal_proxy_urls
from src.server.content_safety_signals import score_metadata_heuristics
from src.server.duplicate_video_scan import DuplicateVideoScanner
from src.server.os_file_hider import _collect_nsfw_disk_targets
from src.server.timeline_video_save import TimelineVideoSaver
from src.server.video_service import VideoService


def _setup_safety(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    data_dir = tmp_path / "data"
    data_dir.mkdir(parents=True, exist_ok=True)
    safety_file = data_dir / "content_safety.json"
    monkeypatch.setenv("IMAGEX_CONTENT_SAFETY_FILE", str(safety_file))
    monkeypatch.setattr(content_safety_service, "_SINGLETON", None)
    connector_registry.clear_connector_cache()
    svc = content_safety_service.get_content_safety_service()
    svc.set_override("domains", "explicit-portal.example", "nsfw")
    svc.set_override("domains", "portal-cdn.example", "nsfw")
    return data_dir, svc


def test_list_and_get_video_preserve_metadata_and_prefer_disk_stream(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    _, svc = _setup_safety(tmp_path, monkeypatch)
    videos_dir = tmp_path / "custom_videos"
    folder_dir = videos_dir / "Geral"
    folder_dir.mkdir(parents=True, exist_ok=True)
    local_mp4 = folder_dir / "clip_local.mp4"
    local_mp4.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 64)

    vs = VideoService(base_dir=str(videos_dir))
    proxy_url = f"/api/proxy-video-stream?url={quote('https://portal-cdn.example/video.mp4', safe='')}&referer={quote('https://explicit-portal.example/watch/1', safe='')}"
    meta = {
        "vid_local": {
            "id": "vid_local",
            "title": "Vacation Clip",
            "filename": "clip_local.mp4",
            "folder": "Geral",
            "rel_path": "Geral/clip_local.mp4",
            "storage_location": "local",
            "custom_stream_url": proxy_url,
            "safety_origin_hint": "nsfw",
            "timeline_profile_identity": "creator_demo_1",
            "created_at": "2026-12-01 10:00:00",
        },
        "vid_remote": {
            "id": "vid_remote",
            "title": "Remote Clip",
            "folder": "Geral",
            "rel_path": "Geral/remote_vid_remote.mp4",
            "storage_location": "stream_url",
            "custom_stream_url": proxy_url,
            "safety_origin_hint": "nsfw",
            "timeline_profile_identity": "creator_demo_2",
            "created_at": "2026-12-02 10:00:00",
        },
    }
    vs._save_metadata(meta)

    listed_all = vs.list_all_videos(include_hidden=True)
    by_id = {v["id"]: v for v in listed_all}
    assert by_id["vid_local"]["stream_url"] == "/api/videos/vid_local/stream"
    assert by_id["vid_local"]["custom_stream_url"] == proxy_url
    assert by_id["vid_local"]["safety_origin_hint"] == "nsfw"
    assert by_id["vid_local"]["timeline_profile_identity"] == "creator_demo_1"
    assert by_id["vid_local"]["contentSafety"]["isNsfw"] is True

    assert by_id["vid_remote"]["stream_url"] == proxy_url
    assert by_id["vid_remote"]["custom_stream_url"] == proxy_url
    assert by_id["vid_remote"]["safety_origin_hint"] == "nsfw"
    assert by_id["vid_remote"]["timeline_profile_identity"] == "creator_demo_2"

    reg_only = {v["id"]: v for v in vs.list_all_videos(_registration_only=True, include_hidden=True)}
    for vid_key, ident in (("vid_local", "creator_demo_1"), ("vid_remote", "creator_demo_2")):
        assert reg_only[vid_key]["custom_stream_url"] == proxy_url
        assert reg_only[vid_key]["safety_origin_hint"] == "nsfw"
        assert reg_only[vid_key]["timeline_profile_identity"] == ident

    fetched = vs.get_video_by_id("vid_local")
    assert fetched is not None
    assert fetched["stream_url"] == "/api/videos/vid_local/stream"
    assert fetched["safety_origin_hint"] == "nsfw"
    assert fetched["timeline_profile_identity"] == "creator_demo_1"
    assert fetched["custom_stream_url"] == proxy_url
    assert fetched["contentSafety"]["isNsfw"] is True

    # Under Safe Mode ON, both are hidden via preserved provenance / unwrapped proxy
    svc.toggle(True)
    assert vs.list_all_videos(include_hidden=False) == []


def test_unwrap_internal_proxy_urls_across_safety_surfaces(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    _, svc = _setup_safety(tmp_path, monkeypatch)

    inner = f"/api/proxy-video-stream?url={quote('https://portal-cdn.example/stream.mp4', safe='')}&referer={quote('https://explicit-portal.example/watch/42', safe='')}"
    nested = f"/api/profile-hub/timeline/offline-mp4?url={quote(inner, safe='')}"
    unwrapped = unwrap_internal_proxy_urls(nested)
    assert "https://portal-cdn.example/stream.mp4" in unwrapped
    assert "https://explicit-portal.example/watch/42" in unwrapped
    assert unwrap_internal_proxy_urls("/api/videos/abc/stream") == []
    assert unwrap_internal_proxy_urls("local://albums/x/1.jpg") == []

    # classify_video inspects snake_case stream_url even with Safe Mode unattributed policy enabled
    svc.update_config(policies={"hideUnattributedLocalMedia": True})
    verdict_video = svc.classify_video({"id": "v1", "title": "Neutral", "folder": "Geral", "stream_url": nested})
    assert verdict_video.is_nsfw is True
    assert verdict_video.reason != "unattributed_local_media"

    # classify_album unwraps proxy cover/source
    proxy_img = f"/api/proxy-image?url={quote('https://portal-cdn.example/cover.jpg', safe='')}&referer={quote('https://explicit-portal.example/gallery/9', safe='')}"
    verdict_album = svc.classify_album({"id": "a1", "title": "Neutral", "folder": "Geral", "source_page": proxy_img})
    assert verdict_album.is_nsfw is True
    assert verdict_album.reason != "unattributed_local_media"

    # classify_library_item unwraps custom_stream_url/stream_url and respects safety_origin_hint
    assert svc.classify_library_item({"id": "l1", "title": "Neutral", "stream_url": nested}).is_nsfw is True
    assert svc.classify_library_item({"id": "l2", "title": "Neutral", "safety_origin_hint": "nsfw"}).is_nsfw is True

    # classify_trash_item unwraps nested proxy and respects safety_origin_hint
    assert svc.classify_trash_item({
        "id": "t1",
        "type": "video",
        "title": "Neutral",
        "metadata": {"custom_stream_url": nested},
    }).is_nsfw is True
    assert svc.classify_trash_item({
        "id": "t2",
        "type": "video",
        "title": "Neutral",
        "metadata": {"safety_origin_hint": "nsfw"},
    }).is_nsfw is True

    # Router _unrated_external_hosts & audit-visible treat proxied external URLs as attributed
    unrated_proxy = f"/api/proxy-video-stream?url={quote('https://safe-news.example/video.mp4', safe='')}"
    monkeypatch.setattr(
        "src.server.content_safety_router._gather_library_snapshot",
        lambda: ([], [{"id": "v_ok", "title": "News", "folder": "Geral", "stream_url": unrated_proxy}], [], {}),
    )
    client = TestClient(server.app)
    resp = client.get("/api/content-safety/audit-visible")
    assert resp.status_code == 200
    body = resp.json()
    assert body["videoFolders"][0]["unattributedCount"] == 0
    assert any(entry["host"] == "safe-news.example" for entry in body["unratedHosts"])


def test_update_metadata_and_timeline_save_persist_safety_origin_hint(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    _, svc = _setup_safety(tmp_path, monkeypatch)
    videos_dir = tmp_path / "videos"
    vs = VideoService(base_dir=str(videos_dir))
    proxy_url = f"/api/proxy-video-stream?url={quote('https://portal-cdn.example/clip.mp4', safe='')}"

    vs._update_single_metadata(
        vid_id="v_meta",
        file_path=None,
        title="Clip",
        folder="Geral",
        stream_url=proxy_url,
    )
    saved_meta = vs._load_metadata()["v_meta"]
    assert saved_meta["safety_origin_hint"] == "nsfw"

    async def _fake_resolve(source_id: str, video_url: str):
        return {"stream_url": "https://portal-cdn.example/99.mp4", "duration_seconds": 12.0}

    saver = TimelineVideoSaver(vs, _fake_resolve, lambda name: name, tmp_path / "folders.sqlite3")
    item = SimpleNamespace(
        profile_name="Demo Creator",
        profile_url="https://explicit-portal.example/creator/demo",
        video_url="https://explicit-portal.example/watch/99",
        stream_url="https://portal-cdn.example/99.mp4",
        title="Saved Clip",
        thumbnail_url="https://portal-cdn.example/99.jpg",
    )

    monkeypatch.setattr(saver, "validate", lambda it: None)
    monkeypatch.setattr(
        "src.server.timeline_video_save.video_identity",
        lambda u: ("host:explicit-portal.example", "99") if "99" in str(u) else None,
    )
    monkeypatch.setattr(
        "src.server.timeline_video_save.identity_url",
        lambda u: "https://explicit-portal.example/creator/demo",
    )
    monkeypatch.setattr(
        "src.server.timeline_video_save.https_url",
        lambda u: u,
    )
    monkeypatch.setattr(
        saver,
        "reserve_folder",
        lambda p_key, p_name, cur: "Demo Creator",
    )
    monkeypatch.setattr(saver, "remember_folder_identity", lambda p_key, target: None)
    svc.toggle(False)
    res = asyncio.run(saver.save(item))
    assert res["already_saved"] is False
    saved_timeline = vs._load_metadata()[res["id"]]
    assert saved_timeline["safety_origin_hint"] == "nsfw"


def test_duplicate_video_scan_uses_service_and_nsfw_creator_folders(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    _, svc = _setup_safety(tmp_path, monkeypatch)
    videos_dir = tmp_path / "videos"
    vs = VideoService(base_dir=str(videos_dir))
    monkeypatch.setattr(
        vs,
        "_load_safety_helpers",
        lambda: (
            {},
            [{"name": "BlockedCreator", "url": "https://explicit-portal.example/blocked", "folder": "BlockedCreator"}],
        ),
    )
    monkeypatch.setattr(
        vs,
        "get_video_by_id",
        lambda vid_id: {
            "id": vid_id,
            "title": "Untitled",
            "folder": "BlockedCreator" if vid_id == "v1" else "SafeFolder",
            "rel_path": f"x/{vid_id}.mp4",
        },
    )
    svc.toggle(True)
    scanner = DuplicateVideoScanner(vs)
    groups = [{"id": "g1", "videoIds": ["v1", "v2"]}]
    # Should not raise AttributeError: self.video_service
    assert scanner._filter_groups_for_safe_mode(groups) == []


def test_surgical_heuristics_positives_and_anti_false_positives():
    positives = (
        "ass to mouth",
        "rough sex compilation",
        "gets fucked hard",
        "piss my ass",
        "cum sluts",
        "cum loving",
        "cum shots",
        "dando o cu",
        "pau na bunda",
        "paus enormes",
        "buracos de pau",
        "tetuda linda",
        "tetudas",
        "stepsis prank",
        "fappening leak",
    )
    for title in positives:
        hit, reason = score_metadata_heuristics(title=title)
        assert hit is True, f"Expected NSFW match for {title!r}, got reason={reason!r}"

    negatives = (
        "BBC News World Report",
        "Fotografia Amadora em RAW",
        "GoPro POV Raw Mountain Bike Riding",
        "Clip analized",
        "Paisagem de montanha",
    )
    for title in negatives:
        hit, reason = score_metadata_heuristics(title=title)
        assert hit is False, f"Unexpected NSFW match for {title!r}, got reason={reason!r}"


def test_os_file_hider_respects_custom_videos_dir(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    data_dir, svc = _setup_safety(tmp_path, monkeypatch)
    custom_videos = tmp_path / "exe_dir" / "data" / "videos"
    nsfw_folder = custom_videos / "ExplicitSet"
    thumbs_dir = custom_videos / ".thumbnails"
    nsfw_folder.mkdir(parents=True, exist_ok=True)
    thumbs_dir.mkdir(parents=True, exist_ok=True)
    vid_file = nsfw_folder / "clip.mp4"
    thumb_file = thumbs_dir / "v_nsfw.jpg"
    vid_file.write_bytes(b"video")
    thumb_file.write_bytes(b"jpg")

    targets, _, nomedia_dirs = _collect_nsfw_disk_targets(
        svc,
        data_dir=data_dir,
        config_dir=tmp_path / "config",
        videos_dir=custom_videos,
        albums=[],
        videos=[{
            "id": "v_nsfw",
            "title": "Clip",
            "folder": "ExplicitSet",
            "rel_path": "ExplicitSet/clip.mp4",
            "full_path": str(vid_file),
            "source_url": "https://explicit-portal.example/watch/1",
        }],
        trash_items=[],
        favorite_profiles=[],
        creator_folder_map={},
    )
    assert nsfw_folder in targets
    assert vid_file in targets
    assert thumb_file in targets
    assert thumbs_dir in nomedia_dirs


def test_visual_classifier_tmp_path_isolation(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    data_dir, svc = _setup_safety(tmp_path, monkeypatch)
    svc.update_config(policies={"visualClassifierEnabled": True})

    prod_base = tmp_path / "prod_app"
    prod_videos = prod_base / "data" / "videos"
    prod_thumbs = prod_videos / ".thumbnails"
    prod_thumbs.mkdir(parents=True, exist_ok=True)
    prod_thumb = prod_thumbs / "v_iso.jpg"
    prod_thumb.write_bytes(b"fake-jpg")

    monkeypatch.setattr("src.server.video_service.VIDEOS_DIR", str(prod_videos))
    checked_paths: list[str] = []

    def _fake_get_cached_verdict(path: Path, threshold: float = 0.80):
        checked_paths.append(str(path))
        return Path(path).resolve() == prod_thumb.resolve()

    monkeypatch.setattr(
        "src.server.content_safety_visual.get_visual_classifier",
        lambda base_dir: SimpleNamespace(get_cached_verdict=_fake_get_cached_verdict),
    )

    # (a) Isolated state_path in tmp_path MUST NOT consult prod_videos/.thumbnails
    verdict_iso = svc.classify_video({"id": "v_iso", "title": "Safe Clip", "folder": "Geral"})
    assert verdict_iso.is_nsfw is False
    assert all(Path(p).resolve() != prod_thumb.resolve() for p in checked_paths)

    # (b) When state_path matches runtime_paths.get_app_base_dir()/data/content_safety.json,
    #     fallback MUST consult VIDEOS_DIR/.thumbnails
    checked_paths.clear()
    monkeypatch.setattr("src.core.runtime_paths.get_app_base_dir", lambda: prod_base)
    prod_state = prod_base / "data" / "content_safety.json"
    monkeypatch.setenv("IMAGEX_CONTENT_SAFETY_FILE", str(prod_state))
    monkeypatch.setattr(content_safety_service, "_SINGLETON", None)
    prod_svc = content_safety_service.get_content_safety_service()
    prod_svc.update_config(policies={"visualClassifierEnabled": True})
    verdict_prod = prod_svc.classify_video({"id": "v_iso", "title": "Safe Clip", "folder": "Geral"})
    assert verdict_prod.is_nsfw is True
    assert any(Path(p).resolve() == prod_thumb.resolve() for p in checked_paths)


def test_unwrap_scheme_validation_and_referer_heuristics(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    _, svc = _setup_safety(tmp_path, monkeypatch)

    # Reject non-http(s) non-proxy strings
    assert unwrap_internal_proxy_urls("ftp://files.example/video.mp4") == []
    assert unwrap_internal_proxy_urls("file:///C:/Videos/test.mp4") == []
    assert unwrap_internal_proxy_urls("not-a-url") == []

    # Accept uppercase HTTPS:// inside proxy query params
    upper_proxy = f"/api/proxy-video-stream?url={quote('HTTPS://portal-cdn.example/clip.mp4', safe='')}"
    assert unwrap_internal_proxy_urls(upper_proxy) == ["HTTPS://portal-cdn.example/clip.mp4"]

    # Explicit term present ONLY in referer= must still hit metadata heuristics
    referer_only_proxy = (
        f"/api/proxy-video-stream?url={quote('https://opaque-cdn.example/12345.mp4', safe='')}"
        f"&referer={quote('https://safe-host.example/watch/rough-sex-clip', safe='')}"
    )
    verdict = svc.classify_video({"id": "v_ref", "title": "Neutral", "folder": "Geral", "stream_url": referer_only_proxy})
    assert verdict.is_nsfw is True
    assert verdict.source == "heuristic"


def test_batch_override_endpoint_marks_multiple_local_videos_atomically(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    _, svc = _setup_safety(tmp_path, monkeypatch)
    emitted_events: list[dict] = []
    svc.register_state_change_hook(lambda evt: emitted_events.append(evt))

    client = TestClient(server.app)
    rev_before = svc.get_revision()
    local_ids = ["local_v1", "local_v2", "local_v3", "local_v2", "   "]

    resp = client.put(
        "/api/content-safety/overrides/batch",
        json={"entityType": "videos", "entityIds": local_ids, "state": "nsfw"},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["entityType"] == "videos"
    assert body["entityIds"] == ["local_v1", "local_v2", "local_v3"]
    assert body["count"] == 3
    assert body["state"] == "nsfw"
    assert body["revision"] == rev_before + 1
    assert len(emitted_events) == 1

    # All three local unattributed videos are immediately classified as NSFW
    for vid in ("local_v1", "local_v2", "local_v3"):
        verdict = svc.classify_video({"id": vid, "title": "Local Clip", "folder": "Geral"})
        assert verdict.is_nsfw is True
        assert verdict.explicit_state == "nsfw"

    # Under Safe Mode ON, state="sfw" and state="auto" are rejected with 403, while "nsfw" is allowed
    svc.toggle(True)
    emitted_events.clear()
    for forbidden_state in ("sfw", "auto"):
        blocked = client.put(
            "/api/content-safety/overrides/batch",
            json={"entityType": "videos", "entityIds": ["local_v4"], "state": forbidden_state},
        )
        assert blocked.status_code == 403

    allowed = client.put(
        "/api/content-safety/overrides/batch",
        json={"entityType": "videos", "entityIds": ["local_v4", "local_v5"], "state": "nsfw"},
    )
    assert allowed.status_code == 200
    assert allowed.json()["count"] == 2
    assert len(emitted_events) == 1
    for vid in ("local_v4", "local_v5"):
        assert svc.classify_video({"id": vid, "title": "Local Clip", "folder": "Geral"}).is_nsfw is True

    # Empty entityIds yields HTTP 400
    empty_resp = client.put(
        "/api/content-safety/overrides/batch",
        json={"entityType": "videos", "entityIds": ["   "], "state": "nsfw"},
    )
    assert empty_resp.status_code == 400
