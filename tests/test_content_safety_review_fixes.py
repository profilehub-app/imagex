from __future__ import annotations

import asyncio
import json
import sys
import types
import uuid
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from src.agent.copilot_master_agent import CopilotMasterAgent

copilot_mod = sys.modules["src.agent.copilot_master_agent"]
from src.core.models import Album, AlbumImage
from src.server import (
    connector_registry,
    profile_site_icon_service,
    server,
)
from src.server.content_safety_service import (
    SafeModeBlockedError,
    SafeModeLockedError,
    register_global_state_change_hook,
    reset_content_safety_service_for_tests,
)
from src.server.duplicate_album_scan import DuplicateAlbumScanner
from src.server.multi_album_service import DiscoveryRequest, MultiAlbumService
from src.server.profile_hub_execution import (
    ConfirmExecution,
    ExecutionCoordinator,
    ExecutionRepository,
    ProfileExecutionInput,
    RetryExecution,
    SelectedMedia,
    execution_router,
)


def _make_album(
    session_id: str,
    title: str,
    source_page: str,
    folder: str = "Geral",
    images: list[AlbumImage] | None = None,
    source_id: str | None = None,
) -> Album:
    return Album(
        album_id=session_id,
        title=title,
        original_title=title,
        source_page=source_page,
        cover_image_url=f"{source_page}/cover.jpg",
        folder=folder,
        metadata={"folder": folder, **({"source_id": source_id} if source_id else {})},
        images=images or [AlbumImage(position=1, original_url=f"{source_page}/1.jpg", thumbnail_url=f"{source_page}/t1.jpg")],
    )


def _png_bytes() -> bytes:
    buf = BytesIO()
    Image.new("RGBA", (16, 16), (10, 140, 220, 255)).save(buf, format="PNG")
    return buf.getvalue()


