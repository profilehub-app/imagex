"""Phase 13 (U9) Backend Tests: SQLite v5, Collaborative Playlists ACL/409 & Jam Safe Mode."""
from __future__ import annotations

from pathlib import Path
import sqlite3
from typing import Any

from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.server.music_catalog_router import MusicRouterDeps
from src.server.music_collab_router import create_music_collab_router
from src.server.music_collab_service import MusicCollabService
from src.server.music_jam_service import MusicJamRegistry
from src.server.music_library import CURRENT_SCHEMA_VERSION, MusicLibrary
from src.server.music_router import create_music_router

LOCAL_HEADERS = {"origin": "http://localhost"}


def test_sqlite_v5_tables_created(tmp_path: Path) -> None:
    db_path = tmp_path / "catalogue.sqlite3"
    MusicLibrary(db_path)
    con = sqlite3.connect(db_path)
    version = con.execute("PRAGMA user_version").fetchone()[0]
    tables = {
        r[0]
        for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
    }
    con.close()
    assert version == CURRENT_SCHEMA_VERSION and CURRENT_SCHEMA_VERSION >= 5
    for tbl in (
        "playlist_revisions",
        "playlist_collaborators",
        "playlist_invites",
        "playlist_activity_log",
    ):
        assert tbl in tables


def test_collab_playlist_acl_invites_and_409_conflict(tmp_path: Path) -> None:
    app = FastAPI()
    app.include_router(create_music_router(tmp_path, None, lambda: False))
    client = TestClient(app, base_url="http://localhost", client=("127.0.0.1", 50000))

    owner_h = {**LOCAL_HEADERS, "x-imagex-device-id": "dev_owner_01"}
    editor_h = {**LOCAL_HEADERS, "x-imagex-device-id": "dev_editor_1"}
    viewer_h = {**LOCAL_HEADERS, "x-imagex-device-id": "dev_viewer_1"}

    # 1. Owner enables collaboration
    en = client.post(
        "/api/music/collab/playlists/pl_roadtrip/enable",
        json={"owner_name": "Alice", "title": "Roadtrip", "items": []},
        headers=owner_h,
    )
    assert en.status_code == 200
    assert en.json()["revision"] == 1

    # 2. Owner creates editor & viewer invites
    inv_ed = client.post(
        "/api/music/collab/playlists/pl_roadtrip/invites",
        json={"role": "editor", "ttl_hours": 24},
        headers=owner_h,
    )
    assert inv_ed.status_code == 200
    ed_code = inv_ed.json()["invite_code"]

    inv_vw = client.post(
        "/api/music/collab/playlists/pl_roadtrip/invites",
        json={"role": "viewer", "ttl_hours": 24},
        headers=owner_h,
    )
    vw_code = inv_vw.json()["invite_code"]

    # Non-owner cannot create invites
    assert (
        client.post(
            "/api/music/collab/playlists/pl_roadtrip/invites",
            json={"role": "editor"},
            headers=editor_h,
        ).status_code
        == 403
    )

    # 3. Editor & Viewer join via invite codes
    assert (
        client.post(
            f"/api/music/collab/invites/{ed_code}/join",
            json={"display_name": "Bob"},
            headers=editor_h,
        ).status_code
        == 200
    )
    assert (
        client.post(
            f"/api/music/collab/invites/{vw_code}/join",
            json={"display_name": "Carol"},
            headers=viewer_h,
        ).status_code
        == 200
    )

    # 4. Viewer cannot mutate (403)
    vw_mut = client.post(
        "/api/music/collab/playlists/pl_roadtrip/mutate",
        json={
            "actor_name": "Carol",
            "expected_revision": 1,
            "action": "add",
            "item": {"title": "Song X"},
        },
        headers=viewer_h,
    )
    assert vw_mut.status_code == 403

    # 5. Editor mutates with revision 1 -> succeeds (revision becomes 2)
    ed_mut = client.post(
        "/api/music/collab/playlists/pl_roadtrip/mutate",
        json={
            "actor_name": "Bob",
            "expected_revision": 1,
            "action": "add",
            "item": {"title": "Song A"},
        },
        headers=editor_h,
    )
    assert ed_mut.status_code == 200
    assert ed_mut.json()["revision"] == 2
    assert len(ed_mut.json()["items"]) == 1

    # 6. Stale revision 1 triggers 409 Conflict with current_revision=2!
    stale = client.post(
        "/api/music/collab/playlists/pl_roadtrip/mutate",
        json={
            "actor_name": "Alice",
            "expected_revision": 1,
            "action": "add",
            "item": {"title": "Song B"},
        },
        headers=owner_h,
    )
    assert stale.status_code == 409
    assert stale.json()["current_revision"] == 2

    # 7. Owner revokes invite -> subsequent join returns 404
    assert (
        client.delete(
            f"/api/music/collab/playlists/pl_roadtrip/invites/{ed_code}",
            headers=owner_h,
        ).status_code
        == 200
    )
    assert (
        client.post(
            f"/api/music/collab/invites/{ed_code}/join",
            json={"display_name": "Late"},
            headers={**LOCAL_HEADERS, "x-imagex-device-id": "dev_late_001"},
        ).status_code
        == 404
    )


