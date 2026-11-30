from __future__ import annotations

import hashlib
import json
import sqlite3
from pathlib import Path
import time

import pytest
from fastapi.testclient import TestClient

from src.agent.copilot_master_agent import CopilotMasterAgent, set_runtime_context
from src.core.models import Album, AlbumImage
from src.server import (
    connector_registry,
    profile_favorites_service,
    profile_hub_library,
    profile_local_service,
    profile_saved_directories_service,
    profile_video_favorites_service,
    server,
)
from src.server.content_safety_service import reset_content_safety_service_for_tests
from src.server.duplicate_album_scan import DuplicateAlbumScanner
from src.server.duplicate_video_scan import DuplicateVideoScanner
from src.server.trash_service import TrashService
from src.server.video_service import SUPPORTED_EXTENSIONS, VideoService


def _make_album(sid: str, title: str, url: str, folder: str = "Geral", images: list[AlbumImage] | None = None) -> Album:
    return Album(
        album_id=sid,
        title=title,
        original_title=title,
        source_page=url,
        folder=folder,
        cover_image_url=f"{url}/cover.jpg",
        images=images
        or [
            AlbumImage(
                position=1,
                thumbnail_url=f"{url}/t1.jpg",
                original_url=f"{url}/1.jpg",
                source_page=url,
            )
        ],
    )