@pytest.fixture
def review_env(tmp_path, monkeypatch):
    monkeypatch.setenv("IMAGEX_TEST_MODE", "1")
    cfg = tmp_path / "connectors.json"
    cfg.write_text(
        json.dumps(
            {
                "catalogs": [
                    {
                        "id": "cat_nsfw",
                        "displayName": "Catalog Adult",
                        "baseUrl": "https://catalog.example",
                        "domains": ["catalog.example"],
                        "contentRating": "nsfw",
                    },
                    {
                        "id": "cat_sfw",
                        "displayName": "Catalog Safe",
                        "baseUrl": "https://safecat.example",
                        "domains": ["safecat.example"],
                        "contentRating": "sfw",
                    },
                ],
                "videoPortals": [
                    {
                        "id": "vp_nsfw",
                        "displayName": "Portal Adult",
                        "canonicalOrigin": "https://portal.example",
                        "domains": ["portal.example"],
                        "contentRating": "nsfw",
                    }
                ],
                "nativeAdapters": [
                    {
                        "id": "nat_auto",
                        "originUrl": "https://natauto.example",
                        "canonicalHost": "natauto.example",
                        "aliases": [],
                        "domains": ["natauto.example"],
                        "contentRating": "auto",
                    }
                ],
            }
        ),
        encoding="utf-8",
    )
    monkeypatch.setenv("IMAGEX_CONNECTORS_FILE", str(cfg))
    monkeypatch.setenv("IMAGEX_INTEGRATED_SOURCES_FILE", str(tmp_path / "integrated_sources.json"))
    connector_registry.clear_connector_cache()

    albums_dir = tmp_path / "albums"
    albums_dir.mkdir(parents=True, exist_ok=True)
    videos_dir = tmp_path / "videos"
    (videos_dir / "Geral").mkdir(parents=True, exist_ok=True)
    thumbs_dir = videos_dir / ".thumbnails"
    thumbs_dir.mkdir(parents=True, exist_ok=True)
    jobs_file = tmp_path / "jobs.json"
    alb_folders_file = tmp_path / "album_folders.json"

    monkeypatch.setattr(server, "DATA_DIR", str(tmp_path), raising=False)
    monkeypatch.setattr(server, "ALBUMS_DIR", str(albums_dir))
    monkeypatch.setattr(server, "JOBS_FILE", str(jobs_file))
    monkeypatch.setattr(server, "ALBUM_FOLDERS_FILE", str(alb_folders_file), raising=False)
    monkeypatch.setattr(server, "_last_albums_dir_mtime", 0.0)

    monkeypatch.setattr(copilot_mod, "DATA_DIR", str(tmp_path))
    monkeypatch.setattr(copilot_mod, "ALBUMS_DIR", str(albums_dir))
    monkeypatch.setattr(copilot_mod, "VIDEOS_DIR", str(videos_dir))
    monkeypatch.setattr(copilot_mod, "JOBS_FILE", str(jobs_file))
    monkeypatch.setattr(copilot_mod, "ALBUM_FOLDERS_FILE", str(alb_folders_file))
    # Also isolate agent singleton runtime refs and restore cleanly on teardown
    prev_copilot_ctx = dict(copilot_mod._RUNTIME_CONTEXT)
    copilot_mod.set_runtime_context(
        {
            "completed_albums": server._completed_albums,
            "active_jobs": server._active_jobs,
            "video_service": server.video_service,
            "save_album_to_disk": server._save_album_to_disk,
            "load_albums_from_disk": server._load_albums_from_disk,
        }
    )

    monkeypatch.setattr(server.video_service, "base_dir", str(videos_dir))
    monkeypatch.setattr(server.video_service, "thumbnails_dir", str(thumbs_dir))
    monkeypatch.setattr(server.video_service, "metadata_file", str(videos_dir / "videos_metadata.json"))

    server._completed_albums.clear()
    server._active_jobs.clear()
    server._active_event_queues.clear()
    server._job_controllers.clear()
    profile_site_icon_service.clear_site_icon_cache()

    svc = reset_content_safety_service_for_tests(tmp_path / "content_safety.json")
    server._ensure_content_safety_hooks_registered()
    client = TestClient(server.app)

    yield {
        "client": client,
        "svc": svc,
        "tmp_path": tmp_path,
        "albums_dir": albums_dir,
        "videos_dir": videos_dir,
        "thumbs_dir": thumbs_dir,
    }

    copilot_mod._RUNTIME_CONTEXT.clear()
    copilot_mod._RUNTIME_CONTEXT.update(prev_copilot_ctx)
    server._completed_albums.clear()
    server._active_jobs.clear()
    server._active_event_queues.clear()
    server._job_controllers.clear()
    profile_site_icon_service.clear_site_icon_cache()
    connector_registry.clear_connector_cache()
    reset_content_safety_service_for_tests(tmp_path / "cleanup.json")


def test_finding_1_album_detail_and_events_blocked_when_locked(review_env):
    client = review_env["client"]
    svc = review_env["svc"]

    alb_nsfw = _make_album("alb_f1_n", "Private Gallery", "https://portal.example/a/1")
    alb_sfw = _make_album("alb_f1_s", "Nature Walk", "https://safecat.example/a/2")
    server._save_album_to_disk("alb_f1_n", alb_nsfw)
    server._save_album_to_disk("alb_f1_s", alb_sfw)

    server._active_jobs["job_f1_n"] = {
        "session_id": "job_f1_n",
        "url": "https://portal.example/a/99",
        "title": "Adult Run",
        "status": "running",
        "progress": {"status": "Working"},
    }

    svc.toggle(True)

    r_alb = client.get("/api/albums/alb_f1_n")
    assert r_alb.status_code == 403
    assert r_alb.json()["detail"]["code"] == "SAFE_MODE_BLOCKED"
    assert client.get("/api/albums/alb_f1_s").status_code == 200

    r_evt_job = client.get("/api/events/job_f1_n")
    assert r_evt_job.status_code == 403
    assert r_evt_job.json()["detail"]["code"] == "SAFE_MODE_BLOCKED"

    r_evt_alb = client.get("/api/events/alb_f1_n")
    assert r_evt_alb.status_code == 403
    assert r_evt_alb.json()["detail"]["code"] == "SAFE_MODE_BLOCKED"


