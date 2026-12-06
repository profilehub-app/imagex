"""Tests for Windows installed-app layout, metadata, Inno Setup manifest, and silent updates."""
from __future__ import annotations

import ast
import io
import json
from pathlib import Path
import shutil
import sys
from unittest.mock import patch

import pytest

from scripts import generate_windows_version_info as version_gen
from src import main as app_main
from src.core import runtime_paths
from src.updater import updater

ROOT = Path(__file__).resolve().parents[1]


class _BinaryResponse:
    def __init__(self, payload: bytes, content_length: int | None = None):
        self._stream = io.BytesIO(payload)
        self._length = len(payload) if content_length is None else content_length

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def getheader(self, _name, _default=0):
        return str(self._length)

    def read(self, size: int = -1) -> bytes:
        return self._stream.read(size)


def test_installed_app_uses_localappdata_imagex(tmp_path: Path, monkeypatch):
    program_dir = tmp_path / "Programs" / "IMAGEX"
    program_dir.mkdir(parents=True)
    exe_path = program_dir / "IMAGEX.exe"
    exe_path.write_text("", encoding="utf-8")
    (program_dir / runtime_paths.INSTALLED_MARKER_FILENAME).write_text("installed\n", encoding="utf-8")

    local_appdata = tmp_path / "LocalAppData"
    monkeypatch.delenv("IMAGEX_DATA_DIR", raising=False)
    monkeypatch.setenv("LOCALAPPDATA", str(local_appdata))
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    monkeypatch.setattr(sys, "executable", str(exe_path))

    assert runtime_paths.is_installed_app() is True
    resolved = runtime_paths.get_app_base_dir()
    assert resolved == (local_appdata / "IMAGEX").resolve()
    assert resolved.is_dir()


def test_imagex_data_dir_override_takes_precedence(tmp_path: Path, monkeypatch):
    custom_dir = tmp_path / "CustomData"
    monkeypatch.setenv("IMAGEX_DATA_DIR", str(custom_dir))
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    monkeypatch.setattr(sys, "executable", str(tmp_path / "IMAGEX.exe"))

    resolved = runtime_paths.get_app_base_dir()
    assert resolved == custom_dir.resolve()
    assert resolved.is_dir()


def test_generate_windows_version_info_renders_valid_metadata(tmp_path: Path):
    version = version_gen.read_app_version()
    assert version
    out_file = tmp_path / "version_info.py"
    returned = version_gen.write_version_info(out_file)
    assert returned == version

    rendered = out_file.read_text(encoding="utf-8")
    ast.parse(rendered)
    assert "VSVersionInfo(" in rendered
    assert "u'ProductName', u'IMAGEX'" in rendered
    assert f"u'ProductVersion', u'{version}'" in rendered


def test_pyinstaller_spec_supports_onedir_and_version_info():
    spec_path = ROOT / "imagex-build.spec"
    text = spec_path.read_text(encoding="utf-8")
    ast.parse(text)
    assert "IMAGEX_BUILD_MODE" in text
    assert "IMAGEX_VERSION_INFO_FILE" in text
    assert "COLLECT(" in text
    assert "exclude_binaries=True" in text


def test_inno_setup_manifest_and_installer_builder_exist():
    iss_path = ROOT / "installer" / "imagex.iss"
    bat_path = ROOT / "build_installer.bat"
    assert iss_path.is_file()
    assert bat_path.is_file()

    iss = iss_path.read_text(encoding="utf-8")
    for required in (
        "AppId={{8F3E4B2A-6C1D-4E9A-9B7F-2D5A1E8C4F10}}",
        "PrivilegesRequired=lowest",
        "AppUserModelID",
        runtime_paths.WINDOWS_APP_USER_MODEL_ID,
        r"Software\Classes\imagex",
        r"App Paths\{#MyAppExeName}",
        "CloseApplications=force",
        "RestartApplications=yes",
        "skipifnotsilent",
    ):
        assert required in iss

    bat = bat_path.read_text(encoding="utf-8")
    assert "IMAGEX_BUILD_MODE=onedir" in bat
    assert ".imagex-installed" in bat
    assert "installer\\imagex.iss" in bat


def test_is_protocol_launch_distinguishes_imagex_uri_from_http():
    assert app_main._is_protocol_launch("imagex://track/123") is True
    assert app_main._is_protocol_launch("  IMAGEX://open ") is True
    assert app_main._is_protocol_launch("https://example.com/gallery") is False
    assert app_main._is_protocol_launch(None) is False