@pytest.fixture
def isolated_library_env(tmp_path, monkeypatch):
    monkeypatch.setenv("IMAGEX_TEST_MODE", "1")
    cfg = tmp_path / "connectors.json"
    cfg.write_text(
        json.dumps(
            {
                "catalogs": [
                    {
                        "id": "cat_sfw",
                        "displayName": "Safe Catalog",
                        "baseUrl": "https://safecat.example",
                        "domains": ["safecat.example"],
                        "contentRating": "sfw",
                    }
                ],
                "forums": [],
                "videoPortals": [
                    {
                        "id": "vp_nsfw",
                        "displayName": "Adult Portal",
                        "canonicalOrigin": "https://portal.example",
                        "domains": ["portal.example"],
                        "contentRating": "nsfw",
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("IMAGEX_CONNECTORS_FILE", str(cfg))
    connector_registry.clear_connector_cache()

    svc = reset_content_safety_service_for_tests(tmp_path / "content_safety.json")

    data_dir = tmp_path / "data"
    albums_dir = data_dir / "albums"
    videos_dir = data_dir / "videos"
    trash_dir = data_dir / "trash"
    cache_dir = data_dir / "cache" / "images"
    downloads_dir = tmp_path / "downloads"
    for d in (albums_dir, videos_dir / "Geral", trash_dir, cache_dir, downloads_dir, data_dir / "knowledge"):
        d.mkdir(parents=True, exist_ok=True)

    vid_svc = VideoService(base_dir=str(videos_dir))
    tr_svc = TrashService(data_dir=str(data_dir))
    from src.learning.knowledge_store import KnowledgeStore

    ks = KnowledgeStore(storage_dir=str(data_dir / "knowledge"))

    monkeypatch.setattr(server, "DATA_DIR", str(data_dir))
    monkeypatch.setattr(server, "ALBUMS_DIR", str(albums_dir))
    monkeypatch.setattr(server, "VIDEOS_DIR", str(videos_dir))
    monkeypatch.setattr(server, "TRASH_DIR", str(trash_dir))
    monkeypatch.setattr(server, "ALBUM_FOLDERS_FILE", str(data_dir / "album_folders.json"))
    monkeypatch.setattr(server, "JOBS_FILE", str(data_dir / "jobs.json"))
    monkeypatch.setattr(server, "_IMAGE_CACHE_DIR", str(cache_dir))
    monkeypatch.setattr(server, "video_service", vid_svc)
    monkeypatch.setattr(server, "trash_service", tr_svc)
    monkeypatch.setattr(server, "knowledge_store", ks)
    monkeypatch.setattr(server, "_get_downloads_dir", lambda: str(downloads_dir))
    monkeypatch.setattr(server, "_reveal_in_explorer", lambda _p: True)
    monkeypatch.setattr(server, "_completed_albums", {})
    monkeypatch.setattr(server, "_disk_album_mtimes", {})
    monkeypatch.setattr(server, "_cached_album_summaries", [])
    monkeypatch.setattr(server, "_summaries_dirty", True)
    monkeypatch.setattr(server, "_active_jobs", {})
    monkeypatch.setattr(server, "_duplicate_album_scanner", DuplicateAlbumScanner(str(albums_dir)))
    monkeypatch.setattr(server, "_duplicate_video_scanner", DuplicateVideoScanner(vid_svc, SUPPORTED_EXTENSIONS))

    # Isolate timeline saver metadata lookup so saved-video-status checks vid_svc
    monkeypatch.setattr(
        server,
        "TimelineVideoSaver",
        server.TimelineVideoSaver,
    )
    server._ensure_content_safety_hooks_registered()

    # Isolate Profile Hub library + favorites stores
    monkeypatch.setattr(profile_hub_library, "WATCH_HISTORY_FILE", data_dir / "ph_history.json")
    monkeypatch.setattr(profile_hub_library, "LIKED_MEDIA_FILE", data_dir / "ph_liked.json")
    monkeypatch.setattr(profile_hub_library, "FAVORITE_MEDIA_FILE", data_dir / "ph_favs.json")
    monkeypatch.setattr(profile_hub_library, "PLAYLISTS_FILE", data_dir / "ph_playlists.json")
    monkeypatch.setattr(profile_favorites_service, "FAVORITES_FILE", data_dir / "fav_profiles.json")
    monkeypatch.setattr(profile_video_favorites_service, "FAVORITES_FILE", data_dir / "fav_videos.json")
    monkeypatch.setattr(profile_saved_directories_service, "DIRECTORIES_FILE", data_dir / "saved_dirs.json")
    monkeypatch.setattr(profile_local_service, "PROFILES_FILE", data_dir / "local_examples.json")

    from src.agent.copilot_master_agent import _RUNTIME_CONTEXT
    prev_runtime_ctx = dict(_RUNTIME_CONTEXT)
    set_runtime_context(
        {
            "completed_albums": server._completed_albums,
            "load_albums_from_disk": server._load_albums_from_disk,
            "video_service": vid_svc,
            "trash_service": tr_svc,
            "active_jobs": server._active_jobs,
            "knowledge_store": ks,
        }
    )

    try:
        yield {
            "client": TestClient(server.app),
            "svc": svc,
            "tmp_path": tmp_path,
            "data_dir": data_dir,
            "albums_dir": albums_dir,
            "videos_dir": videos_dir,
            "cache_dir": cache_dir,
            "downloads_dir": downloads_dir,
            "vid_svc": vid_svc,
            "tr_svc": tr_svc,
            "ks": ks,
        }
    finally:
        _RUNTIME_CONTEXT.clear()
        _RUNTIME_CONTEXT.update(prev_runtime_ctx)
        connector_registry.clear_connector_cache()
        reset_content_safety_service_for_tests(tmp_path / "cleanup.json")


def test_proxy_image_and_video_thumbnail_never_immutable_and_reject_if_none_match_when_locked(isolated_library_env):
    env = isolated_library_env
    client: TestClient = env["client"]
    svc = env["svc"]

    # 1. Seed cached remote image for an NSFW domain
    nsfw_url = "https://portal.example/thumb.jpg"
    uhash = hashlib.sha256(nsfw_url.encode("utf-8")).hexdigest()
    (env["cache_dir"] / f"{uhash}.bin").write_bytes(b"\xff\xd8\xff\xe0" + b"0" * 64)
    (env["cache_dir"] / f"{uhash}.meta.json").write_text(json.dumps({"media_type": "image/jpeg", "etag": '"img-etag-1"'}))

    # 2. Seed local album image local://albums/{sid}/photo.jpg
    alb_sid = "alb_nsfw_local"
    local_dir = env["albums_dir"] / alb_sid
    local_dir.mkdir(parents=True, exist_ok=True)
    (local_dir / "photo.jpg").write_bytes(b"\xff\xd8\xff\xe0" + b"1" * 64)
    alb = _make_album(
        alb_sid,
        "Private Set",
        "https://portal.example/a/1",
        images=[AlbumImage(position=1, original_url=f"local://albums/{alb_sid}/photo.jpg", thumbnail_url=f"local://albums/{alb_sid}/photo.jpg")],
    )
    server._save_album_to_disk(alb_sid, alb)
    server._completed_albums[alb_sid] = alb

    # 3. Seed video thumbnail & trashed video thumbnail fallback
    vid_file = env["videos_dir"] / "Geral" / "nsfw_clip.mp4"
    vid_file.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"x" * 64)
    vid_svc = env["vid_svc"]
    vid_id = "vid_nsfw_1"
    vid_meta = vid_svc._load_metadata()
    vid_meta[vid_id] = {
        "id": vid_id,
        "title": "Portal Clip",
        "folder": "Geral",
        "rel_path": "Geral/nsfw_clip.mp4",
        "source_url": "https://portal.example/v/1",
        "source_origin": "web",
        "file_size_bytes": 80,
    }
    vid_svc._save_metadata(vid_meta)
    from PIL import Image, ImageDraw
    def _write_real_thumb(dest: Path):
        im = Image.new("RGB", (160, 120), (210, 190, 170))
        dr = ImageDraw.Draw(im)
        for i in range(0, 160, 8):
            dr.rectangle([i, i % 60, i + 5, (i % 60) + 40], fill=(40 + i, 220 - (i % 120), 180))
        im.save(dest, format="JPEG", quality=92)

    _write_real_thumb(Path(vid_svc.thumbnails_dir) / f"{vid_id}.jpg")

    # Trashed video thumbnail fallback test
    trashed_vid_id = "vid_trashed_nsfw"
    _write_real_thumb(Path(vid_svc.thumbnails_dir) / f"{trashed_vid_id}.jpg")
    t_meta = env["tr_svc"]._load_meta()
    t_meta[f"trash_vid_{trashed_vid_id}"] = {
        "id": f"trash_vid_{trashed_vid_id}",
        "type": "video",
        "title": "Deleted Clip",
        "original_location": "Geral",
        "deleted_at": "2026-11-29 00:00:00",
        "metadata": {"original_video_id": trashed_vid_id, "source_url": "https://portal.example/v/2"},
    }
    env["tr_svc"]._save_meta(t_meta)

    # Fetch while UNLOCKED -> must NOT return immutable Cache-Control and must provide ETag
    r1 = client.get(f"/api/proxy-image?url={nsfw_url}")
    assert r1.status_code == 200
    assert "immutable" not in r1.headers.get("cache-control", "").lower()
    assert r1.headers.get("cache-control") == "private, no-cache"
    etag1 = r1.headers.get("etag")
    assert etag1

    r_local = client.get(f"/api/proxy-image?url=local://albums/{alb_sid}/photo.jpg")
    assert r_local.status_code == 200
    assert "immutable" not in r_local.headers.get("cache-control", "").lower()
    assert r_local.headers.get("cache-control") == "private, no-cache"
    etag_local = r_local.headers.get("etag")

    r_th = client.get(f"/api/videos/{vid_id}/thumbnail")
    assert r_th.status_code == 200
    assert "immutable" not in r_th.headers.get("cache-control", "").lower()

    # Lock Safe Mode -> conditional If-None-Match MUST return 403 SAFE_MODE_BLOCKED (never 304!)
    svc.toggle(True)

    r1_locked = client.get(f"/api/proxy-image?url={nsfw_url}", headers={"If-None-Match": etag1})
    assert r1_locked.status_code == 403
    assert r1_locked.json()["detail"]["code"] == "SAFE_MODE_BLOCKED"
    assert "no-store" in r1_locked.headers.get("cache-control", "").lower()

    r_local_locked = client.get(f"/api/proxy-image?url=local://albums/{alb_sid}/photo.jpg", headers={"If-None-Match": etag_local})
    assert r_local_locked.status_code == 403
    assert r_local_locked.json()["detail"]["code"] == "SAFE_MODE_BLOCKED"

    r_th_locked = client.get(f"/api/videos/{vid_id}/thumbnail")
    assert r_th_locked.status_code == 403
    assert r_th_locked.json()["detail"]["code"] == "SAFE_MODE_BLOCKED"

    r_tr_th_locked = client.get(f"/api/videos/{trashed_vid_id}/thumbnail")
    assert r_tr_th_locked.status_code == 403
    assert r_tr_th_locked.json()["detail"]["code"] == "SAFE_MODE_BLOCKED"


def test_exports_streams_and_os_fs_endpoints_blocked_when_locked(isolated_library_env):
    env = isolated_library_env
    client: TestClient = env["client"]
    svc = env["svc"]

    alb_sid = "alb_export_nsfw"
    alb = _make_album(alb_sid, "Blocked Gallery", "https://portal.example/a/2")
    server._save_album_to_disk(alb_sid, alb)
    server._completed_albums[alb_sid] = alb

    vid_path = env["videos_dir"] / "Geral" / "hidden_vid.mp4"
    vid_path.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"y" * 64)
    vid_id = "vid_stream_nsfw"
    vid_svc = env["vid_svc"]
    meta = vid_svc._load_metadata()
    meta[vid_id] = {
        "id": vid_id,
        "title": "Blocked Vid",
        "folder": "Geral",
        "rel_path": "Geral/hidden_vid.mp4",
        "source_url": "https://portal.example/v/9",
        "source_origin": "web",
        "file_size_bytes": 80,
    }
    vid_svc._save_metadata(meta)

    tr_id = "trash_vid_stream_nsfw"
    tr_file = Path(env["tr_svc"].trash_videos_dir) / f"{tr_id}.mp4"
    tr_file.parent.mkdir(parents=True, exist_ok=True)
    tr_file.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"z" * 64)
    t_meta = env["tr_svc"]._load_meta()
    t_meta[tr_id] = {
        "id": tr_id,
        "type": "video",
        "title": "Trash Clip",
        "original_location": "Geral",
        "deleted_at": "2026-11-29 01:00:00",
        "metadata": {"original_video_id": "v99", "trash_filename": f"{tr_id}.mp4", "source_url": "https://portal.example/v/10"},
    }
    env["tr_svc"]._save_meta(t_meta)

    svc.toggle(True)

    checks = [
        ("get", f"/api/albums/{alb_sid}/download-zip", None),
        ("get", f"/api/albums/{alb_sid}/export-json", None),
        ("get", f"/api/videos/{vid_id}/stream", None),
        ("get", f"/api/videos/{vid_id}/download", None),
        ("get", f"/api/trash/videos/{tr_id}/stream", None),
        ("post", "/api/system/reveal-file", {"file_path": str(vid_path)}),
        ("post", "/api/system/reveal-file", {"file_path": str(env["albums_dir"] / f"{alb_sid}.json")}),
        ("post", "/api/system/download-to-disk", {"url": "https://portal.example/pic.jpg"}),
        ("post", "/api/system/download-to-disk", {"url": f"/api/albums/{alb_sid}/download-zip"}),
        ("post", "/api/videos/open-folder", {"folder_name": "Geral"}),
    ]
    for method, path, body in checks:
        resp = client.post(path, json=body) if method == "post" else client.get(path)
        assert resp.status_code == 403, f"Expected 403 for {method.upper()} {path}, got {resp.status_code}: {resp.text}"
        assert resp.json()["detail"]["code"] == "SAFE_MODE_BLOCKED"


def test_mixed_folder_and_playlist_preserve_hidden_vs_block_while_locked(isolated_library_env):
    env = isolated_library_env
    client: TestClient = env["client"]
    svc = env["svc"]

    # Mixed Album Folder "MixAlb"
    a_sfw = _make_album("alb_mix_s", "Safe Album", "https://safecat.example/a/1", folder="MixAlb")
    a_nsfw = _make_album("alb_mix_n", "Hidden Album", "https://portal.example/a/1", folder="MixAlb")
    server._save_album_to_disk("alb_mix_s", a_sfw)
    server._save_album_to_disk("alb_mix_n", a_nsfw)
    server._completed_albums.update({"alb_mix_s": a_sfw, "alb_mix_n": a_nsfw})
    server._save_custom_album_folders(["MixAlb"])

    # Mixed Video Folder "MixVid" with physical files on disk
    mix_vid_dir = env["videos_dir"] / "MixVid"
    mix_vid_dir.mkdir(parents=True, exist_ok=True)
    (mix_vid_dir / "safe.mp4").write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"s" * 64)
    (mix_vid_dir / "adult.mp4").write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"n" * 64)
    v_meta = env["vid_svc"]._load_metadata()
    v_meta["vid_mix_s"] = {
        "id": "vid_mix_s",
        "title": "Safe Video",
        "folder": "MixVid",
        "rel_path": "MixVid/safe.mp4",
        "source_url": "https://safecat.example/v/1",
        "source_origin": "web",
        "file_size_bytes": 80,
    }
    v_meta["vid_mix_n"] = {
        "id": "vid_mix_n",
        "title": "Adult Video",
        "folder": "MixVid",
        "rel_path": "MixVid/adult.mp4",
        "source_url": "https://portal.example/v/1",
        "source_origin": "web",
        "file_size_bytes": 80,
    }
    env["vid_svc"]._save_metadata(v_meta)

    # Mixed Playlist
    pl_created = profile_hub_library.create_playlist("MixList", playlist_id="pl_mix")["playlist"]
    profile_hub_library.set_playlist_item(
        pl_created["id"],
        {"id": "it_s", "kind": "video", "title": "Safe", "sourceUrl": "https://safecat.example/v/1", "thumbnailUrl": "https://safecat.example/t.jpg"},
        True,
    )
    profile_hub_library.set_playlist_item(
        pl_created["id"],
        {"id": "it_n", "kind": "video", "title": "Adult", "sourceUrl": "https://portal.example/v/1", "thumbnailUrl": "https://portal.example/t.jpg"},
        True,
    )

    # 1. Under block_while_locked -> deleting mixed containers returns 403 SAFE_MODE_LOCKED
    svc.update_config(policies={"mixedContainerDeletePolicy": "block_while_locked"})
    svc.toggle(True)

    assert client.post("/api/albums/folders/delete", json={"name": "MixAlb"}).status_code == 403
    assert client.delete("/api/videos/folders/MixVid").status_code == 403
    assert client.delete("/api/profile-hub/library/playlists/pl_mix").status_code == 403

    # 2. Switch back to preserve_hidden -> deletes visible SFW parts ONLY, preserving hidden NSFW intact!
    svc.toggle(False)
    svc.update_config(policies={"mixedContainerDeletePolicy": "preserve_hidden"})
    svc.toggle(True)

    r_alb_del = client.post("/api/albums/folders/delete", json={"name": "MixAlb"})
    assert r_alb_del.status_code == 200
    assert server._completed_albums["alb_mix_s"].folder == "Geral"
    assert server._completed_albums["alb_mix_n"].folder == "MixAlb"  # hidden NSFW preserved!

    r_vid_del = client.delete("/api/videos/folders/MixVid")
    assert r_vid_del.status_code == 200
    assert (env["videos_dir"] / "Geral" / "safe.mp4").exists()
    assert (mix_vid_dir / "adult.mp4").exists()  # physical NSFW file preserved!
    raw_v_meta = env["vid_svc"]._load_metadata()
    assert raw_v_meta["vid_mix_n"]["folder"] == "MixVid"

    r_pl_del = client.delete("/api/profile-hub/library/playlists/pl_mix")
    assert r_pl_del.status_code == 200
    # Locked state hides it; unlocking reveals only the preserved hidden NSFW item remains!
    svc.toggle(False)
    st_unlocked = client.get("/api/profile-hub/library/state").json()
    pls = {p["id"]: p for p in st_unlocked["playlists"]}
    assert "pl_mix" in pls
    assert [it["id"] for it in pls["pl_mix"]["items"]] == ["it_n"]