def test_finding_2_job_lifecycle_single_and_batch_respect_safe_mode(review_env, monkeypatch):
    client = review_env["client"]
    svc = review_env["svc"]

    class _LiveCtrl:
        def __init__(self, jid: str):
            self.jid = jid
            self.active = True
            self.paused = False

        def is_active(self) -> bool:
            return self.active

        def pause(self) -> None:
            self.paused = True
            self.active = False

    ctrl_n = _LiveCtrl("j_n")
    ctrl_s = _LiveCtrl("j_s")
    server._job_controllers["j_n"] = ctrl_n
    server._job_controllers["j_s"] = ctrl_s

    server._active_jobs["j_n"] = {
        "session_id": "j_n",
        "url": "https://portal.example/a/n",
        "status": "running",
        "progress": {"status": "Running"},
    }
    server._active_jobs["j_s"] = {
        "session_id": "j_s",
        "url": "https://safecat.example/a/s",
        "status": "running",
        "progress": {"status": "Running"},
    }
    server._save_jobs_to_disk()

    async def fake_relaunch(session_id: str, priority: bool = False) -> bool:
        if session_id in server._active_jobs:
            server._active_jobs[session_id]["status"] = "running"
            return True
        return False

    monkeypatch.setattr(server, "_relaunch_job_in_place", fake_relaunch)
    svc.toggle(True)
    # Toggling ON auto-pauses running NSFW jobs; verify locked endpoints still protect it and live queued/running jobs
    assert server._active_jobs["j_n"]["status"] == "paused"
    ctrl_n.paused = False
    ctrl_n.active = True
    server._active_jobs["j_n"]["status"] = "running"
    server._save_jobs_to_disk()

    assert client.post("/api/jobs/j_n/pause").status_code == 403
    assert client.post("/api/jobs/j_n/resume").status_code == 403
    assert client.delete("/api/jobs/j_n").status_code == 403
    assert "j_n" in server._active_jobs
    assert server._active_jobs["j_n"]["status"] == "running"
    assert ctrl_n.paused is False

    r_pause_all = client.post("/api/jobs/pause-all")
    assert r_pause_all.status_code == 200
    assert server._active_jobs["j_s"]["status"] == "paused"
    assert server._active_jobs["j_n"]["status"] == "running"
    assert ctrl_n.paused is False

    server._active_jobs["j_n"]["status"] = "paused"
    server._save_jobs_to_disk()
    r_res_all = client.post("/api/jobs/resume-all")
    assert r_res_all.status_code == 200
    assert server._active_jobs["j_n"]["status"] == "paused"
    assert server._active_jobs["j_s"]["status"] == "running"

    server._active_jobs["j_n"]["status"] = "failed"
    server._active_jobs["j_s"]["status"] = "failed"
    server._save_jobs_to_disk()
    r_ret_all = client.post("/api/jobs/retry-failed")
    assert r_ret_all.status_code == 200
    assert server._active_jobs["j_n"]["status"] == "failed"
    assert server._active_jobs["j_s"]["status"] == "running"


