"""Frente B Backend Tests: Shared LAN Library Sync (v7 SQLite, conflict-safe merge, conflict preservation, public tunnel guard, SSE)."""
from __future__ import annotations



def test_completion_preserves_middle_insertion_and_idempotent_receipt(tmp_path, monkeypatch):
    monkeypatch.delenv("IMAGEX_MUSIC_LAN_TOKEN", raising=False)
    app = FastAPI()
    app.include_router(create_music_router(tmp_path, None, lambda: False, desktop_host=True))
    client = TestClient(app, base_url="http://localhost", client=("127.0.0.1", 50000))
    pid = "catalog-playlist:youtube_music:example"
    url = "/api/music/library/sync"

    def push(order, revision, token=None, device="desktop_001", *, replacement=False, removed=("z",)):
        rows = [dict(entry_id=k, recording_id=k, playlist_position=i + 1, release_id="edition", added_at=42)
                for i, k in enumerate(order)]
        if replacement:
            rows[0]["release_id"] = "other"
        data = dict(playlist_id=pid, entries=rows, removed_entry_ids=list(removed))
        mutation = dict(entity_type="playlist", entity_id=pid, payload=data, completion_id=token)
        response = client.post(url, headers=LOCAL_HEADERS, json=dict(device_id=device, base_revision=revision,
                                                                      mutations=[mutation]))
        assert response.status_code == 200, response.text
        return response.json()

    revision = push("ac", 0)["revision"]
    token = "completion_0001"
    first = push("abc", revision, token)
    assert first["completion_acks"] == [token] and first["applied"] == 1
    retry = push("abc", revision, token)
    assert retry["completion_acks"] == [token] and retry["revision"] == first["revision"]
    assert push("abcd", first["revision"], token)["completion_acks"] == []
    assert not push("abcd", first["revision"], "completion_02", replacement=True)["applied"]
    assert not push("abcd", first["revision"], "completion_03", removed=())["applied"]
    assert not push("abcd", revision, "completion_04", device="mobile_0001")["applied"]
    assert [e["entry_id"] for e in first["entities"][0]["payload"]["entries"]] == list("abc")

import sqlite3
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

from src.server.music_devices_service import MusicDeviceRegistry
from src.server.music_library import CURRENT_SCHEMA_VERSION, MusicLibrary
from src.server.music_router import create_music_router

LOCAL_HEADERS = {"origin": "http://localhost"}


def test_music_library_migrates_v5_to_v7_and_syncs_monotonically(tmp_path: Path) -> None:
    db_path = tmp_path / "catalogue.sqlite3"
    lib = MusicLibrary(db_path)

    with sqlite3.connect(db_path) as con:
        version = con.execute("PRAGMA user_version").fetchone()[0]
        assert version == CURRENT_SCHEMA_VERSION == 7
        tables = {
            row[0]
            for row in con.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            ).fetchall()
        }
        assert "library_sync_meta" in tables
        assert "library_sync_entities" in tables
        assert "library_sync_conflicts" in tables

    # Initial delta is empty at revision 0
    delta0 = lib.get_library_sync_delta(0)
    assert delta0["revision"] == 0
    assert delta0["full"] is True
    assert delta0["entities"] == []

    # Push recording + playlist
    res1 = lib.apply_library_sync_mutations(
        [
            {
                "entity_type": "recording",
                "entity_id": "rec:youtube_music:dQw4w9WgXcQ",
                "payload": {
                    "recording_id": "rec:youtube_music:dQw4w9WgXcQ",
                    "title": "Never Gonna Give You Up",
                    "source_ref": {"provider": "youtube", "external_id": "dQw4w9WgXcQ"},
                },
                "deleted": False,
            },
            {
                "entity_type": "playlist",
                "entity_id": "pl_1",
                "payload": {
                    "playlist_id": "pl_1",
                    "name": "Favoritas PC",
                    "folder_id": "fld_1",
                    "entries": [
                        {
                            "entry_id": "e1",
                            "recording_id": "rec:youtube_music:dQw4w9WgXcQ",
                            "release_id": None,
                            "playlist_position": 1,
                            "added_at": 1700000000000,
                        }
                    ],
                },
                "deleted": False,
            },
        ],
        device_id="dev_pc_0001",
        base_revision=0,
    )
    assert res1["revision"] == 2
    assert res1["applied"] == 2
    assert len(res1["entities"]) == 2

    # Incremental pull since revision 2 returns empty
    delta2 = lib.get_library_sync_delta(2)
    assert delta2["revision"] == 2
    assert delta2["full"] is False
    assert delta2["entities"] == []

    # Tombstone deletion increments revision and clears payload
    res2 = lib.apply_library_sync_mutations(
        [{"entity_type": "playlist", "entity_id": "pl_1", "deleted": True}],
        device_id="dev_iphone_1",
        base_revision=2,
    )
    assert res2["revision"] == 3
    delta_inc = lib.get_library_sync_delta(2)
    assert len(delta_inc["entities"]) == 1
    assert delta_inc["entities"][0]["entity_id"] == "pl_1"
    assert delta_inc["entities"][0]["deleted"] is True
    assert delta_inc["entities"][0]["payload"] is None

    # Auto-heal when client cursor is ahead of server (e.g. DB reset)
    delta_heal = lib.get_library_sync_delta(999)
    assert delta_heal["full"] is True
    assert len(delta_heal["entities"]) == 2


