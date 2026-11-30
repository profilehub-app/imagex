from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from src.agent.copilot_master_agent import _RUNTIME_CONTEXT, set_runtime_context
from src.core.models import Album, AlbumImage
from src.learning.knowledge_store import KnowledgeStore, SiteKnowledge
from src.server import (
    connector_registry,
    profile_favorites_service,
    profile_hub_library,
    profile_local_service,
    profile_saved_directories_service,
    profile_video_favorites_service,
    server,
)
from src.server.content_safety_service import (
    ContentSafetyService,
    reset_content_safety_service_for_tests,
)
from src.server.duplicate_album_scan import DuplicateAlbumScanner
from src.server.duplicate_video_scan import DuplicateVideoScanner
from src.server.os_file_hider import (
    FILE_ATTRIBUTE_HIDDEN,
    FILE_ATTRIBUTE_SYSTEM,
    get_win_attributes,
    is_os_hiding_supported,
)
from src.server.trash_service import TrashService
from src.server.video_service import SUPPORTED_EXTENSIONS, VideoService


def _make_album(sid: str, title: str, url: str, folder: str = "Geral", cover_url: str | None = None) -> Album:
    return Album(
        album_id=sid,
        title=title,
        original_title=title,
        source_page=url,
        folder=folder,
        cover_image_url=cover_url or f"{url}/cover.jpg",
        images=[
            AlbumImage(
                position=1,
                thumbnail_url=cover_url or f"{url}/t1.jpg",
                original_url=cover_url or f"{url}/1.jpg",
                source_page=url,
            )
        ],
    )


def _seed_cached_image(cache_dir: Path, url: str, etag: str) -> None:
    uhash = hashlib.sha256(url.encode("utf-8")).hexdigest()
    (cache_dir / f"{uhash}.bin").write_bytes(b"\xff\xd8\xff\xe0" + b"0" * 128)
    (cache_dir / f"{uhash}.meta.json").write_text(
        json.dumps({"media_type": "image/jpeg", "etag": etag}),
        encoding="utf-8",
    )


@pytest.fixture
def e2e_env(tmp_path, monkeypatch):
    from src.core import runtime_paths

    monkeypatch.setenv("IMAGEX_TEST_MODE", "1")
    monkeypatch.setenv("IMAGEX_TEST_OS_RECONCILE", "1")
    monkeypatch.setattr(runtime_paths, "get_app_base_dir", lambda: tmp_path)
    (tmp_path / "config").mkdir(parents=True, exist_ok=True)
    cfg = tmp_path / "config" / "connectors.json"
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
                        "displayName": "Restricted Portal",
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

    safety_file = tmp_path / "data" / "content_safety.json"
    svc = reset_content_safety_service_for_tests(safety_file)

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

    monkeypatch.setattr(profile_hub_library, "WATCH_HISTORY_FILE", data_dir / "ph_history.json")
    monkeypatch.setattr(profile_hub_library, "LIKED_MEDIA_FILE", data_dir / "ph_liked.json")
    monkeypatch.setattr(profile_hub_library, "FAVORITE_MEDIA_FILE", data_dir / "ph_favs.json")
    monkeypatch.setattr(profile_hub_library, "PLAYLISTS_FILE", data_dir / "ph_playlists.json")
    monkeypatch.setattr(profile_favorites_service, "FAVORITES_FILE", data_dir / "fav_profiles.json")
    monkeypatch.setattr(profile_video_favorites_service, "FAVORITES_FILE", data_dir / "fav_videos.json")
    monkeypatch.setattr(profile_saved_directories_service, "DIRECTORIES_FILE", data_dir / "saved_dirs.json")
    monkeypatch.setattr(profile_local_service, "PROFILES_FILE", data_dir / "local_examples.json")

    server._ensure_content_safety_hooks_registered()

    prev_ctx = dict(_RUNTIME_CONTEXT)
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
            "safety_file": safety_file,
            "data_dir": data_dir,
            "albums_dir": albums_dir,
            "videos_dir": videos_dir,
            "cache_dir": cache_dir,
            "vid_svc": vid_svc,
            "tr_svc": tr_svc,
            "ks": ks,
        }
    finally:
        _RUNTIME_CONTEXT.clear()
        _RUNTIME_CONTEXT.update(prev_ctx)
        connector_registry.clear_connector_cache()
        reset_content_safety_service_for_tests(tmp_path / "cleanup.json")