def test_finding_3_execution_status_retry_and_export_zip_blocked(review_env):
    svc = review_env["svc"]
    tmp_path = review_env["tmp_path"]
    client = review_env["client"]

    # Export-zip checks both URLs/IDs cleanly even when given safe title
    svc.toggle(True)
    r_zip_alb = client.post(
        "/api/profile-hub/export-zip",
        json={
            "albums": [{"url": "https://portal.example/a/9", "title": "Safe Looking Title"}],
            "videos": [],
        },
    )
    assert r_zip_alb.status_code == 403
    assert r_zip_alb.json()["detail"]["code"] == "SAFE_MODE_BLOCKED"

    r_zip_vid = client.post(
        "/api/profile-hub/export-zip",
        json={
            "albums": [],
            "videos": [{"id": "v_n", "url": "https://portal.example/v/9", "stream_url": "https://portal.example/s.mp4", "title": "Safe Video"}],
        },
    )
    assert r_zip_vid.status_code == 403

    # ExecutionCoordinator seeded while unlocked -> locked -> status & retry blocked/filtered
    svc.toggle(False)

    class _DummyPort:
        def validate(self, request):
            pass

        async def prepare(self, operation):
            return []

        async def run(self, unit, job_id):
            return {"artifact_id": "ok"}

        def queue(self, unit, job_id, task):
            pass

        def complete(self, job_id, status, result, error):
            pass

        def progress(self, job_id):
            return {}

    repo = ExecutionRepository(tmp_path / "exec.db")
    req_id = uuid.uuid4()
    req = ConfirmExecution(
        request_id=req_id,
        confirmed=True,
        profiles=[
            ProfileExecutionInput(
                profile_key="nsfw_prof",
                profile_url="https://portal.example/u/creator",
                profile_name="Creator",
                video_folder="Geral",
                video_mode="download",
                items=[
                    SelectedMedia(id="v1", kind="video", url="https://portal.example/v/1", title="Clip 1"),
                ],
            )
        ],
    )
    from src.server.profile_hub_execution import build_operations

    ops = build_operations(req)
    op_id = next(iter(ops))
    ops[op_id]["status"] = "failed"
    repo.create(
        str(req_id),
        "digest1",
        {
            "id": str(req_id),
            "created_at": 1.0,
            "heartbeat": 1.0,
            "owner": "prev",
            "operations": ops,
            "units": {},
            "retry_requests": {},
        },
    )

    from fastapi import FastAPI

    coord = ExecutionCoordinator(repo, _DummyPort())
    sub_app = FastAPI()
    sub_app.include_router(execution_router(coord))
    sub_client = TestClient(sub_app)

    svc.toggle(True)
    r_status = sub_client.get(f"/api/profile-hub/executions/{req_id}")
    if r_status.status_code == 200:
        assert r_status.json()["operations"] == []
    else:
        assert r_status.status_code == 403

    r_retry = sub_client.post(
        f"/api/profile-hub/executions/{req_id}/retry",
        json={"retry_id": str(uuid.uuid4()), "operation_ids": [op_id]},
    )
    assert r_retry.status_code == 403


def test_finding_6_multi_album_html_rta_propagates_safe_mode_blocked(review_env, monkeypatch):
    svc = review_env["svc"]
    svc.toggle(True)

    rta_html = '<html><head><meta name="rating" content="RTA-5042-1996-1400-1577-RTA"></head><body>gallery</body></html>'

    class _FakeResp:
        status_code = 200
        text = rta_html
        headers = {"content-type": "text/html"}

    class _FakeAsyncClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            pass

        async def get(self, url, **kwargs):
            return _FakeResp()

    monkeypatch.setattr("src.server.multi_album_service.httpx.AsyncClient", _FakeAsyncClient)
    with pytest.raises(SafeModeBlockedError):
        asyncio.run(MultiAlbumService.discover_albums(DiscoveryRequest(url="https://safecat.example/gallery/safe-looking-slug")))


def test_finding_7_cache_headers_and_auto_heal_skip_nsfw(review_env, monkeypatch):
    client = review_env["client"]
    svc = review_env["svc"]
    videos_dir = review_env["videos_dir"]

    r_vids = client.get("/api/videos")
    assert r_vids.status_code == 200
    assert "no-cache" in (r_vids.headers.get("cache-control") or "").lower()

    # Site icon cache-control must be private, no-cache
    async def fake_lookup(origin: str):
        return _png_bytes(), "image/png"

    monkeypatch.setattr(profile_site_icon_service, "_lookup", fake_lookup)
    r_icon = client.get("/api/profile-directory/site-icon?origin=https://safecat.example")
    assert r_icon.status_code == 200
    assert "no-cache" in (r_icon.headers.get("cache-control") or "").lower()

    # auto_heal_all_thumbnails skips NSFW videos while Safe Mode locked
    sfw_file = videos_dir / "Geral" / "sfw_clip.mp4"
    nsfw_file = videos_dir / "Geral" / "nsfw_clip.mp4"
    sfw_file.write_bytes(b"video1")
    nsfw_file.write_bytes(b"video2")
    meta = {
        "v_sfw": {
            "id": "v_sfw",
            "title": "Mountain",
            "folder": "Geral",
            "rel_path": "Geral/sfw_clip.mp4",
            "source_url": "https://safecat.example/v/1",
        },
        "v_nsfw": {
            "id": "v_nsfw",
            "title": "Adult",
            "folder": "Geral",
            "rel_path": "Geral/nsfw_clip.mp4",
            "source_url": "https://portal.example/v/2",
        },
    }
    server.video_service._save_metadata(meta)

    healed: list[str] = []
    monkeypatch.setattr(server.video_service, "get_or_generate_thumbnail", lambda vid: healed.append(vid) or None)
    svc.toggle(True)
    server.video_service.auto_heal_all_thumbnails(background=False)
    assert "v_sfw" in healed
    assert "v_nsfw" not in healed