def test_library_sync_router_shares_between_pc_and_lan_strips_offline_keys_and_broadcasts_sse(
    tmp_path: Path, monkeypatch
) -> None:
    safe_flag = [False]
    monkeypatch.delenv("IMAGEX_MUSIC_LAN_TOKEN", raising=False)

    app = FastAPI()
    app.include_router(
        create_music_router(tmp_path, None, lambda: safe_flag[0], desktop_host=True)
    )
    pc_client = TestClient(app, base_url="http://localhost", client=("127.0.0.1", 50000))
    iphone_client = TestClient(
        app,
        base_url="http://192.168.1.10",
        client=("192.168.1.55", 50001),
    )

    # PC pushes playlist + recording containing forbidden local offline keys & blob: URL
    r_push = pc_client.post(
        "/api/music/library/sync",
        json={
            "device_id": "dev_pc_0001",
            "base_revision": 0,
            "mutations": [
                {
                    "entity_type": "recording",
                    "entity_id": "rec:youtube_music:abc12345678",
                    "payload": {
                        "recording_id": "rec:youtube_music:abc12345678",
                        "title": "LAN Track",
                        "source_ref": {"provider": "youtube", "external_id": "abc12345678"},
                        "cover_url": "blob:http://localhost/secret-local-blob",
                        "cover_blob_key": "track-cover:abc",
                        "offline_blob_key": "blob:deadbeef",
                    },
                    "deleted": False,
                },
                {
                    "entity_type": "playlist",
                    "entity_id": "pl_shared_1",
                    "payload": {
                        "playlist_id": "pl_shared_1",
                        "name": "Playlist PC -> iPhone",
                        "cover_blob_key": "pl-cover:local",
                        "cover_url": "/api/music/metadata/covers/cov_123",
                        "entries": [
                            {
                                "entry_id": "e1",
                                "recording_id": "rec:youtube_music:abc12345678",
                                "release_id": None,
                                "playlist_position": 1,
                                "added_at": 1700000000000,
                            }
                        ],
                    },
                    "deleted": False,
                },
            ],
        },
        headers={**LOCAL_HEADERS, "x-imagex-device-id": "dev_pc_0001"},
    )
    assert r_push.status_code == 200
    body = r_push.json()
    assert body["revision"] == 2
    assert body["applied"] == 2

    # iPhone on LAN (different _owner_scope_for_request!) pulls the EXACT SAME library!
    r_pull = iphone_client.get(
        "/api/music/library/sync?since=0",
        headers={"origin": "http://192.168.1.10", "x-imagex-device-id": "dev_iphone_1"},
    )
    assert r_pull.status_code == 200
    pulled = r_pull.json()
    assert pulled["revision"] == 2
    assert len(pulled["entities"]) == 2

    by_key = {(e["entity_type"], e["entity_id"]): e["payload"] for e in pulled["entities"]}
    rec = by_key[("recording", "rec:youtube_music:abc12345678")]
    pl = by_key[("playlist", "pl_shared_1")]

    # Offline keys and blob: URL must be stripped; shareable /api/music/ cover_url preserved
    assert "cover_blob_key" not in rec
    assert "offline_blob_key" not in rec
    assert rec["cover_url"] is None
    assert "cover_blob_key" not in pl
    assert pl["cover_url"] == "/api/music/metadata/covers/cov_123"

    # Safe Mode blocks library sync
    safe_flag[0] = True
    r_blocked = pc_client.get("/api/music/library/sync?since=0", headers=LOCAL_HEADERS)
    assert r_blocked.status_code in (403, 503)