def test_check_for_updates_detects_installer_and_portable_assets(monkeypatch):
    release_payload = json.dumps({
        "tag_name": "v9.9.9",
        "name": "v9.9.9",
        "body": "Release notes",
        "published_at": "2026-12-06T00:00:00Z",
        "html_url": "https://example.invalid/releases/v9.9.9",
        "assets": [
            {
                "name": "IMAGEX-Setup-9.9.9.exe",
                "browser_download_url": "https://example.invalid/IMAGEX-Setup-9.9.9.exe",
                "size": 123456,
            },
            {
                "name": "IMAGEX.exe",
                "browser_download_url": "https://example.invalid/IMAGEX.exe",
                "size": 654321,
            },
        ],
    }).encode("utf-8")

    monkeypatch.setattr(updater, "_cached_check", None)
    monkeypatch.setattr(updater, "_last_check_time", 0.0)
    monkeypatch.setattr(updater, "is_installed_app", lambda: True)
    with patch.object(updater.urllib.request, "urlopen", return_value=_BinaryResponse(release_payload)):
        info = updater.check_for_updates("5.10.6", force=True)

    assert info["update_available"] is True
    assert info["is_installed_app"] is True
    assert info["has_installer_asset"] is True
    assert info["installer_asset_name"] == "IMAGEX-Setup-9.9.9.exe"
    assert info["exe_asset_name"] == "IMAGEX.exe"


def test_installed_app_update_rejects_bad_download_and_launches_silent_setup(tmp_path: Path, monkeypatch):
    payload = Path(sys.executable).read_bytes()
    fake_meipass = str(tmp_path / "_MEI77777")
    monkeypatch.setenv("_PYI_ARCHIVE_FILE", str(tmp_path / "IMAGEX.exe"))
    monkeypatch.setenv("_MEIPASS2", fake_meipass)
    monkeypatch.setattr(updater.sys, "_MEIPASS", fake_meipass, raising=False)

    with patch.object(updater.urllib.request, "urlopen", return_value=_BinaryResponse(b"bad", 3)), \
         patch.object(updater.subprocess, "Popen") as launch:
        with pytest.raises(ValueError, match="update_invalid_download"):
            updater._execute_installed_app_update("https://example.invalid/setup.exe", 3)
        launch.assert_not_called()

    with patch.object(updater.urllib.request, "urlopen", return_value=_BinaryResponse(payload, len(payload))), \
         patch.object(updater.subprocess, "Popen") as launch, \
         patch.object(updater.time, "sleep"), \
         patch.object(updater.os, "_exit") as exit_mock:
        updater._execute_installed_app_update("https://example.invalid/setup.exe", len(payload))

    cmd = launch.call_args.args[0]
    env = launch.call_args.kwargs["env"]
    staging_dir = Path(launch.call_args.kwargs["cwd"])
    try:
        assert cmd[0].endswith("IMAGEX-Setup.exe")
        assert "/VERYSILENT" in cmd
        assert "/CLOSEAPPLICATIONS" in cmd
        assert "/RESTARTAPPLICATIONS" in cmd
        assert "_PYI_ARCHIVE_FILE" not in env
        assert "_MEIPASS2" not in env
        exit_mock.assert_called_once_with(0)
    finally:
        shutil.rmtree(staging_dir, ignore_errors=True)


def test_github_release_workflow_builds_and_attaches_windows_installer():
    workflow = (ROOT / ".github" / "workflows" / "build.yml").read_text(encoding="utf-8")
    assert "IMAGEX_BUILD_MODE" in workflow
    assert "installer\\imagex.iss" in workflow
    assert "dist/installer/IMAGEX-Setup-*.exe" in workflow
    assert "actions/attest-build-provenance" in workflow
    assert "attestations: write" in workflow
    assert "id-token: write" in workflow
    assert "SHA256SUMS.txt" in workflow
    assert "virustotal.com/gui/file/" in workflow
    assert "IMAGEX_RELEASE_BODY_FILE" in workflow
    import re
    for rel in re.findall(r"scripts/[A-Za-z0-9_.\-]+", workflow):
        assert (ROOT / rel).is_file(), f"Missing workflow script: {rel}"