def test_finding_8_proxy_referer_blocked_when_locked(review_env):
    client = review_env["client"]
    svc = review_env["svc"]
    svc.toggle(True)

    r_img = client.get("/api/proxy-image?url=https://cdn.example/img.jpg&referer=https://portal.example/a/1")
    assert r_img.status_code == 403
    assert r_img.json()["detail"]["code"] == "SAFE_MODE_BLOCKED"

    r_vid = client.get("/api/proxy-video-stream?url=https://cdn.example/vid.mp4&referer=https://portal.example/v/1")
    assert r_vid.status_code == 403
    assert r_vid.json()["detail"]["code"] == "SAFE_MODE_BLOCKED"


def test_finding_9_repair_palettes_and_hf_sync_respect_safe_mode(review_env, monkeypatch):
    client = review_env["client"]
    svc = review_env["svc"]
    albums_dir = review_env["albums_dir"]

    alb_n = _make_album("alb_pal_n", "Secret", "https://portal.example/p/1")
    server._save_album_to_disk("alb_pal_n", alb_n)
    nsfw_json_path = albums_dir / "alb_pal_n.json"
    before_text = nsfw_json_path.read_text(encoding="utf-8")

    fetched_urls: list[str] = []

    class _FakeResp:
        status_code = 200
        content = _png_bytes()

    class _FakeClient:
        def __init__(self, *a, **kw):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *a):
            pass

        async def get(self, url, **kw):
            fetched_urls.append(url)
            return _FakeResp()

    svc.toggle(True)
    monkeypatch.setattr(server.httpx, "AsyncClient", _FakeClient)
    r_rep = client.post("/api/albums/repair-all-palettes?force=true")
    assert r_rep.status_code == 200
    assert all("portal.example" not in u for u in fetched_urls)
    assert nsfw_json_path.read_text(encoding="utf-8") == before_text

    # sync_local_videos_to_cloud skips NSFW videos when Safe Mode locked
    uploaded: list[str] = []
    videos_dir = review_env["videos_dir"]
    (videos_dir / "Geral" / "nsfw_sync.mp4").write_bytes(b"v")
    server.video_service._save_metadata(
        {
            "v_n_sync": {
                "id": "v_n_sync",
                "title": "Adult Sync",
                "folder": "Geral",
                "rel_path": "Geral/nsfw_sync.mp4",
                "source_url": "https://portal.example/v/sync",
                "storage_location": "render_local",
            }
        }
    )

    from src.server import video_service as vs_mod

    monkeypatch.setattr(vs_mod.cloud_storage, "is_connected", lambda: True)
    monkeypatch.setattr(vs_mod.cloud_storage, "_rate_limited_until", 0.0)
    monkeypatch.setattr(vs_mod.cloud_storage, "upload_file", lambda fp, rp: uploaded.append(rp) or "https://hf.example/v")
    r_sync_vids = client.post("/api/videos/sync-all-to-hf")
    assert r_sync_vids.status_code in (200, 403)
    # Run synchronous helper / verify if blocked immediately or skipped inside worker
    if hasattr(server.video_service, "_sync_pending_local_videos_step"):
        server.video_service._sync_pending_local_videos_step(sleep_between=False)
    assert uploaded == []


