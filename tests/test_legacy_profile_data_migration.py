"""Tests for one-time legacy Profile Hub data migration on installed desktop builds."""
from __future__ import annotations

import json
from pathlib import Path
import sys

import pytest

from src.core import runtime_paths
from src.server import (
    profile_favorites_service,
    profile_hub_library,
    profile_local_service,
    profile_saved_directories_service,
    profile_video_favorites_service,
)


def _configure_installed_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[Path, Path]:
    program_dir = tmp_path / "Programs" / "IMAGEX"
    program_dir.mkdir(parents=True)
    exe_path = program_dir / "IMAGEX.exe"
    exe_path.write_text("", encoding="utf-8")
    (program_dir / runtime_paths.INSTALLED_MARKER_FILENAME).write_text("installed\n", encoding="utf-8")

    local_base = tmp_path / "LocalAppData"
    monkeypatch.delenv("IMAGEX_DATA_DIR", raising=False)
    monkeypatch.setenv("LOCALAPPDATA", str(local_base))
    monkeypatch.setenv("XDG_DATA_HOME", str(local_base))
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    monkeypatch.setattr(sys, "executable", str(exe_path))

    legacy_data_dir = program_dir / "data"
    target_data_dir = (local_base / "IMAGEX" / "data").resolve()
    return legacy_data_dir, target_data_dir


def test_profile_hub_services_use_app_base_dir():
    base_data = runtime_paths.get_app_base_dir() / "data"
    assert profile_favorites_service.FAVORITES_FILE == base_data / "favorite_profiles.json"
    assert profile_hub_library.WATCH_HISTORY_FILE == base_data / "profile_hub_watch_history.json"
    assert profile_hub_library.LIKED_MEDIA_FILE == base_data / "profile_hub_liked_videos.json"
    assert profile_hub_library.FAVORITE_MEDIA_FILE == base_data / "profile_hub_favorite_media.json"
    assert profile_hub_library.PLAYLISTS_FILE == base_data / "profile_hub_playlists.json"
    assert profile_saved_directories_service.DIRECTORIES_FILE == base_data / "saved_profile_directories.json"
    assert profile_video_favorites_service.FAVORITES_FILE == base_data / "favorite_profile_videos.json"
    assert profile_local_service.PROFILES_FILE == base_data / "local_profile_examples.json"


