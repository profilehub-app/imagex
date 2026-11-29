"""Isolated update tests: no application startup, network or personal files."""
import io
import struct
import sys
import subprocess
from pathlib import Path
from unittest.mock import patch

import pytest

from src.updater import updater


def windows_executable_fixture():
    return Path(sys.executable).read_bytes()


class Response:
    def __init__(self, payload, content_length):
        self.stream = io.BytesIO(payload)
        self.content_length = content_length

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def getheader(self, _name, _default=0):
        return str(self.content_length)

    def read(self, size):
        return self.stream.read(size)


@pytest.mark.parametrize("payload,length,expected", [
    (b"", 0, 0),
    (b"not an executable", 17, 17),
    (windows_executable_fixture()[:-1], len(windows_executable_fixture()), len(windows_executable_fixture())),
    (windows_executable_fixture(), len(windows_executable_fixture()), len(windows_executable_fixture()) + 1),
], ids=["empty", "not-pe", "truncated", "wrong-size"])
def test_bad_download_never_schedules_replacement(tmp_path, payload, length, expected):
    original = tmp_path / "app.exe"
    original.write_bytes(b"original")
    with patch.object(updater.sys, "executable", str(original)), \
         patch.object(updater.urllib.request, "urlopen", return_value=Response(payload, length)), \
         patch.object(updater.subprocess, "Popen") as launch:
        with pytest.raises(ValueError, match="update_invalid_download"):
            updater._execute_frozen_exe_update("https://example.invalid/fixture.exe", expected)
        launch.assert_not_called()
    assert original.read_bytes() == b"original"
    assert list(tmp_path.iterdir()) == [original]


def test_valid_download_stages_outside_app_dir_and_strips_pyinstaller_env(tmp_path, monkeypatch):
    app_dir = tmp_path / "desktop"
    app_dir.mkdir()
    original = app_dir / "IMAGEX.exe"
    original.write_bytes(b"original")
    payload = windows_executable_fixture()
    fake_meipass = str(tmp_path / "_MEI99999")
    monkeypatch.setenv("_PYI_ARCHIVE_FILE", str(original))
    monkeypatch.setenv("_PYI_PARENT_PROCESS_LEVEL", "1")
    monkeypatch.setenv("_PYI_APPLICATION_HOME_DIR", fake_meipass)
    monkeypatch.setenv("_MEIPASS2", fake_meipass)
    monkeypatch.setenv("PLAYWRIGHT_NODEJS_PATH", str(Path(fake_meipass) / "playwright" / "driver" / "node.exe"))
    monkeypatch.setenv("PLAYWRIGHT_BROWSERS_PATH", str(Path(fake_meipass) / "b"))
    monkeypatch.setenv("PATH", fake_meipass + ";" + str(Path(sys.executable).parent))
    updater._update_state["status"] = "in_progress"
    try:
        with patch.object(updater.sys, "executable", str(original)), \
             patch.object(updater.sys, "_MEIPASS", fake_meipass, create=True), \
             patch.object(updater.urllib.request, "urlopen", return_value=Response(payload, len(payload))), \
             patch.object(updater.subprocess, "Popen") as launch, \
             patch.object(updater.time, "sleep"), \
             patch.object(updater.os, "_exit"):
            updater._execute_frozen_exe_update("https://example.invalid/fixture.exe", len(payload))
        env = launch.call_args.kwargs["env"]
        script = Path(launch.call_args.args[0][-1]).read_text(encoding="utf-8")
        staging_dir = Path(env["IMAGEX_UPDATE_STAGING"])
        assert list(app_dir.iterdir()) == [original]
        assert staging_dir != app_dir and staging_dir.exists()
        assert Path(env["IMAGEX_UPDATE_NEW"]).parent == staging_dir
        assert Path(env["IMAGEX_UPDATE_NEW"]).read_bytes() == payload
        assert Path(env["IMAGEX_UPDATE_BACKUP"]).parent == staging_dir
        assert env["IMAGEX_UPDATE_DIR"] == str(app_dir)
        assert "_PYI_ARCHIVE_FILE" not in env
        assert "_PYI_PARENT_PROCESS_LEVEL" not in env
        assert "_PYI_APPLICATION_HOME_DIR" not in env
        assert "_MEIPASS2" not in env
        assert "PLAYWRIGHT_NODEJS_PATH" not in env
        assert "PLAYWRIGHT_BROWSERS_PATH" not in env
        assert fake_meipass not in env["PATH"]
        assert 'goto restore' in script and 'fc /b' in script
        assert updater._update_state["status"] == "in_progress"
        assert original.read_bytes() == b"original"
    finally:
        shutil_dir = locals().get("staging_dir")
        if shutil_dir and shutil_dir.exists():
            import shutil
            shutil.rmtree(shutil_dir, ignore_errors=True)