def test_devices_registry_notify_library_changed_excludes_source_device() -> None:
    reg = MusicDeviceRegistry()
    reg.register("dev_pc_0001", "PC", "desktop")
    reg.register("dev_iphone_1", "iPhone", "mobile")
    pc_sub, pc_q = reg.subscribe("dev_pc_0001")
    iphone_sub, iphone_q = reg.subscribe("dev_iphone_1")
    # Drain devices_changed from iPhone subscribing
    _ = pc_q.get_nowait()

    reg.notify_library_changed(7, source_device_id="dev_pc_0001", entity_types=["playlist"])

    # PC (source) must NOT receive its own library_changed echo
    assert pc_q.empty()
    # iPhone MUST receive library_changed
    ev = iphone_q.get_nowait()
    assert ev["event"] == "library_changed"
    assert ev["data"]["revision"] == 7
    assert ev["data"]["source_device_id"] == "dev_pc_0001"
    assert ev["data"]["entity_types"] == ["playlist"]

    reg.unsubscribe("dev_pc_0001", pc_sub)
    reg.unsubscribe("dev_iphone_1", iphone_sub)


def test_true_v5_and_v6_to_v7_migration_and_catalog_playlist_tombstone_cleanup(tmp_path: Path) -> None:
    db_path = tmp_path / "legacy_v5.sqlite3"
    # Build a genuine v5 database by creating schema and downgrading PRAGMA user_version to 5 without v6/v7 tables
    lib_init = MusicLibrary(db_path)
    lib_init.save_catalog_playlist("catalog-playlist:pl_abc", {"playlist_id": "catalog-playlist:pl_abc", "name": "Cat Pl"})
    with sqlite3.connect(db_path) as con:
        con.execute("DROP TABLE library_sync_conflicts")
        con.execute("DROP TABLE library_sync_entities")
        con.execute("DROP TABLE library_sync_meta")
        con.execute("PRAGMA user_version = 5")
        con.commit()

    # Re-opening MusicLibrary must migrate v5 -> v7 preserving v5 saved_catalog_playlists
    lib = MusicLibrary(db_path)
    with sqlite3.connect(db_path) as con:
        assert con.execute("PRAGMA user_version").fetchone()[0] == 7
    assert any(p["playlist_id"] == "catalog-playlist:pl_abc" for p in lib.list_saved_catalog_playlists())

    # Applying tombstone for catalog-playlist:* must also purge saved_catalog_playlists to prevent zombie resurrection
    lib.apply_library_sync_mutations(
        [{"entity_type": "playlist", "entity_id": "catalog-playlist:pl_abc", "deleted": True}],
        device_id="dev_pc_0001",
        base_revision=0,
    )
    assert lib.list_saved_catalog_playlists() == []

    # Also test v6 -> v7 migration preserving existing library_sync_entities
    with sqlite3.connect(db_path) as con:
        con.execute("DROP TABLE library_sync_conflicts")
        con.execute("PRAGMA user_version = 6")
        con.commit()
    lib_v7 = MusicLibrary(db_path)
    with sqlite3.connect(db_path) as con:
        assert con.execute("PRAGMA user_version").fetchone()[0] == 7
    delta = lib_v7.get_library_sync_delta(0)
    assert len(delta["entities"]) == 1
    assert delta["entities"][0]["entity_id"] == "catalog-playlist:pl_abc"