def test_finding_10_flush_caches_clears_social_timeline_and_duplicate_scans(review_env):
    svc = review_env["svc"]

    # Seed social timeline feeds
    timeline = getattr(server, "_social_timeline", None)
    assert timeline is not None, "server._social_timeline must be registered for safety cache flushing"
    timeline.feeds["feed_x"] = {"posts": [{"id": "1"}]}

    # Seed duplicate scanner with an NSFW album pair
    scanner = DuplicateAlbumScanner(str(review_env["albums_dir"]))
    alb_1 = _make_album("dup_a1", "Adult 1", "https://portal.example/d1")
    alb_2 = _make_album("dup_a2", "Adult 2", "https://portal.example/d2")
    server._save_album_to_disk("dup_a1", alb_1)
    server._save_album_to_disk("dup_a2", alb_2)

    scanner.jobs["scan_1"] = {
        "scanId": "scan_1",
        "status": "completed",
        "groups": [
            {
                "groupId": "g1",
                "items": [
                    {"albumId": "dup_a1", "title": "Adult 1"},
                    {"albumId": "dup_a2", "title": "Adult 2"},
                ],
            }
        ],
    }

    svc.toggle(True)
    assert timeline.feeds == {}
    snap = scanner.snapshot("scan_1")
    assert snap is not None
    assert snap["groups"] == []


def test_finding_11_copilot_gaps_blocked_under_safe_mode(review_env, monkeypatch):
    svc = review_env["svc"]
    videos_dir = review_env["videos_dir"]
    albums_dir = review_env["albums_dir"]

    # Create a video inside NSFW-named video folder
    (videos_dir / "AdultFolder").mkdir(parents=True, exist_ok=True)
    (videos_dir / "AdultFolder" / "clip.mp4").write_bytes(b"v")
    server.video_service._save_metadata(
        {
            "v_f": {
                "id": "v_f",
                "title": "Adult Folder Clip",
                "folder": "AdultFolder",
                "rel_path": "AdultFolder/clip.mp4",
                "source_url": "https://portal.example/v/f",
            }
        }
    )
    server._save_album_to_disk("alb_sfw_1", _make_album("alb_sfw_1", "Safe", "https://safecat.example/1"))

    svc.set_override("videoFolders", "AdultFolder", "nsfw")
    svc.set_override("albumFolders", "AdultAlbumDir", "nsfw")
    svc.toggle(True)

    agent = CopilotMasterAgent()

    # Video folder rename/delete must block under Safe Mode (LOCKED or BLOCKED)
    res_ren_vf, _, _ = asyncio.run(
        agent.execute_tool("rename_folder", {"old_name": "AdultFolder", "new_name": "InnocentName", "type": "videos"})
    )
    assert res_ren_vf.get("code") in ("SAFE_MODE_BLOCKED", "SAFE_MODE_LOCKED")

    res_del_vf, _, _ = asyncio.run(
        agent.execute_tool("delete_folder", {"name": "AdultFolder", "type": "videos"})
    )
    assert res_del_vf.get("code") in ("SAFE_MODE_BLOCKED", "SAFE_MODE_LOCKED")

    # Moving SFW album into NSFW destination folder must block
    res_move_alb, _, _ = asyncio.run(
        agent.execute_tool("move_album_to_folder", {"album_id": "alb_sfw_1", "target_folder": "AdultAlbumDir"})
    )
    assert res_move_alb.get("code") in ("SAFE_MODE_BLOCKED", "SAFE_MODE_LOCKED")

    # scan_web_page_videos blocks RTA HTML even on neutral domain
    class _FakeResp:
        status_code = 200
        text = '<html><meta name="rating" content="RTA-5042-1996-1400-1577-RTA"><a href="https://safecat.example/v.mp4"></a></html>'
        headers = {"content-type": "text/html"}

    class _FakeAsyncClient:
        def __init__(self, *a, **kw):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *a):
            pass

        async def get(self, url, **kw):
            return _FakeResp()

    monkeypatch.setattr("httpx.AsyncClient", _FakeAsyncClient)
    res_scan, _, _ = asyncio.run(
        agent.execute_tool("scan_web_page_videos", {"url": "https://safecat.example/watch"})
    )
    assert res_scan.get("code") == "SAFE_MODE_BLOCKED"