def test_trash_empty_and_jobs_clear_preserve_hidden_nsfw_items(isolated_library_env):
    env = isolated_library_env
    client: TestClient = env["client"]
    svc = env["svc"]

    t_meta = {
        "trash_sfw_1": {
            "id": "trash_sfw_1",
            "type": "photo",
            "title": "Safe Photo",
            "original_location": "Geral",
            "deleted_at": "2026-11-29 01:00:00",
            "file_size_bytes": 100,
            "metadata": {"source_page": "https://safecat.example/a/1"},
        },
        "trash_nsfw_1": {
            "id": "trash_nsfw_1",
            "type": "video",
            "title": "Hidden Trash Video",
            "original_location": "Geral",
            "deleted_at": "2026-11-29 02:00:00",
            "file_size_bytes": 500,
            "metadata": {"source_url": "https://portal.example/v/1", "trash_filename": "hidden_t.mp4"},
        },
    }
    tr_vid = Path(env["tr_svc"].trash_videos_dir) / "hidden_t.mp4"
    tr_vid.parent.mkdir(parents=True, exist_ok=True)
    tr_vid.write_bytes(b"0" * 50)
    env["tr_svc"]._save_meta(t_meta)

    server._active_jobs.clear()
    server._active_jobs["job_sfw_done"] = {"session_id": "job_sfw_done", "url": "https://safecat.example/a/1", "status": "completed", "started_at": "2026-11-29"}
    server._active_jobs["job_nsfw_done"] = {"session_id": "job_nsfw_done", "url": "https://portal.example/a/1", "status": "completed", "started_at": "2026-11-29"}

    svc.toggle(True)
    stats = client.get("/api/trash/stats").json()
    assert stats["total_items"] == 1
    assert len(client.get("/api/trash").json()["items"]) == 1

    assert client.post("/api/trash/empty").status_code == 200
    assert client.post("/api/jobs/clear-finished").status_code == 200

    # Unlocking confirms hidden NSFW trash & job were NOT deleted
    svc.toggle(False)
    unlocked_trash = client.get("/api/trash").json()["items"]
    assert [it["id"] for it in unlocked_trash] == ["trash_nsfw_1"]
    assert tr_vid.exists()
    unlocked_jobs = {j["session_id"] for j in client.get("/api/jobs").json()}
    assert "job_nsfw_done" in unlocked_jobs
    assert "job_sfw_done" not in unlocked_jobs