def test_concurrent_playlist_offline_edit_merges_both_tracks_without_loss(tmp_path: Path) -> None:
    """Reproduces the exact reported bug: PC adds Track B online while iPhone adds Track C offline.
    When iPhone reconnects, BOTH Track B and Track C MUST be preserved in the playlist."""
    lib = MusicLibrary(tmp_path / "merge.sqlite3")

    entry_a = {
        "entry_id": "e_a",
        "recording_id": "rec_a",
        "release_id": None,
        "playlist_position": 1,
        "added_at": 1000,
    }
    entry_b = {
        "entry_id": "e_b",
        "recording_id": "rec_b",
        "release_id": None,
        "playlist_position": 2,
        "added_at": 2000,
    }
    entry_c = {
        "entry_id": "e_c",
        "recording_id": "rec_c",
        "release_id": None,
        "playlist_position": 2,
        "added_at": 2500,
    }

    # Rev 1: Initial playlist shared by both PC and iPhone with Track A
    r1 = lib.apply_library_sync_mutations(
        [
            {
                "entity_type": "playlist",
                "entity_id": "pl_shared",
                "payload": {
                    "playlist_id": "pl_shared",
                    "name": "Roadtrip",
                    "description": "",
                    "entries": [entry_a],
                },
                "deleted": False,
            }
        ],
        device_id="dev_pc_0001",
        base_revision=0,
    )
    assert r1["revision"] == 1

    # Rev 2: PC adds Track B online
    r2 = lib.apply_library_sync_mutations(
        [
            {
                "entity_type": "playlist",
                "entity_id": "pl_shared",
                "payload": {
                    "playlist_id": "pl_shared",
                    "name": "Roadtrip",
                    "description": "",
                    "entries": [entry_a, entry_b],
                },
                "deleted": False,
                "base_revision": 1,
            }
        ],
        device_id="dev_pc_0001",
        base_revision=1,
    )
    assert r2["revision"] == 2

    # iPhone was offline at rev 1, added Track C (without Track B), then reconnected.
    # Even if runPull advanced batch base_revision to 2, mutation carries base_revision=1.
    r3 = lib.apply_library_sync_mutations(
        [
            {
                "entity_type": "playlist",
                "entity_id": "pl_shared",
                "payload": {
                    "playlist_id": "pl_shared",
                    "name": "Roadtrip",
                    "description": "",
                    "entries": [entry_a, entry_c],
                },
                "deleted": False,
                "base_revision": 1,
            }
        ],
        device_id="dev_iphone_1",
        base_revision=2,
    )
    assert r3["revision"] == 3
    assert "playlist:pl_shared" in r3["merged_keys"]
    assert r3["conflicts"] == []
    assert r3["conflict_keys"] == []

    # Merged playlist returned in r3["entities"] MUST contain A, B, and C!
    pl_entities = [e for e in r3["entities"] if e["entity_id"] == "pl_shared"]
    assert len(pl_entities) == 1
    merged_entries = pl_entities[0]["payload"]["entries"]
    assert [e["recording_id"] for e in merged_entries] == ["rec_a", "rec_b", "rec_c"]
    assert [e["playlist_position"] for e in merged_entries] == [1, 2, 3]

    # PC pulling since rev 2 also receives the merged playlist with all 3 tracks
    pc_delta = lib.get_library_sync_delta(2)
    assert len(pc_delta["entities"]) == 1
    assert [e["recording_id"] for e in pc_delta["entities"][0]["payload"]["entries"]] == [
        "rec_a",
        "rec_b",
        "rec_c",
    ]