def test_migrates_all_legacy_files_once_and_cleans_up_sources(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    legacy_data, target_data = _configure_installed_env(tmp_path, monkeypatch)
    legacy_data.mkdir(parents=True)

    sample_payloads = {
        "favorite_profiles.json": [{"id": "creator-1", "name": "Creator 1"}],
        "profile_hub_watch_history.json": [{"key": "vid-1", "title": "Watch 1"}],
        "profile_hub_liked_videos.json": [{"key": "vid-2", "title": "Liked 1"}],
        "profile_hub_favorite_media.json": [{"key": "vid-3", "title": "Fav 1"}],
        "profile_hub_playlists.json": [{"id": "pl-1", "name": "My Playlist", "items": []}],
        "saved_profile_directories.json": [{"id": "dir-1", "name": "Dir"}],
        "favorite_profile_videos.json": [{"id": "legacy-vid-1", "title": "Legacy Fav"}],
    }
    for filename, payload in sample_payloads.items():
        (legacy_data / filename).write_text(json.dumps(payload), encoding="utf-8")

    # Demo profile file must NOT be migrated (prevents resurrecting old demo profile)
    demo_legacy = legacy_data / "local_profile_examples.json"
    demo_legacy.write_text(json.dumps([{"id": "demo:canonical", "favorited": True}]), encoding="utf-8")

    result = runtime_paths.migrate_legacy_profile_hub_data()
    assert result["status"] == "completed"
    assert set(result["migrated"]) == set(sample_payloads.keys())
    assert set(result["removed"]) == set(sample_payloads.keys())
    assert result["errors"] == []

    # Destination has exact data and legacy copies were removed
    for filename, payload in sample_payloads.items():
        dst = target_data / filename
        assert dst.is_file()
        assert json.loads(dst.read_text(encoding="utf-8")) == payload
        assert not (legacy_data / filename).exists()

    # Demo profile was NOT copied into target data dir
    assert not (target_data / "local_profile_examples.json").exists()
    assert demo_legacy.exists()

    # Marker exists so subsequent startups return immediately without re-scanning legacy dir
    marker = target_data / runtime_paths.LEGACY_PROFILE_HUB_MIGRATION_MARKER
    assert marker.is_file()
    marker_data = json.loads(marker.read_text(encoding="utf-8"))
    assert marker_data["completed"] is True

    # Even if user later clears destination and a file reappears in legacy, migration NEVER runs again
    (target_data / "favorite_profiles.json").write_text("[]", encoding="utf-8")
    (legacy_data / "favorite_profiles.json").write_text(
        json.dumps([{"id": "resurrected-creator"}]), encoding="utf-8"
    )
    second = runtime_paths.migrate_legacy_profile_hub_data()
    assert second["status"] == "already_migrated"
    assert json.loads((target_data / "favorite_profiles.json").read_text(encoding="utf-8")) == []


def test_preserves_non_empty_destination_and_restores_empty_or_zero_byte_destination(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    legacy_data, target_data = _configure_installed_env(tmp_path, monkeypatch)
    legacy_data.mkdir(parents=True)
    target_data.mkdir(parents=True)

    # Case 1: Destination already has newer non-empty data -> keep destination, clean stale legacy duplicate
    (legacy_data / "favorite_profiles.json").write_text(json.dumps([{"id": "old-a"}]), encoding="utf-8")
    (target_data / "favorite_profiles.json").write_text(json.dumps([{"id": "new-b"}]), encoding="utf-8")

    # Case 2: Destination exists as empty list [] while legacy has real data -> migrate legacy
    (legacy_data / "profile_hub_playlists.json").write_text(json.dumps([{"id": "pl-real", "name": "Real"}]), encoding="utf-8")
    (target_data / "profile_hub_playlists.json").write_text("[]", encoding="utf-8")

    # Case 3: Destination exists as 0-byte file while legacy has UTF-8 BOM JSON -> restore & strip BOM
    bom_payload = b"\xef\xbb\xbf" + json.dumps([{"key": "h1"}]).encode("utf-8")
    (legacy_data / "profile_hub_watch_history.json").write_bytes(bom_payload)
    (target_data / "profile_hub_watch_history.json").write_bytes(b"")

    result = runtime_paths.migrate_legacy_profile_hub_data()
    assert result["status"] == "completed"
    assert "favorite_profiles.json" in result["kept_existing"]
    assert "profile_hub_playlists.json" in result["migrated"]
    assert "profile_hub_watch_history.json" in result["migrated"]
    assert json.loads((target_data / "favorite_profiles.json").read_text(encoding="utf-8")) == [{"id": "new-b"}]
    assert json.loads((target_data / "profile_hub_playlists.json").read_text(encoding="utf-8")) == [{"id": "pl-real", "name": "Real"}]
    assert not (target_data / "profile_hub_watch_history.json").read_bytes().startswith(b"\xef\xbb\xbf")
    assert json.loads((target_data / "profile_hub_watch_history.json").read_text(encoding="utf-8")) == [{"key": "h1"}]
    assert not (legacy_data / "favorite_profiles.json").exists()
    assert not (legacy_data / "profile_hub_playlists.json").exists()
    assert not (legacy_data / "profile_hub_watch_history.json").exists()


def test_corrupted_legacy_json_is_skipped_and_still_writes_marker_to_avoid_retry_loop(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    legacy_data, target_data = _configure_installed_env(tmp_path, monkeypatch)
    legacy_data.mkdir(parents=True)

    broken = legacy_data / "favorite_profiles.json"
    broken.write_text("{corrupted json", encoding="utf-8")
    scalar = legacy_data / "saved_profile_directories.json"
    scalar.write_text("null", encoding="utf-8")

    result = runtime_paths.migrate_legacy_profile_hub_data()
    assert result["status"] == "completed_with_skipped"
    assert broken.exists()
    assert scalar.exists()
    assert not (target_data / "favorite_profiles.json").exists()
    assert (target_data / runtime_paths.LEGACY_PROFILE_HUB_MIGRATION_MARKER).is_file()

    # Next startup does NOT retry infinitely
    second = runtime_paths.migrate_legacy_profile_hub_data()
    assert second["status"] == "already_migrated"


def test_fresh_install_marks_completed_immediately(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    _legacy_data, target_data = _configure_installed_env(tmp_path, monkeypatch)

    first = runtime_paths.migrate_legacy_profile_hub_data()
    assert first["status"] == "completed"
    assert first["migrated"] == []
    assert (target_data / runtime_paths.LEGACY_PROFILE_HUB_MIGRATION_MARKER).is_file()

    second = runtime_paths.migrate_legacy_profile_hub_data()
    assert second["status"] == "already_migrated"


def test_skips_in_dev_mode_and_when_imagex_data_dir_override_is_set(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    # Dev mode (not frozen)
    monkeypatch.setattr(sys, "frozen", False, raising=False)
    dev_res = runtime_paths.migrate_legacy_profile_hub_data()
    assert dev_res["status"] == "skipped_not_installed"

    # Installed mode with explicit IMAGEX_DATA_DIR override
    legacy_data, _target_data = _configure_installed_env(tmp_path, monkeypatch)
    legacy_data.mkdir(parents=True)
    (legacy_data / "favorite_profiles.json").write_text(json.dumps([{"id": "creator-x"}]), encoding="utf-8")
    custom_dir = tmp_path / "CustomOverride"
    monkeypatch.setenv("IMAGEX_DATA_DIR", str(custom_dir))

    override_res = runtime_paths.migrate_legacy_profile_hub_data()
    assert override_res["status"] == "skipped_data_dir_override"
    assert (legacy_data / "favorite_profiles.json").exists()
    assert not (custom_dir / "data" / "favorite_profiles.json").exists()