def test_library_endpoints_counts_duplicates_analytics_and_copilot_filtered(isolated_library_env):
    env = isolated_library_env
    client: TestClient = env["client"]
    svc = env["svc"]

    a_sfw = _make_album("alb_vis_s", "Safe Visible", "https://safecat.example/a/1", folder="SafeFolder")
    a_nsfw = _make_album("alb_hid_n", "Adult Hidden", "https://portal.example/a/1", folder="AdultFolder")
    server._save_album_to_disk("alb_vis_s", a_sfw)
    server._save_album_to_disk("alb_hid_n", a_nsfw)
    server._completed_albums.update({"alb_vis_s": a_sfw, "alb_hid_n": a_nsfw})

    # Seed videos (safe + hidden NSFW stream URL)
    (env["videos_dir"] / "Geral" / "vis.mp4").write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"a" * 64)
    (env["videos_dir"] / "OnlyAdult").mkdir(parents=True, exist_ok=True)
    (env["videos_dir"] / "OnlyAdult" / "hid.mp4").write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"b" * 128)
    v_meta = {
        "v_vis": {"id": "v_vis", "title": "SafeClip", "folder": "Geral", "rel_path": "Geral/vis.mp4", "source_url": "https://safecat.example/v/1", "source_origin": "web", "file_size_bytes": 80},
        "v_hid": {"id": "v_hid", "title": "AdultClip", "folder": "OnlyAdult", "rel_path": "OnlyAdult/hid.mp4", "source_url": "https://portal.example/v/99", "source_origin": "web", "file_size_bytes": 144},
    }
    env["vid_svc"]._save_metadata(v_meta)

    # Seed KnowledgeStore patterns
    from src.learning.knowledge_store import SiteKnowledge
    env["ks"].save_knowledge(SiteKnowledge(domain="safecat.example", primary_containers=[".gal"]))
    env["ks"].save_knowledge(SiteKnowledge(domain="portal.example", primary_containers=[".adult"]))

    # Warm response cache unlocked
    r_unlocked = client.get("/api/albums")
    assert r_unlocked.status_code == 200
    assert r_unlocked.headers["x-total-count"] == "2"

    # Lock Safe Mode -> verify cache busted, X-Total-Count updated, folders/patterns/analytics/saved-status/copilot filtered
    svc.toggle(True)

    r_locked = client.get("/api/albums")
    assert r_locked.status_code == 200
    assert r_locked.headers["x-total-count"] == "1"
    assert [a["session_id"] for a in r_locked.json()] == ["alb_vis_s"]

    r_folders = client.get("/api/albums/folders").json()
    assert r_folders["total_albums"] == 1
    assert all(f["name"] != "AdultFolder" for f in r_folders["folders"])

    r_vids = client.get("/api/videos").json()
    assert [v["id"] for v in r_vids["videos"]] == ["v_vis"]
    assert all(f["name"] != "OnlyAdult" for f in r_vids["folders"])

    r_saved = client.post("/api/profile-hub/timeline/saved-video-status", json={"urls": ["https://portal.example/v/99", "https://safecat.example/v/1"]})
    assert r_saved.status_code == 200
    assert r_saved.json()["items"][0] is None

    pats = [p["domain"] for p in client.get("/api/patterns").json()]
    assert "safecat.example" in pats
    assert "portal.example" not in pats

    analytics = client.get("/api/storage/analytics").json()
    assert analytics["albums"]["total_albums"] == 1
    assert analytics["local_storage"]["videos_count"] == 1

    # Copilot agent tools respect Safe Mode
    import asyncio
    agent = CopilotMasterAgent()
    res_albs, _, _ = asyncio.run(agent.execute_tool("list_albums", {}))
    assert all(a.get("session_id") != "alb_hid_n" and a.get("id") != "alb_hid_n" for a in (res_albs.get("albums") or []))
    res_vids, _, _ = asyncio.run(agent.execute_tool("list_videos", {}))
    assert all(v.get("id") != "v_hid" for v in (res_vids.get("videos") or []))

    # Duplicate scanners skip NSFW files when Safe Mode ON
    # Create identical duplicate NSFW albums & verify scanner returns 0 groups when locked
    d1 = env["albums_dir"] / "dup1"
    d2 = env["albums_dir"] / "dup2"
    d1.mkdir(); d2.mkdir()
    (d1 / "a.jpg").write_bytes(b"IDENTICAL_BYTES_123456")
    (d2 / "a.jpg").write_bytes(b"IDENTICAL_BYTES_123456")
    server._save_album_to_disk("dup1", _make_album("dup1", "D1", "https://portal.example/d1", images=[AlbumImage(position=1, original_url="local://albums/dup1/a.jpg", thumbnail_url="local://albums/dup1/a.jpg")]))
    server._save_album_to_disk("dup2", _make_album("dup2", "D2", "https://portal.example/d2", images=[AlbumImage(position=1, original_url="local://albums/dup2/a.jpg", thumbnail_url="local://albums/dup2/a.jpg")]))
    scan_id = client.post("/api/duplicates/album-scans").json()["scanId"]
    for _ in range(50):
        snap = client.get(f"/api/duplicates/album-scans/{scan_id}").json()
        if snap["status"] != "running":
            break
        time.sleep(0.05)
    assert snap["status"] == "completed"
    assert snap["groups"] == []