def test_non_mergeable_conflict_preserves_both_versions_and_supports_resolution(
    tmp_path: Path, monkeypatch
) -> None:
    monkeypatch.delenv("IMAGEX_MUSIC_LAN_TOKEN", raising=False)
    app = FastAPI()
    app.include_router(
        create_music_router(tmp_path, None, lambda: False, desktop_host=True)
    )
    pc = TestClient(app, base_url="http://localhost", client=("127.0.0.1", 50000))
    iphone = TestClient(app, base_url="http://192.168.1.10", client=("192.168.1.55", 50001))

    # Rev 1: PC creates folder fld_1 and playlist pl_rename
    r1 = pc.post(
        "/api/music/library/sync",
        json={
            "device_id": "dev_pc_0001",
            "base_revision": 0,
            "mutations": [
                {
                    "entity_type": "playlist_folder",
                    "entity_id": "fld_1",
                    "payload": {"folder_id": "fld_1", "name": "Original Folder", "position": 0},
                    "deleted": False,
                },
                {
                    "entity_type": "playlist",
                    "entity_id": "pl_rename",
                    "payload": {
                        "playlist_id": "pl_rename",
                        "name": "Original Name",
                        "entries": [
                            {"entry_id": "e1", "recording_id": "rec_1", "playlist_position": 1, "added_at": 1}
                        ],
                    },
                    "deleted": False,
                },
            ],
        },
        headers=LOCAL_HEADERS,
    )
    assert r1.status_code == 200
    assert r1.json()["revision"] == 2

    # Rev 3 & 4: PC deletes fld_1 and renames pl_rename (+ adds Track 2)
    r2 = pc.post(
        "/api/music/library/sync",
        json={
            "device_id": "dev_pc_0001",
            "base_revision": 2,
            "mutations": [
                {"entity_type": "playlist_folder", "entity_id": "fld_1", "deleted": True, "base_revision": 2},
                {
                    "entity_type": "playlist",
                    "entity_id": "pl_rename",
                    "payload": {
                        "playlist_id": "pl_rename",
                        "name": "PC Name",
                        "entries": [
                            {"entry_id": "e1", "recording_id": "rec_1", "playlist_position": 1, "added_at": 1},
                            {"entry_id": "e2", "recording_id": "rec_2", "playlist_position": 2, "added_at": 2},
                        ],
                    },
                    "deleted": False,
                    "base_revision": 2,
                },
            ],
        },
        headers=LOCAL_HEADERS,
    )
    assert r2.status_code == 200
    assert r2.json()["revision"] == 4

    # iPhone offline since rev 2 edits fld_1 (non-mergeable delete-vs-edit) AND renames pl_rename + adds Track 3
    r3 = iphone.post(
        "/api/music/library/sync",
        json={
            "device_id": "dev_iphone_1",
            "base_revision": 4,
            "mutations": [
                {
                    "entity_type": "playlist_folder",
                    "entity_id": "fld_1",
                    "payload": {"folder_id": "fld_1", "name": "iPhone Folder Edit", "position": 0},
                    "deleted": False,
                    "base_revision": 2,
                },
                {
                    "entity_type": "playlist",
                    "entity_id": "pl_rename",
                    "payload": {
                        "playlist_id": "pl_rename",
                        "name": "iPhone Name",
                        "entries": [
                            {"entry_id": "e1", "recording_id": "rec_1", "playlist_position": 1, "added_at": 1},
                            {"entry_id": "e3", "recording_id": "rec_3", "playlist_position": 2, "added_at": 3},
                        ],
                    },
                    "deleted": False,
                    "base_revision": 2,
                },
            ],
        },
        headers={"origin": "http://192.168.1.10"},
    )
    assert r3.status_code == 200
    body = r3.json()
    assert "playlist_folder:fld_1" in body["conflict_keys"]
    assert "playlist:pl_rename" in body["merged_keys"]
    assert "playlist:pl_rename" in body["conflict_keys"]
    assert len(body["conflicts"]) == 2

    # Tracks on pl_rename were STILL merged (rec_1, rec_2, rec_3) while metadata conflict was recorded!
    pl_ent = next(e for e in body["entities"] if e["entity_id"] == "pl_rename")
    assert [e["recording_id"] for e in pl_ent["payload"]["entries"]] == ["rec_1", "rec_2", "rec_3"]

    # GET /api/music/library/sync/conflicts lists both open conflicts with both server & client payloads
    r_list = pc.get("/api/music/library/sync/conflicts", headers=LOCAL_HEADERS)
    assert r_list.status_code == 200
    open_conflicts = r_list.json()["conflicts"]
    assert len(open_conflicts) == 2

    fld_conflict = next(c for c in open_conflicts if c["entity_id"] == "fld_1")
    assert fld_conflict["server_deleted"] is True
    assert fld_conflict["client_deleted"] is False
    assert fld_conflict["client_payload"]["name"] == "iPhone Folder Edit"

    pl_conflict = next(c for c in open_conflicts if c["entity_id"] == "pl_rename")
    assert pl_conflict["reason"] == "playlist_metadata_conflict"
    assert pl_conflict["server_payload"]["name"] == "PC Name"
    assert pl_conflict["client_payload"]["name"] == "iPhone Name"

    # Resolve fld_1 with keep_client -> restores iPhone's folder without loss
    r_res1 = pc.post(
        f"/api/music/library/sync/conflicts/{fld_conflict['conflict_id']}/resolve",
        json={"resolution": "keep_client", "device_id": "dev_pc_0001"},
        headers=LOCAL_HEADERS,
    )
    assert r_res1.status_code == 200
    assert r_res1.json()["resolution"] == "keep_client"

    # Resolve pl_rename with keep_server
    r_res2 = pc.post(
        f"/api/music/library/sync/conflicts/{pl_conflict['conflict_id']}/resolve",
        json={"resolution": "keep_server", "device_id": "dev_pc_0001"},
        headers=LOCAL_HEADERS,
    )
    assert r_res2.status_code == 200
    assert r_res2.json()["resolution"] == "keep_server"

    # No open conflicts remain, and fld_1 is restored on server
    assert pc.get("/api/music/library/sync/conflicts", headers=LOCAL_HEADERS).json()["conflicts"] == []
    full_sync = pc.get("/api/music/library/sync?since=0", headers=LOCAL_HEADERS).json()
    fld_ent = next(e for e in full_sync["entities"] if e["entity_id"] == "fld_1")
    assert fld_ent["deleted"] is False
    assert fld_ent["payload"]["name"] == "iPhone Folder Edit"