def test_jam_lifecycle_and_safe_mode_sse_jam_ended(tmp_path: Path) -> None:
    safe_flag = [False]
    jam_reg = MusicJamRegistry()
    collab_svc = MusicCollabService(lambda: MusicLibrary(tmp_path / "catalogue.sqlite3"))

    deps = MusicRouterDeps(
        data=tmp_path,
        ffprobe=None,
        safe_mode_enabled=lambda: safe_flag[0],
        guard=lambda _r: None,
        is_loopback_request=lambda _r: True,
        owner_scope_for_request=lambda _r: "loopback:host",
        library=lambda: MusicLibrary(tmp_path / "catalogue.sqlite3"),
        engine=None,  # type: ignore[arg-type]
        save_youtube_offline_by_id=None,  # type: ignore[arg-type]
        export_local_track_by_id=None,  # type: ignore[arg-type]
    )
    app = FastAPI()
    app.include_router(
        create_music_collab_router(deps, collab_svc, jam_reg, sse_poll_interval_sec=0.05, max_sse_idle_ticks=3),
        prefix="/api/music",
    )
    client = TestClient(app, base_url="http://localhost", client=("127.0.0.1", 50000))

    created = client.post(
        "/api/music/jam/create",
        json={"host_device_id": "dev_host_01", "host_name": "Host PC"},
        headers=LOCAL_HEADERS,
    )
    assert created.status_code == 200
    jam = created.json()
    jam_id = jam["jam_id"]
    code = jam["join_code"]

    joined = client.post(
        "/api/music/jam/join",
        json={"join_code": code, "device_id": "dev_guest_1", "display_name": "Guest Phone"},
        headers=LOCAL_HEADERS,
    )
    assert joined.status_code == 200
    assert len(joined.json()["participants"]) == 2

    queued = client.post(
        f"/api/music/jam/{jam_id}/queue",
        json={"actor_name": "Guest Phone", "track": {"title": "Shared Track"}},
        headers=LOCAL_HEADERS,
    )
    assert queued.status_code == 200
    assert queued.json()["current_track"]["title"] == "Shared Track"

    # Flip Safe Mode during SSE -> emits jam_ended and wipes Jam from RAM
    def _flip_safe() -> bool:
        if not safe_flag[0]:
            safe_flag[0] = True
            return False
        return True

    deps.safe_mode_enabled = _flip_safe  # type: ignore[misc]
    with client.stream("GET", f"/api/music/jam/{jam_id}/events") as resp:
        assert resp.status_code == 200
        assert resp.headers.get("cache-control") == "no-cache"
        assert resp.headers.get("x-accel-buffering") == "no"
        body = "".join(resp.iter_text())
    assert "event: jam_state" in body
    assert "event: jam_ended" in body
    assert jam_reg.get_jam(jam_id) is None