def test_dedicated_folder_single_nsfw_and_saved_creator_inheritance(isolated_library_env):
    env = isolated_library_env
    client: TestClient = env["client"]
    svc = env["svc"]

    # Dedicated folder with 1 NSFW + 1 unattributed local video -> entire dedicated folder & sibling hidden.
    # Generic folder "Geral" with 1 NSFW + 1 unattributed local video -> only NSFW video hidden.
    # Folder matching NSFW saved creator -> unattributed video inside is also hidden.
    for fld, fname in [("CreatorDedicated", "v_ded_nsfw.mp4"), ("CreatorDedicated", "v_ded_plain.mp4"), ("Geral", "v_gen_nsfw.mp4"), ("Geral", "v_gen_plain.mp4"), ("SavedCreatorX", "v_sav_plain.mp4")]:
        (env["videos_dir"] / fld).mkdir(parents=True, exist_ok=True)
        (env["videos_dir"] / fld / fname).write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"x" * 64)

    env["vid_svc"]._save_metadata({
        "v_ded_nsfw": {"id": "v_ded_nsfw", "title": "Clip A", "folder": "CreatorDedicated", "rel_path": "CreatorDedicated/v_ded_nsfw.mp4", "source_url": "https://portal.example/v/1", "source_origin": "web", "file_size_bytes": 80},
        "v_ded_plain": {"id": "v_ded_plain", "title": "Video 1", "folder": "CreatorDedicated", "rel_path": "CreatorDedicated/v_ded_plain.mp4", "source_origin": "pc", "file_size_bytes": 80},
        "v_gen_nsfw": {"id": "v_gen_nsfw", "title": "Clip B", "folder": "Geral", "rel_path": "Geral/v_gen_nsfw.mp4", "source_url": "https://portal.example/v/2", "source_origin": "web", "file_size_bytes": 80},
        "v_gen_plain": {"id": "v_gen_plain", "title": "Video 2", "folder": "Geral", "rel_path": "Geral/v_gen_plain.mp4", "source_origin": "pc", "file_size_bytes": 80},
        "v_sav_plain": {"id": "v_sav_plain", "title": "Video 3", "folder": "SavedCreatorX", "rel_path": "SavedCreatorX/v_sav_plain.mp4", "source_origin": "pc", "file_size_bytes": 80},
    })

    from src.server import profile_favorites_service
    profile_favorites_service.save_favorite_profiles([
        {"url": "https://portal.example/users/savedcreatorx", "name": "SavedCreatorX", "handle": "savedcreatorx"}
    ])

    svc.toggle(True)
    r_vids = client.get("/api/videos").json()
    assert [v["id"] for v in r_vids["videos"]] == ["v_gen_plain"]
    folder_names = {f["name"] for f in r_vids["folders"]}
    assert "Geral" in folder_names
    assert "CreatorDedicated" not in folder_names
    assert "SavedCreatorX" not in folder_names

    # Direct stream access to unattributed sibling inside dedicated NSFW folder is also blocked
    assert client.head("/api/videos/v_ded_plain/stream").status_code == 403
    assert client.head("/api/videos/v_gen_plain/stream").status_code == 200

    # Explicit SFW override on the sibling rescues it
    svc.toggle(False)
    svc.set_override("videos", "v_ded_plain", "sfw")
    svc.toggle(True)
    ids_after = {v["id"] for v in client.get("/api/videos").json()["videos"]}
    assert ids_after == {"v_gen_plain", "v_ded_plain"}