def test_public_tunnel_blocks_unauthenticated_library_sync_and_allows_lan_or_token(
    tmp_path: Path, monkeypatch
) -> None:
    # Case 1: desktop_host=True, NO LAN token configured (default Windows desktop mode)
    monkeypatch.delenv("IMAGEX_MUSIC_LAN_TOKEN", raising=False)
    app_no_token = FastAPI()
    app_no_token.include_router(
        create_music_router(tmp_path / "no_token", None, lambda: False, desktop_host=True)
    )

    # Cloudflare Quick Tunnel / public reverse proxy MUST be blocked with 403
    tunnel_client = TestClient(
        app_no_token,
        base_url="https://random-demo.trycloudflare.com",
        client=("127.0.0.1", 50002),
    )
    cf_headers = {
        "cf-connecting-ip": "203.0.113.42",
        "x-forwarded-for": "203.0.113.42",
        "origin": "https://random-demo.trycloudflare.com",
    }
    r_get_blocked = tunnel_client.get("/api/music/library/sync?since=0", headers=cf_headers)
    assert r_get_blocked.status_code == 403
    assert r_get_blocked.json()["detail"] == "public_tunnel_sync_disabled_without_auth"

    r_post_blocked = tunnel_client.post(
        "/api/music/library/sync",
        json={"device_id": "dev_attacker", "base_revision": 0, "mutations": []},
        headers=cf_headers,
    )
    assert r_post_blocked.status_code == 403

    r_conf_blocked = tunnel_client.get("/api/music/library/sync/conflicts", headers=cf_headers)
    assert r_conf_blocked.status_code == 403

    # Private LAN client without forwarded headers STILL works with 200
    lan_client = TestClient(
        app_no_token,
        base_url="http://192.168.1.10",
        client=("192.168.1.55", 50003),
    )
    r_lan_ok = lan_client.get(
        "/api/music/library/sync?since=0",
        headers={"origin": "http://192.168.1.10"},
    )
    assert r_lan_ok.status_code == 200

    # Case 2: IMAGEX_MUSIC_LAN_TOKEN configured -> public tunnel requires valid token (401 without, 200 with)
    monkeypatch.setenv("IMAGEX_MUSIC_LAN_TOKEN", "super-secret-sync-token-123")
    app_with_token = FastAPI()
    app_with_token.include_router(
        create_music_router(tmp_path / "with_token", None, lambda: False, desktop_host=True)
    )
    tunnel_auth_client = TestClient(
        app_with_token,
        base_url="https://random-demo.trycloudflare.com",
        client=("127.0.0.1", 50004),
    )
    r_unauth = tunnel_auth_client.get("/api/music/library/sync?since=0", headers=cf_headers)
    assert r_unauth.status_code == 401
    assert r_unauth.json()["detail"] == "public_tunnel_auth_required"

    r_auth_ok = tunnel_auth_client.get(
        "/api/music/library/sync?since=0",
        headers={**cf_headers, "x-imagex-music-token": "super-secret-sync-token-123"},
    )
    assert r_auth_ok.status_code == 200


def test_concurrent_offline_removal_does_not_resurrect_when_other_device_adds_track(
    tmp_path: Path,
) -> None:
    """Reproduces the exact reported V2 bug:
    iPhone removes Track A offline while PC adds Track B online.
    Upon sync, Track A MUST stay removed, Track B MUST be preserved,
    and re-adding Track A later with a fresh entry_id MUST succeed."""
    lib = MusicLibrary(tmp_path / "remove_merge.sqlite3")

    entry_a = {
        "entry_id": "e_a",
        "recording_id": "rec_a",
        "release_id": None,
        "playlist_position": 1,
        "added_at": 1000,
    }
    entry_b = {
        "entry_id": "e_b",
        "recording_id": "rec_b",
        "release_id": None,
        "playlist_position": 2,
        "added_at": 2000,
    }
    entry_c = {
        "entry_id": "e_c",
        "recording_id": "rec_c",
        "release_id": None,
        "playlist_position": 3,
        "added_at": 3000,
    }

    # Rev 1: Both PC and iPhone start with [Track A, Track B]
    r1 = lib.apply_library_sync_mutations(
        [
            {
                "entity_type": "playlist",
                "entity_id": "pl_rem",
                "payload": {
                    "playlist_id": "pl_rem",
                    "name": "Treino",
                    "description": "",
                    "entries": [entry_a, entry_b],
                },
                "deleted": False,
            }
        ],
        device_id="dev_pc_0001",
        base_revision=0,
    )
    assert r1["revision"] == 1

    # Rev 2: PC adds Track C online -> [Track A, Track B, Track C]
    r2 = lib.apply_library_sync_mutations(
        [
            {
                "entity_type": "playlist",
                "entity_id": "pl_rem",
                "payload": {
                    "playlist_id": "pl_rem",
                    "name": "Treino",
                    "description": "",
                    "entries": [entry_a, entry_b, entry_c],
                },
                "deleted": False,
                "base_revision": 1,
            }
        ],
        device_id="dev_pc_0001",
        base_revision=1,
    )
    assert r2["revision"] == 2

    # iPhone was offline at rev 1 and removed Track A (recording e_a in removed_entry_ids)
    r3 = lib.apply_library_sync_mutations(
        [
            {
                "entity_type": "playlist",
                "entity_id": "pl_rem",
                "payload": {
                    "playlist_id": "pl_rem",
                    "name": "Treino",
                    "description": "",
                    "entries": [entry_b],
                    "removed_entry_ids": ["e_a"],
                },
                "deleted": False,
                "base_revision": 1,
            }
        ],
        device_id="dev_iphone_1",
        base_revision=2,
    )
    assert r3["revision"] == 3
    assert "playlist:pl_rem" in r3["merged_keys"]
    assert r3["conflicts"] == []

    pl_ent = next(e for e in r3["entities"] if e["entity_id"] == "pl_rem")
    assert [e["entry_id"] for e in pl_ent["payload"]["entries"]] == ["e_b", "e_c"]
    assert [e["recording_id"] for e in pl_ent["payload"]["entries"]] == ["rec_b", "rec_c"]
    assert [e["playlist_position"] for e in pl_ent["payload"]["entries"]] == [1, 2]
    assert "e_a" in pl_ent["payload"]["removed_entry_ids"]

    # Re-adding the same recording later with a NEW entry_id MUST succeed (OR-Set semantics)
    entry_a_readded = {
        "entry_id": "e_a_2",
        "recording_id": "rec_a",
        "release_id": None,
        "playlist_position": 3,
        "added_at": 4000,
    }
    r4 = lib.apply_library_sync_mutations(
        [
            {
                "entity_type": "playlist",
                "entity_id": "pl_rem",
                "payload": {
                    "playlist_id": "pl_rem",
                    "name": "Treino",
                    "description": "",
                    "entries": [entry_b, entry_c, entry_a_readded],
                    "removed_entry_ids": ["e_a"],
                },
                "deleted": False,
                "base_revision": 3,
            }
        ],
        device_id="dev_pc_0001",
        base_revision=3,
    )
    assert r4["revision"] == 4
    pl_ent4 = next(e for e in r4["entities"] if e["entity_id"] == "pl_rem")
    assert [e["entry_id"] for e in pl_ent4["payload"]["entries"]] == ["e_b", "e_c", "e_a_2"]


