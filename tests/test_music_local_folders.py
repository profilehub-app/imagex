"""Tests for /api/music/local-folders (Phase 2)."""
from __future__ import annotations

from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from src.server.music_router import create_music_router


def _make_client(tmp_path: Path, *, client_host: str = "127.0.0.1", base_url: str = "http://127.0.0.1") -> TestClient:
    app = FastAPI()
    app.include_router(create_music_router(tmp_path / "music_data", None, lambda: False))
    return TestClient(app, base_url=base_url, client=(client_host, 50000))


def test_local_folders_crud_and_forbidden_dirs(tmp_path: Path) -> None:
    client = _make_client(tmp_path)
    headers = {"Origin": "http://127.0.0.1"}

    # Forbidden data/albums and data/videos paths rejected (A9)
    albums_dir = tmp_path / "data" / "albums"
    albums_dir.mkdir(parents=True)
    res_forbidden = client.post("/api/music/local-folders", json={"path": str(albums_dir)}, headers=headers)
    assert res_forbidden.status_code == 422
    assert res_forbidden.json()["detail"] == "forbidden_media_directory"

    # Valid music directory
    my_music = tmp_path / "MyMusic"
    my_music.mkdir()
    sample_file = my_music / "keep_me.txt"
    sample_file.write_text("do not delete", encoding="utf-8")

    created = client.post("/api/music/local-folders", json={"path": str(my_music)}, headers=headers)
    assert created.status_code == 201
    folder = created.json()
    assert folder["enabled"] is True

    # List folders
    listed = client.get("/api/music/local-folders")
    assert listed.status_code == 200
    assert len(listed.json()["folders"]) == 1

    # Toggle enabled -> False
    patched = client.patch(f"/api/music/local-folders/{folder['folder_id']}", json={"enabled": False}, headers=headers)
    assert patched.status_code == 200
    assert patched.json()["enabled"] is False

    # Scan disabled folder -> 409 folder_disabled
    scan_disabled = client.post(f"/api/music/local-folders/{folder['folder_id']}/scan", headers=headers)
    assert scan_disabled.status_code == 409
    assert scan_disabled.json()["detail"] == "folder_disabled"

    # Delete removes ONLY SQLite record, never files on disk
    deleted = client.delete(f"/api/music/local-folders/{folder['folder_id']}", headers=headers)
    assert deleted.status_code == 200
    assert sample_file.exists()


def test_local_folders_mutations_blocked_on_lan(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    token = "B" * 32
    monkeypatch.setenv("IMAGEX_MUSIC_LAN_TOKEN", token)
    my_music = tmp_path / "MyMusic"
    my_music.mkdir()

    client = _make_client(tmp_path, client_host="192.168.1.88", base_url="https://192.168.1.10")
    headers = {"Origin": "https://192.168.1.10", "X-ImageX-Music-Token": token}

    # GET is allowed on LAN
    assert client.get("/api/music/local-folders", headers=headers).status_code == 200

    # POST mutation is strictly loopback-only -> 403 desktop_host_required
    res = client.post("/api/music/local-folders", json={"path": str(my_music)}, headers=headers)
    assert res.status_code == 403
    assert res.json()["detail"] == "desktop_host_required"