def test_failed_download_is_reported_as_error_by_update_sequence(tmp_path):
    original = tmp_path / "app.exe"
    original.write_bytes(b"original")
    check = {"exe_asset_url": "https://example.invalid/fixture.exe", "exe_asset_size": 100}
    with patch.object(updater, "_cached_check", check), \
         patch.object(updater, "is_frozen", return_value=True), \
         patch.object(updater.sys, "executable", str(original)), \
         patch.object(updater.urllib.request, "urlopen", return_value=Response(b"", 0)), \
         patch.object(updater.subprocess, "Popen") as launch:
        updater._execute_update_sequence()
    assert updater.get_update_status()["status"] == "error"
    assert updater.get_update_status()["error"] == "update_invalid_download"
    launch.assert_not_called()
    assert original.read_bytes() == b"original"


@pytest.mark.parametrize("case", ["swap", "rollback", "backup_failure", "lock_timeout"])
def test_windows_copy_rollback_and_cleanup_in_isolated_staging(tmp_path, case):
    app_dir = tmp_path / "desktop"
    app_dir.mkdir()
    original = app_dir / "IMAGEX.exe"
    old = b"original fixture"
    original.write_bytes(old)
    payload = windows_executable_fixture()
    with patch.object(updater.sys, "executable", str(original)), \
         patch.object(updater.urllib.request, "urlopen", return_value=Response(payload, len(payload))), \
         patch.object(updater.subprocess, "Popen") as launch, \
         patch.object(updater.time, "sleep"), patch.object(updater.os, "_exit"):
        updater._execute_frozen_exe_update("https://example.invalid/fixture.exe", len(payload))
    env = launch.call_args.kwargs["env"]
    staging_dir = Path(env["IMAGEX_UPDATE_STAGING"])
    script = Path(launch.call_args.args[0][-1])
    launch_marker = tmp_path / "relaunched.txt"
    # Exercise the real copy/rollback/cleanup commands while recording the relaunch instead of starting the binary.
    body = script.read_text(encoding="utf-8")
    assert 'start "" /D "%IMAGEX_UPDATE_DIR%" "%IMAGEX_UPDATE_CURRENT%"' in body
    body = body.replace(
        'start "" /D "%IMAGEX_UPDATE_DIR%" "%IMAGEX_UPDATE_CURRENT%" %IMAGEX_UPDATE_ARGS%',
        f'echo relaunched>"%IMAGEX_TEST_LAUNCH_MARKER%"',
    ).replace(
        'start "" /D "%IMAGEX_UPDATE_DIR%" "%IMAGEX_UPDATE_CURRENT%"',
        f'echo relaunched>"%IMAGEX_TEST_LAUNCH_MARKER%"',
    )
    script.write_text(body, encoding="utf-8")
    env["IMAGEX_TEST_LAUNCH_MARKER"] = str(launch_marker)
    lock_proc = None
    try:
        if case == "rollback":
            Path(env["IMAGEX_UPDATE_NEW"]).unlink()
        elif case == "backup_failure":
            env["IMAGEX_UPDATE_BACKUP"] = str(tmp_path / "missing-directory" / "backup.exe")
        elif case == "lock_timeout":
            original.write_bytes(payload)
            old = payload
            env["IMAGEX_UPDATE_LOCK_RETRIES"] = "2"
            lock_proc = subprocess.Popen(
                [str(original), "-c", "import time; time.sleep(5)"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            import time
            time.sleep(0.3)
        result = subprocess.run(["cmd.exe", "/d", "/c", str(script)], env=env, cwd=app_dir,
                                capture_output=True, timeout=15, creationflags=subprocess.CREATE_NO_WINDOW)
    finally:
        if lock_proc is not None:
            lock_proc.terminate()
            lock_proc.wait(timeout=5)
    assert result.returncode == 0
    assert original.read_bytes() == (payload if case == "swap" else old)
    assert list(app_dir.iterdir()) == [original]
    assert not staging_dir.exists()
    assert launch_marker.read_text(encoding="utf-8").strip() == "relaunched"


def test_windows_updater_waits_for_running_executable_unlock_and_relaunches(tmp_path, monkeypatch):
    import os
    import shutil
    import time

    base_exe = Path(getattr(sys, "_base_executable", sys.executable))
    if not base_exe.is_file():
        base_exe = Path(sys.executable)
    app_dir = tmp_path / "desktop space"
    app_dir.mkdir()
    original = app_dir / "IMAGEX.exe"
    shutil.copyfile(base_exe, original)
    old = original.read_bytes()
    # Appending padding after the last PE section preserves valid headers/section offsets for validation.
    payload = old + b"\x00" * 64
    monkeypatch.setenv("PATH", str(base_exe.parent) + os.pathsep + os.environ.get("PATH", ""))

    with patch.object(updater.sys, "executable", str(original)), \
         patch.object(updater.urllib.request, "urlopen", return_value=Response(payload, len(payload))), \
         patch.object(updater.subprocess, "Popen") as launch, \
         patch.object(updater.time, "sleep"), patch.object(updater.os, "_exit"):
        updater._execute_frozen_exe_update("https://example.invalid/fixture.exe", len(payload))

    env = launch.call_args.kwargs["env"]
    staging_dir = Path(env["IMAGEX_UPDATE_STAGING"])
    script = Path(launch.call_args.args[0][-1])
    relaunch_marker = tmp_path / "restarted.txt"
    helper_py = tmp_path / "on_relaunch.py"
    helper_py.write_text(
        f"import pathlib\npathlib.Path(r'{relaunch_marker}').write_text('ok', encoding='utf-8')\n",
        encoding="utf-8",
    )
    env["IMAGEX_UPDATE_ARGS"] = f'"{helper_py}"'

    # Simulate PyInstaller bootloader holding lock on IMAGEX.exe for ~2 seconds after exit
    locker = subprocess.Popen(
        [str(original), "-c", "import time; time.sleep(2.2)"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        time.sleep(0.3)
        proc = subprocess.Popen(
            ["cmd.exe", "/d", "/c", str(script)],
            cwd=app_dir,
            env=env,
            creationflags=subprocess.CREATE_NEW_PROCESS_GROUP | getattr(subprocess, "DETACHED_PROCESS", 0x00000008),
        )
        proc.wait(timeout=20)
    finally:
        locker.wait(timeout=5)

    deadline = time.time() + 5
    while time.time() < deadline and not relaunch_marker.exists():
        time.sleep(0.1)

    assert proc.returncode == 0
    assert original.read_bytes() == payload
    assert list(app_dir.iterdir()) == [original]
    assert not staging_dir.exists()
    assert relaunch_marker.read_text(encoding="utf-8") == "ok"


def test_corrupt_pe_section_offsets_are_rejected(tmp_path):
    payload = bytearray(windows_executable_fixture())
    pe_offset = struct.unpack_from("<I", payload, 60)[0]
    optional_size = struct.unpack_from("<H", payload, pe_offset + 20)[0]
    section_table = pe_offset + 24 + optional_size
    struct.pack_into("<I", payload, section_table + 20, len(payload) + 1)
    candidate = tmp_path / "corrupt.exe"
    candidate.write_bytes(payload)
    with pytest.raises(ValueError, match="update_invalid_download"):
        updater._validate_downloaded_executable(str(candidate), len(payload), len(payload))


def test_collect_safe_relaunch_args_preserves_validated_server_flags_only():
    with patch.object(updater, "is_frozen", return_value=False):
        assert updater._collect_safe_relaunch_args(["--server", "--port", "8100"]) == ""
    with patch.object(updater, "is_frozen", return_value=True):
        assert updater._collect_safe_relaunch_args(
            ["--server", "--no-window", "--port", "9000", "--host", "127.0.0.1", "&calc.exe", "--port", "bad"]
        ) == "--server --no-window --port 9000 --host 127.0.0.1"