def test_private_tailscale_serve_and_direct_ip_allowed_without_pairing(
    tmp_path: Path, monkeypatch
) -> None:
    """Private Tailscale Serve (*.ts.net over CGNAT 100.64.0.0/10) and direct Tailscale IP
    MUST be recognized as private and allowed without pairing in desktop host mode."""
    monkeypatch.delenv("IMAGEX_MUSIC_LAN_TOKEN", raising=False)
    app = FastAPI()
    app.include_router(
        create_music_router(tmp_path / "ts_priv", None, lambda: False, desktop_host=True)
    )

    # 1. Tailscale Serve reverse proxy on desktop (client=127.0.0.1, Host=*.ts.net, XFF=100.80.1.2)
    ts_serve_client = TestClient(
        app,
        base_url="https://meu-pc.tail1234.ts.net",
        client=("127.0.0.1", 50010),
    )
    ts_serve_headers = {
        "x-forwarded-for": "100.80.1.2",
        "x-forwarded-host": "meu-pc.tail1234.ts.net",
        "x-forwarded-proto": "https",
        "origin": "https://meu-pc.tail1234.ts.net",
    }
    r_get = ts_serve_client.get("/api/music/library/sync?since=0", headers=ts_serve_headers)
    assert r_get.status_code == 200

    r_post = ts_serve_client.post(
        "/api/music/library/sync",
        json={"device_id": "dev_iphone_ts", "base_revision": 0, "mutations": []},
        headers=ts_serve_headers,
    )
    assert r_post.status_code == 200

    # 2. Direct Tailscale IPv4 CGNAT (100.64.0.0/10) without reverse proxy
    ts_direct_client = TestClient(
        app,
        base_url="http://100.80.1.1:8787",
        client=("100.80.1.2", 50011),
    )
    r_direct = ts_direct_client.get(
        "/api/music/library/sync?since=0",
        headers={"origin": "http://100.80.1.1:8787"},
    )
    assert r_direct.status_code == 200

    # 3. Tailscale Funnel (public internet via .ts.net) MUST stay blocked!
    funnel_headers = {
        **ts_serve_headers,
        "tailscale-funnel-request": "?1",
    }
    r_funnel = ts_serve_client.get("/api/music/library/sync?since=0", headers=funnel_headers)
    assert r_funnel.status_code == 403
    assert r_funnel.json()["detail"] == "public_tunnel_sync_disabled_without_auth"

    # 4. Spoofed .ts.net with public IP in X-Forwarded-For MUST stay blocked!
    public_xff_headers = {
        "x-forwarded-for": "93.184.216.34",
        "x-forwarded-host": "meu-pc.tail1234.ts.net",
        "origin": "https://meu-pc.tail1234.ts.net",
    }
    r_pub_xff = ts_serve_client.get("/api/music/library/sync?since=0", headers=public_xff_headers)
    assert r_pub_xff.status_code == 403
    assert r_pub_xff.json()["detail"] == "public_tunnel_sync_disabled_without_auth"
