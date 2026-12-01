from hashlib import sha256
import io
import os
from pathlib import Path
import runpy
import sys
from zipfile import ZipFile

import pytest

from scripts import stage_windows_ffprobe as stager


def make_archive():
    stream = io.BytesIO()
    with ZipFile(stream, "w") as archive:
        archive.writestr(f"{stager.ARCHIVE_ROOT}/bin/ffprobe.exe", b"probe")
        archive.writestr(f"{stager.ARCHIVE_ROOT}/bin/ffmpeg.exe", b"not wanted")
        archive.writestr(f"{stager.ARCHIVE_ROOT}/LICENSE", b"license")
    return stream.getvalue()


def test_stage_caches_only_verified_archive_and_extracts_only_probe(tmp_path, monkeypatch):
    data = make_archive()
    local, out, second = (tmp_path / name for name in ("local", "out", "second"))
    out.mkdir()
    second.mkdir()
    monkeypatch.setenv("LOCALAPPDATA", str(local))
    monkeypatch.setattr(stager, "ARCHIVE_SHA256", sha256(data).hexdigest())
    downloads = []

    def download(url, **kwargs):
        downloads.append(url)
        return io.BytesIO(data)

    monkeypatch.setattr(stager, "urlopen", download)
    stager.stage(out)
    stager.stage(second)
    assert downloads == [stager.DOWNLOAD_URL]
    assert {p.name for p in out.iterdir()} == {"ffprobe.exe", "LICENSE", "NOTICE.txt"}
    assert (second / "ffprobe.exe").read_bytes() == b"probe"


def test_stage_rejects_wrong_checksum_without_extracting(tmp_path, monkeypatch):
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "local"))
    monkeypatch.setattr(stager, "urlopen", lambda *_a, **_kw: io.BytesIO(make_archive()))
    out = tmp_path / "out"
    out.mkdir()
    with pytest.raises(RuntimeError, match="SHA-256"):
        stager.stage(out)
    assert not list(out.iterdir())
    assert not list((tmp_path / "local" / "IMAGEX" / "build-tools").iterdir())


def test_release_copies_the_compiled_probe_and_notices(tmp_path, monkeypatch):
    runtime = tmp_path / "runtime"
    out = tmp_path / "out"
    runtime.mkdir()
    out.mkdir()
    for name in stager.STAGED_FILES:
        (runtime / name).write_text(name)
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("IMAGEX_RELEASE_FFPROBE_DIR", str(runtime))
    stager.stage(out)
    assert {p.name: p.read_text() for p in out.iterdir()} == {name: name for name in stager.STAGED_FILES}


def test_ci_refuses_to_fall_back_to_the_local_probe(tmp_path, monkeypatch):
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.delenv("IMAGEX_RELEASE_FFPROBE_DIR", raising=False)
    with pytest.raises(RuntimeError, match="release FFprobe"):
        stager.stage(tmp_path)


@pytest.mark.parametrize("frozen,present", [(True, True), (True, False), (False, True)])
def test_hook_exposes_probe_only_in_a_windows_bundle(tmp_path, monkeypatch, frozen, present):
    tools = tmp_path / "media-tools"
    if present:
        tools.mkdir()
        (tools / "ffprobe.exe").touch()
    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(sys, "frozen", frozen, raising=False)
    monkeypatch.setattr(sys, "_MEIPASS", str(tmp_path), raising=False)
    monkeypatch.setenv("PATH", "HostPath")
    hook = Path(__file__).resolve().parents[1] / "scripts" / "pyinstaller_ffprobe_hook.py"
    runpy.run_path(str(hook))
    expected = str(tools) + os.pathsep + "HostPath" if frozen and present else "HostPath"
    assert os.environ["PATH"] == expected