def test_finding_12_and_13_locks_reconcile_source_id_playlist_learned_and_unrated(review_env, monkeypatch):
    svc = review_env["svc"]

    # #12a: Listener never invoked while svc._lock is held
    from src.server import content_safety_service as css_mod

    observed_locks: list[bool] = []
    hook_fn = lambda _evt: observed_locks.append(svc._lock._is_owned())
    register_global_state_change_hook(hook_fn)
    try:
        svc.toggle(True)
        svc.toggle(False)
        svc.set_override("albums", "a_lock", "nsfw")
        svc.update_config(policies={"strictUnratedConnectors": True})
        assert observed_locks and all(not held for held in observed_locks)
    finally:
        if hook_fn in css_mod._GLOBAL_CHANGE_HOOKS:
            css_mod._GLOBAL_CHANGE_HOOKS.remove(hook_fn)

    # #12b: video_service mutations invoke OS safety reconcile when locked
    svc.toggle(True)
    reconcile_calls: list[str] = []
    monkeypatch.setattr(server, "_reconcile_safety_os_files", lambda: reconcile_calls.append("called"))
    saved = server.video_service.save_uploaded_file("safe_test.mp4", b"hello", folder="Geral")
    assert saved is not None
    assert len(reconcile_calls) >= 1

    svc.toggle(False)

    # #13a: classify_album & classify_video with empty URL + source_id -> NSFW
    alb_verdict = svc.classify_album({"album_id": "a_sid", "title": "Clean Title", "source_id": "cat_nsfw", "url": ""})
    assert alb_verdict.is_nsfw is True
    vid_verdict = svc.classify_video({"id": "v_sid", "title": "Clean Clip", "source_id": "vp_nsfw", "stream_url": "/api/videos/v_sid/stream"})
    assert vid_verdict.is_nsfw is True

    # #13b: classify_playlist with sfw override still excludes un-overridden NSFW items
    svc.set_override("playlists", "pl_mixed", "sfw")
    svc.set_override("albums", "alb_child_sfw", "sfw")
    pl_verdict, visible_items, _ = svc.classify_playlist(
        {
            "id": "pl_mixed",
            "name": "Mixed Playlist",
            "items": [
                {"id": "alb_child_sfw", "url": "https://portal.example/safe-child", "title": "Rescued"},
                {"id": "alb_child_nsfw", "url": "https://portal.example/bad-child", "title": "Unmarked Adult"},
            ],
        }
    )
    assert pl_verdict.is_nsfw is False
    assert [it["id"] for it in visible_items] == ["alb_child_sfw"]

    # #13c: delete_learned_domain purges matching subdomains/URLs in learnedUrls
    svc.record_learned_domain("sub.adult-learned.example", verdict="nsfw", reason="html_rta_meta")
    svc.record_learned_url("https://sub.adult-learned.example/g/1", verdict="nsfw", reason="html_rta_meta")
    assert any("adult-learned.example" in u for u in (svc._state.get("learnedUrls") or {}))
    svc.delete_learned_domain("adult-learned.example")
    assert not any("adult-learned.example" in u for u in (svc._state.get("learnedUrls") or {}))

    # #13d: strict_unrated_connectors treats unrated native adapter hosts as NSFW
    svc.update_config(policies={"strictUnratedConnectors": True})
    assert svc.classify_url("https://natauto.example/profile/1").is_nsfw is True