def test_playlist_merge_preserves_old_removals_after_more_than_500_changes():
    from src.server.music_library import MusicLibrary

    removed = [f"entry-{i}" for i in range(650)]
    stale = {"entries": [{"entry_id": removed[0], "recording_id": "old", "playlist_position": 1}]}
    current = {"entries": [], "removed_entry_ids": removed}
    merged, _ = MusicLibrary._merge_playlist_payloads(stale, current)
    assert len(merged["removed_entry_ids"]) == 650
    assert removed[0] in merged["removed_entry_ids"]
    assert merged["entries"] == []


def test_playlist_merge_unions_removed_source_keys_and_source_map():
    from src.server.music_library import MusicLibrary

    server = {
        "entries": [],
        "removedSourceKeys": ["src:a", "src:b"],
        "sourceMap": {"src:1": {"entry_id": "e_srv_1", "position": 1}},
    }
    client = {
        "entries": [],
        "removedSourceKeys": ["src:b", "src:c", 123, {"bad": True}],
        "sourceMap": {
            "src:1": {"entry_id": "e_cli_1", "position": 1},
            "src:2": {"entry_id": "e_cli_2", "position": 2},
            "src:dup": {"entry_id": "e_srv_1", "position": 3},
            "src:bad": "not-a-dict",
        },
    }
    merged, _ = MusicLibrary._merge_playlist_payloads(server, client)
    assert merged["removedSourceKeys"] == ["src:a", "src:b", "src:c"]
    assert merged["sourceMap"] == {
        "src:1": {"entry_id": "e_srv_1", "position": 1},
        "src:2": {"entry_id": "e_cli_2", "position": 2},
    }


def test_completion_rebase_returned_over_http_with_latest_entity(tmp_path, monkeypatch):
    monkeypatch.delenv("IMAGEX_MUSIC_LAN_TOKEN", raising=False)
    app = FastAPI()
    app.include_router(create_music_router(tmp_path, None, lambda: False, desktop_host=True))
    client = TestClient(app, base_url="http://localhost", client=("127.0.0.1", 50000))
    pid = "catalog-playlist:youtube_music:rebase_test"
    url = "/api/music/library/sync"

    def make_payload(order):
        return {
            "playlist_id": pid,
            "entries": [
                {"entry_id": k, "recording_id": k, "playlist_position": i + 1, "release_id": "ed", "added_at": 42}
                for i, k in enumerate(order)
            ],
            "removed_entry_ids": [],
        }

    r1 = client.post(
        url,
        headers=LOCAL_HEADERS,
        json={"device_id": "desktop_001", "base_revision": 0, "mutations": [
            {"entity_type": "playlist", "entity_id": pid, "payload": make_payload("ac")},
        ]},
    )
    assert r1.status_code == 200
    base_rev = r1.json()["revision"]

    r2 = client.post(
        url,
        headers=LOCAL_HEADERS,
        json={"device_id": "mobile_0001", "base_revision": base_rev, "mutations": [
            {"entity_type": "playlist", "entity_id": pid, "payload": make_payload("acd")},
        ]},
    )
    assert r2.status_code == 200
    server_rev = r2.json()["revision"]
    assert server_rev > base_rev

    # Request top-level base_revision is already at server_rev, while the completion mutation's
    # own base_revision is stale (base_rev). Server must return completion_rebase AND include
    # the latest server playlist in entities so the client can recompute.
    token = "completion_rebase_1"
    r3 = client.post(
        url,
        headers=LOCAL_HEADERS,
        json={"device_id": "desktop_001", "base_revision": server_rev, "mutations": [
            {
                "entity_type": "playlist",
                "entity_id": pid,
                "payload": make_payload("abcd"),
                "completion_id": token,
                "base_revision": base_rev,
            },
        ]},
    )
    assert r3.status_code == 200
    body = r3.json()
    assert body["applied"] == 0
    assert body["completion_acks"] == []
    assert body["completion_rebase"] == {token: server_rev}
    assert f"playlist:{pid}" in body["conflict_keys"]
    pl_entities = [e for e in body["entities"] if e["entity_id"] == pid]
    assert len(pl_entities) == 1
    assert [e["entry_id"] for e in pl_entities[0]["payload"]["entries"]] == list("acd")