def test_safe_mode_full_lifecycle_os_hiding_policies_and_restore(e2e_env):
    env = e2e_env
    client: TestClient = env["client"]
    svc = env["svc"]
    data_dir: Path = env["data_dir"]
    videos_dir: Path = env["videos_dir"]

    # 1. Seed SFW + NSFW albums (SFW, all-NSFW folder, mixed Geral, and rescue candidate)
    rescue_cover = "https://portal.example/rescue/cover.jpg"
    _seed_cached_image(env["cache_dir"], rescue_cover, '"etag-rescue"')
    nsfw_img_url = "https://portal.example/nsfw/cover.jpg"
    _seed_cached_image(env["cache_dir"], nsfw_img_url, '"etag-nsfw"')

    alb_sfw = _make_album("alb_sfw", "Nature Set", "https://safecat.example/a/1", folder="Geral")
    alb_priv = _make_album("alb_priv", "Private Gallery", "https://portal.example/a/2", folder="PrivateAlb")
    alb_mix = _make_album("alb_mix", "Mixed Folder Hidden", "https://portal.example/a/3", folder="Geral", cover_url=nsfw_img_url)
    alb_rescue = _make_album("alb_rescue", "Artistic Rescue", "https://portal.example/a/4", folder="Geral", cover_url=rescue_cover)

    for a in (alb_sfw, alb_priv, alb_mix, alb_rescue):
        server._save_album_to_disk(a.album_id, a)
        server._completed_albums[a.album_id] = a
    server._save_custom_album_folders(["PrivateAlb", "Geral"])

    # 2. Seed SFW + NSFW videos in Geral (mixed), PrivateVid (all-NSFW), and empty disk-only EmptyNSFW
    (videos_dir / "PrivateVid").mkdir(parents=True, exist_ok=True)
    (videos_dir / "EmptyNSFW").mkdir(parents=True, exist_ok=True)
    vid_sfw_path = videos_dir / "Geral" / "sfw_clip.mp4"
    vid_mix_nsfw_path = videos_dir / "Geral" / "nsfw_in_geral.mp4"
    vid_priv_path = videos_dir / "PrivateVid" / "priv_clip.mp4"
    for vp in (vid_sfw_path, vid_mix_nsfw_path, vid_priv_path):
        vp.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"v" * 64)

    env["vid_svc"]._save_metadata(
        {
            "vid_sfw": {
                "id": "vid_sfw",
                "title": "SFW Clip",
                "folder": "Geral",
                "rel_path": "Geral/sfw_clip.mp4",
                "source_url": "https://safecat.example/v/1",
                "source_origin": "web",
                "file_size_bytes": 80,
            },
            "vid_mix_nsfw": {
                "id": "vid_mix_nsfw",
                "title": "Hidden Geral Clip",
                "folder": "Geral",
                "rel_path": "Geral/nsfw_in_geral.mp4",
                "source_url": "https://portal.example/v/2",
                "source_origin": "web",
                "file_size_bytes": 80,
            },
            "vid_priv": {
                "id": "vid_priv",
                "title": "Private Folder Clip",
                "folder": "PrivateVid",
                "rel_path": "PrivateVid/priv_clip.mp4",
                "source_url": "https://portal.example/v/3",
                "source_origin": "web",
                "file_size_bytes": 80,
            },
        }
    )

    # 3. Seed playlists (all-NSFW + mixed), history, likes, favorites, trash, jobs, and knowledge patterns
    profile_hub_library.PLAYLISTS_FILE.write_text(
        json.dumps(
            [
                {
                    "id": "pl_nsfw",
                    "name": "Hidden Playlist",
                    "items": [{"id": "it_p1", "sourceUrl": "https://portal.example/v/10", "title": "P1"}],
                },
                {
                    "id": "pl_mix",
                    "name": "Mixed Playlist",
                    "items": [
                        {"id": "it_s", "kind": "video", "sourceUrl": "https://safecat.example/v/1", "title": "Safe Item"},
                        {"id": "it_n", "kind": "video", "sourceUrl": "https://portal.example/v/2", "title": "Hidden Item"},
                    ],
                },
            ]
        ),
        encoding="utf-8",
    )
    profile_hub_library.WATCH_HISTORY_FILE.write_text(
        json.dumps(
            [
                {"id": "h_s", "kind": "video", "sourceUrl": "https://safecat.example/v/1", "title": "Safe H", "watchedAt": 1},
                {"id": "h_n", "kind": "video", "sourceUrl": "https://portal.example/v/2", "title": "Hidden H", "watchedAt": 2},
            ]
        ),
        encoding="utf-8",
    )
    profile_hub_library.LIKED_MEDIA_FILE.write_text(
        json.dumps(
            [
                {"id": "l_s", "kind": "video", "sourceUrl": "https://safecat.example/v/1", "title": "Safe L"},
                {"id": "l_n", "kind": "video", "sourceUrl": "https://portal.example/v/2", "title": "Hidden L"},
            ]
        ),
        encoding="utf-8",
    )
    profile_hub_library.FAVORITE_MEDIA_FILE.write_text(
        json.dumps(
            [
                {"id": "f_s", "kind": "video", "sourceUrl": "https://safecat.example/v/1", "title": "Safe F"},
                {"id": "f_n", "kind": "video", "sourceUrl": "https://portal.example/v/2", "title": "Hidden F"},
            ]
        ),
        encoding="utf-8",
    )
    profile_favorites_service.FAVORITES_FILE.write_text(
        json.dumps(
            [
                {"url": "https://safecat.example/creator/a", "name": "Creator A"},
                {"url": "https://portal.example/creator/b", "name": "Creator B"},
            ]
        ),
        encoding="utf-8",
    )
    profile_saved_directories_service.DIRECTORIES_FILE.write_text(
        json.dumps(
            [
                {"id": "d_s", "name": "Safe Dir", "url": "https://safecat.example/dir"},
                {"id": "d_n", "name": "Hidden Dir", "url": "https://portal.example/dir"},
            ]
        ),
        encoding="utf-8",
    )

    tr_nsfw_file = Path(env["tr_svc"].trash_videos_dir) / "hid_tr.mp4"
    tr_nsfw_file.parent.mkdir(parents=True, exist_ok=True)
    tr_nsfw_file.write_bytes(b"tr" * 20)
    env["tr_svc"]._save_meta(
        {
            "tr_s": {
                "id": "tr_s",
                "type": "photo",
                "title": "Safe Trash",
                "original_location": "Geral",
                "deleted_at": "2026-11-29 00:00:00",
                "metadata": {"source_page": "https://safecat.example/a/1"},
            },
            "tr_n": {
                "id": "tr_n",
                "type": "video",
                "title": "Hidden Trash",
                "original_location": "PrivateVid",
                "deleted_at": "2026-11-29 01:00:00",
                "metadata": {"source_url": "https://portal.example/v/3", "trash_filename": "hid_tr.mp4"},
            },
        }
    )
    server._active_jobs["job_s"] = {"session_id": "job_s", "url": "https://safecat.example/a/1", "status": "completed"}
    server._active_jobs["job_n"] = {"session_id": "job_n", "url": "https://portal.example/a/2", "status": "completed"}
    env["ks"].save_knowledge(SiteKnowledge(domain="safecat.example", primary_containers=[".s"]))
    env["ks"].save_knowledge(SiteKnowledge(domain="portal.example", primary_containers=[".n"]))

    # Warm ETag BEFORE locking
    r_pre = client.get(f"/api/proxy-image?url={nsfw_img_url}")
    assert r_pre.status_code == 200
    nsfw_etag = r_pre.headers.get("etag", '"etag-nsfw"')

    # Mark EmptyNSFW physical folder as NSFW via API before locking
    assert (
        client.put(
            "/api/content-safety/override",
            json={"entityType": "videoFolders", "entityId": "EmptyNSFW", "state": "nsfw"},
        ).status_code
        == 200
    )

    # 4. Set PIN, startLockedOnBoot=True, and toggle Safe Mode ON
    cfg_resp = client.post(
        "/api/content-safety/config",
        json={
            "newPin": "2468",
            "startLockedOnBoot": True,
            "policies": {
                "osFileHidingMode": "hidden_and_system",
                "allowRemoteAssetsForSafeOverrides": True,
                "mixedContainerDeletePolicy": "preserve_hidden",
            },
        },
    )
    assert cfg_resp.status_code == 200
    assert client.post("/api/content-safety/toggle", json={"enabled": True}).status_code == 200

    # Verify startLockedOnBoot=True boots directly into locked state on a fresh service instance
    boot_svc = ContentSafetyService(env["safety_file"])
    assert boot_svc.get_status_payload()["enabled"] is True

    # 5. Locked assertions across every API surface
    albs_locked = client.get("/api/albums")
    assert albs_locked.status_code == 200
    assert albs_locked.headers["x-total-count"] == "1"
    assert [a["session_id"] for a in albs_locked.json()] == ["alb_sfw"]

    alb_folders_locked = {f["name"] for f in client.get("/api/albums/folders").json()["folders"]}
    assert "PrivateAlb" not in alb_folders_locked

    vids_locked = client.get("/api/videos").json()
    assert [v["id"] for v in vids_locked["videos"]] == ["vid_sfw"]
    vid_folder_names_locked = {f["name"] for f in vids_locked["folders"]}
    assert "PrivateVid" not in vid_folder_names_locked
    assert "EmptyNSFW" not in vid_folder_names_locked

    lib_locked = client.get("/api/profile-hub/library/state").json()
    assert [p["id"] for p in lib_locked["playlists"]] == ["pl_mix"]
    assert [it["id"] for it in lib_locked["playlists"][0]["items"]] == ["it_s"]
    assert [h["id"] for h in lib_locked["history"]] == ["h_s"]
    assert [l["id"] for l in lib_locked["liked"]] == ["l_s"]
    assert [f["id"] for f in lib_locked["favorites"]] == ["f_s"]

    assert len(client.get("/api/profile-hub/favorites").json()["favorites"]) == 1
    assert len(client.get("/api/profile-hub/saved-directories").json()["directories"]) == 1
    assert [it["id"] for it in client.get("/api/trash").json()["items"]] == ["tr_s"]
    locked_job_ids = {j["session_id"] for j in client.get("/api/jobs").json()}
    assert "job_s" in locked_job_ids and "alb_sfw" in locked_job_ids
    assert locked_job_ids.isdisjoint({"job_n", "alb_priv", "alb_mix", "alb_rescue"})
    assert all("portal.example" not in str(p) for p in client.get("/api/patterns").json())

    # Conditional If-None-Match + proxy/stream/export/OS-FS return 403 SAFE_MODE_BLOCKED
    r_etag_blocked = client.get(f"/api/proxy-image?url={nsfw_img_url}", headers={"If-None-Match": nsfw_etag})
    assert r_etag_blocked.status_code == 403
    assert r_etag_blocked.json()["detail"]["code"] == "SAFE_MODE_BLOCKED"

    for method, url_path, payload in (
        ("get", "/api/albums/alb_priv/download-zip", None),
        ("get", "/api/albums/alb_priv/export-json", None),
        ("get", "/api/videos/vid_priv/stream", None),
        ("get", "/api/videos/vid_priv/download", None),
        ("get", "/api/trash/videos/tr_n/stream", None),
        ("post", "/api/system/reveal-file", {"file_path": str(vid_priv_path)}),
        ("post", "/api/videos/open-folder", {"folder_name": "PrivateVid"}),
    ):
        resp = client.post(url_path, json=payload) if method == "post" else client.get(url_path)
        assert resp.status_code == 403
        assert resp.json()["detail"]["code"] == "SAFE_MODE_BLOCKED"

    # Mixed playlist split-preserve delete keeps hidden item it_n intact
    assert client.delete("/api/profile-hub/library/playlists/pl_mix").status_code == 200

    # Trash empty deletes SFW tr_s and preserves hidden NSFW tr_n
    assert client.post("/api/trash/empty").status_code == 200
    assert tr_nsfw_file.exists()

    # Windows filesystem attributes check when running on Windows
    if is_os_hiding_supported():
        priv_alb_file = env["albums_dir"] / "alb_priv.json"
        for hidden_path in (priv_alb_file, vid_priv_path, vid_mix_nsfw_path, videos_dir / "PrivateVid", videos_dir / "EmptyNSFW"):
            attrs = get_win_attributes(hidden_path)
            assert attrs is not None
            assert attrs & FILE_ATTRIBUTE_HIDDEN
            assert attrs & FILE_ATTRIBUTE_SYSTEM
        sfw_attrs = get_win_attributes(vid_sfw_path)
        assert sfw_attrs is not None
        assert not (sfw_attrs & FILE_ATTRIBUTE_HIDDEN)

    # 6. Unlock -> test safe asset rescue policy ON/OFF and verify full non-destructive restore
    assert client.post("/api/content-safety/toggle", json={"enabled": False, "pin": "wrong"}).status_code == 403
    assert client.post("/api/content-safety/toggle", json={"enabled": False, "pin": "2468"}).status_code == 200

    # Verify hidden entities + Windows attributes + split-preserved playlist item restored
    albs_unlocked = client.get("/api/albums")
    assert albs_unlocked.status_code == 200
    assert albs_unlocked.headers["x-total-count"] == "4"
    assert {v["id"] for v in client.get("/api/videos").json()["videos"]} == {"vid_sfw", "vid_mix_nsfw", "vid_priv"}
    lib_unlocked = client.get("/api/profile-hub/library/state").json()
    pls_by_id = {p["id"]: p for p in lib_unlocked["playlists"]}
    assert "pl_nsfw" in pls_by_id
    assert [it["id"] for it in pls_by_id["pl_mix"]["items"]] == ["it_n"]
    assert [h["id"] for h in lib_unlocked["history"]] == ["h_s", "h_n"]
    assert [tr["id"] for tr in client.get("/api/trash").json()["items"]] == ["tr_n"]
    unlocked_job_ids = {j["session_id"] for j in client.get("/api/jobs").json()}
    assert {"job_s", "job_n", "alb_sfw", "alb_priv", "alb_mix", "alb_rescue"}.issubset(unlocked_job_ids)

    if is_os_hiding_supported():
        for restored_path in (env["albums_dir"] / "alb_priv.json", vid_priv_path, vid_mix_nsfw_path, videos_dir / "PrivateVid", videos_dir / "EmptyNSFW"):
            attrs_after = get_win_attributes(restored_path)
            assert attrs_after is not None
            assert not (attrs_after & FILE_ATTRIBUTE_HIDDEN)
            assert not (attrs_after & FILE_ATTRIBUTE_SYSTEM)

    # Test allowRemoteAssetsForSafeOverrides policy ON vs OFF on alb_rescue
    assert (
        client.put(
            "/api/content-safety/override",
            json={"entityType": "albums", "entityId": "alb_rescue", "state": "sfw"},
        ).status_code
        == 200
    )
    assert client.post("/api/content-safety/toggle", json={"enabled": True}).status_code == 200
    assert client.get(f"/api/proxy-image?url={rescue_cover}").status_code == 200

    assert client.post("/api/content-safety/toggle", json={"enabled": False, "pin": "2468"}).status_code == 200
    assert (
        client.post(
            "/api/content-safety/config",
            json={"pin": "2468", "policies": {"allowRemoteAssetsForSafeOverrides": False}},
        ).status_code
        == 200
    )
    assert client.post("/api/content-safety/toggle", json={"enabled": True}).status_code == 200
    blocked_rescue = client.get(f"/api/proxy-image?url={rescue_cover}")
    assert blocked_rescue.status_code == 403
    assert blocked_rescue.json()["detail"]["code"] == "SAFE_MODE_BLOCKED"

    # Unlock back cleanly before exit
    assert client.post("/api/content-safety/toggle", json={"enabled": False, "pin": "2468"}).status_code == 200