def test_linux_and_android_dotprefix_loaders_remain_transparent(review_env, monkeypatch):
    from src.server import os_file_hider

    svc = review_env["svc"]
    tmp_path = review_env["tmp_path"]
    videos_dir = review_env["videos_dir"]
    albums_dir = review_env["albums_dir"]

    monkeypatch.setattr(os_file_hider, "get_os_platform_kind", lambda: "android")

    # Seed SFW + NSFW album + mixed video + NSFW folder video
    server._save_album_to_disk("alb_ldr_s", _make_album("alb_ldr_s", "Safe", "https://safecat.example/a/1"))
    server._save_album_to_disk("alb_ldr_n", _make_album("alb_ldr_n", "Secret", "https://portal.example/a/9"))

    (videos_dir / "AdultDir").mkdir(parents=True, exist_ok=True)
    (videos_dir / "AdultDir" / "clip_dir.mp4").write_bytes(b"vdir")
    (videos_dir / "Geral" / "mixed_adult.mp4").write_bytes(b"vmix")
    (videos_dir / "Geral" / "mixed_safe.mp4").write_bytes(b"vsafe")

    vid_mix = server.video_service._get_video_id("Geral/mixed_adult.mp4")
    vid_dir = server.video_service._get_video_id("AdultDir/clip_dir.mp4")
    vid_sfw = server.video_service._get_video_id("Geral/mixed_safe.mp4")
    server.video_service._save_metadata(
        {
            vid_mix: {
                "id": vid_mix,
                "title": "Mixed Adult",
                "folder": "Geral",
                "rel_path": "Geral/mixed_adult.mp4",
                "source_url": "https://portal.example/v/mix",
            },
            vid_dir: {
                "id": vid_dir,
                "title": "Dir Adult",
                "folder": "AdultDir",
                "rel_path": "AdultDir/clip_dir.mp4",
                "source_url": "https://portal.example/v/dir",
            },
            vid_sfw: {
                "id": vid_sfw,
                "title": "Mixed Safe",
                "folder": "Geral",
                "rel_path": "Geral/mixed_safe.mp4",
                "source_url": "https://safecat.example/v/safe",
            },
        }
    )

    svc.toggle(True)
    os_file_hider.reconcile_os_hidden_files(
        svc,
        data_dir=tmp_path,
        config_dir=tmp_path,
        albums=[
            {"album_id": "alb_ldr_s", "source_page": "https://safecat.example/a/1", "folder": "Geral"},
            {"album_id": "alb_ldr_n", "source_page": "https://portal.example/a/9", "folder": "Geral"},
        ],
        videos=server.video_service.list_all_videos(include_hidden=True),
        trash_items=[],
        favorite_profiles=[],
        creator_folder_map={},
    )

    assert (videos_dir / ".AdultDir").is_dir()
    assert (videos_dir / "Geral" / ".mixed_adult.mp4").is_file()
    assert (albums_dir / ".alb_ldr_n.json").is_file()

    # Loaders transparently resolve dot-prefixed entries when include_hidden=True while hiding from UI
    all_vids = server.video_service.list_all_videos(include_hidden=True)
    by_id = {v["id"]: v for v in all_vids}
    assert vid_mix in by_id and by_id[vid_mix]["folder"] == "Geral"
    assert vid_dir in by_id and by_id[vid_dir]["folder"] == "AdultDir"
    assert [v["id"] for v in server.video_service.list_all_videos(include_hidden=False)] == [vid_sfw]

    # Simulate cold disk reload while still locked (albums._completed_albums cleared): ID stays 'alb_ldr_n', NOT '.alb_ldr_n'
    server._completed_albums.clear()
    server._last_albums_dir_mtime = 0.0
    server._load_albums_from_disk()
    assert "alb_ldr_n" in server._completed_albums
    assert ".alb_ldr_n" not in server._completed_albums

    # Unlock restores all dot-prefixed items seamlessly
    svc.toggle(False)
    os_file_hider.reconcile_os_hidden_files(
        svc,
        data_dir=tmp_path,
        config_dir=tmp_path,
        albums=[
            {"album_id": "alb_ldr_s", "source_page": "https://safecat.example/a/1", "folder": "Geral"},
            {"album_id": "alb_ldr_n", "source_page": "https://portal.example/a/9", "folder": "Geral"},
        ],
        videos=server.video_service.list_all_videos(include_hidden=True),
        trash_items=[],
        favorite_profiles=[],
        creator_folder_map={},
    )
    assert (videos_dir / "AdultDir" / "clip_dir.mp4").is_file()
    assert (videos_dir / "Geral" / "mixed_adult.mp4").is_file()
    assert (albums_dir / "alb_ldr_n.json").is_file()
