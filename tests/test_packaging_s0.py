"""Sprint 0 packaging and browser runtime contract tests for IMAGEX Studio (Workstream 3)."""
from __future__ import annotations

import ast
from hashlib import sha256
import io
import os
from pathlib import Path
import re
import runpy
import sys
from unittest.mock import AsyncMock
from zipfile import ZipFile

import pytest

from scripts import stage_windows_ffprobe as stager
from src.browser import provisioning as browser_provisioning
from src.server.studio import browser_runtime

ROOT = Path(__file__).resolve().parents[1]

APPROVED_STUDIO_PACKAGES = {
    "numpy",
    "onnxruntime",
    "faster-whisper",
    "opencv-python-headless",
    "sentencepiece",
    "pillow-heif",
}

FORBIDDEN_PACKAGES = {
    "torch",
    "torchvision",
    "torchaudio",
    "scipy",
    "matplotlib",
    "sympy",
    "numba",
    "llvmlite",
    "tensorboard",
    "moderngl",
}

V633_CORE_PACKAGES = {
    "fastapi",
    "uvicorn",
    "httpx",
    "pillow",
    "pydantic",
    "playwright",
    "pywebview",
    "imageio-ffmpeg",
    "mutagen",
    "selectolax",
}


def _normalize_pkg_name(name: str) -> str:
    return re.sub(r"[-_.]+", "-", name.strip().lower())


def _parse_requirements(path: Path, seen: set[Path] | None = None) -> dict[str, str]:
    """Parse a pip requirements file recursively, resolving -r includes."""
    resolved = path.resolve()
    seen = seen if seen is not None else set()
    if resolved in seen:
        return {}
    seen.add(resolved)

    packages: dict[str, str] = {}
    for raw_line in resolved.read_text(encoding="utf-8").splitlines():
        line = raw_line.split("#", 1)[0].strip()
        if not line:
            continue
        if line.startswith(("-r ", "--requirement ")):
            target = line.split(None, 1)[1].strip()
            packages.update(_parse_requirements(resolved.parent / target, seen))
            continue
        match = re.match(r"^([A-Za-z0-9_.-]+)(?:\[[^\]]+\])?(.*)$", line)
        assert match, f"Unparseable requirement line in {path.name}: {raw_line!r}"
        pkg_name = _normalize_pkg_name(match.group(1))
        packages[pkg_name] = line
    return packages


def _make_ffmpeg_essentials_zip(ffmpeg_bytes: bytes = b"ffmpeg-bin", ffprobe_bytes: bytes = b"ffprobe-bin") -> bytes:
    stream = io.BytesIO()
    with ZipFile(stream, "w") as archive:
        archive.writestr(f"{stager.ARCHIVE_ROOT}/bin/ffmpeg.exe", ffmpeg_bytes)
        archive.writestr(f"{stager.ARCHIVE_ROOT}/bin/ffprobe.exe", ffprobe_bytes)
        archive.writestr(f"{stager.ARCHIVE_ROOT}/LICENSE", b"gpl-license")
    return stream.getvalue()


def test_requirements_contain_six_approved_studio_packages_and_zero_forbidden():
    req_pkgs = _parse_requirements(ROOT / "requirements.txt")
    build_pkgs = _parse_requirements(ROOT / "requirements-build.txt")

    for label, pkgs in (("requirements.txt", req_pkgs), ("requirements-build.txt", build_pkgs)):
        missing_approved = APPROVED_STUDIO_PACKAGES - set(pkgs)
        assert not missing_approved, f"{label} missing approved Studio packages: {sorted(missing_approved)}"

        present_forbidden = FORBIDDEN_PACKAGES & set(pkgs)
        assert not present_forbidden, f"{label} contains forbidden packages: {sorted(present_forbidden)}"

        missing_core = V633_CORE_PACKAGES - set(pkgs)
        assert not missing_core, f"{label} dropped v6.3.3 core packages: {sorted(missing_core)}"

    assert "pillow-heif>=0.18.0" in req_pkgs["pillow-heif"]
    assert "pyinstaller" in build_pkgs


@pytest.mark.parametrize(
    "rel_path",
    [
        "imagex-build.spec",
        "scripts/stage_windows_ffprobe.py",
        "scripts/pyinstaller_ffprobe_hook.py",
        "src/server/studio/browser_runtime.py",
    ],
)
def test_packaging_and_runtime_files_parse_cleanly_as_python_ast(rel_path: str):
    source = (ROOT / rel_path).read_text(encoding="utf-8")
    tree = ast.parse(source, filename=rel_path)
    assert isinstance(tree, ast.Module)


def test_imagex_build_spec_covers_media_tools_collect_all_upx_exclude_and_manifest():
    spec_text = (ROOT / "imagex-build.spec").read_text(encoding="utf-8")

    # Compatibility with build_executable.bat and onedir mode
    assert "IMAGEX_BUILD_MODE" in spec_text
    assert "_BUILD_MODE == 'onedir'" in spec_text
    assert "COLLECT(" in spec_text

    # media-tools with both ffmpeg.exe and ffprobe.exe
    assert '"media-tools"' in spec_text or "'media-tools'" in spec_text
    assert "ffmpeg.exe" in spec_text
    assert "ffprobe.exe" in spec_text
    assert "stage_media_tools" in spec_text

    # Safe conditional collect_all for Studio packages
    assert "_collect_optional" in spec_text
    for pkg in ("onnxruntime", "ctranslate2", "faster_whisper", "cv2", "sentencepiece", "pillow_heif"):
        assert f"'{pkg}'" in spec_text

    # Optional models_manifest.json inclusion in datas
    assert "models_manifest.json" in spec_text

    # Critical DLLs & binaries protected in _UPX_EXCLUDE
    assert "_UPX_EXCLUDE" in spec_text
    assert "upx_exclude=_UPX_EXCLUDE" in spec_text
    for pattern in (
        "onnxruntime*.dll",
        "cv2*.pyd",
        "ffmpeg.exe",
        "ffprobe.exe",
        "avcodec*.dll",
        "avformat*.dll",
        "avutil*.dll",
        "swscale*.dll",
        "swresample*.dll",
        "_pillow_heif*.pyd",
    ):
        assert pattern in spec_text

    # Forbidden packages excluded from PyInstaller Analysis
    for forbidden in FORBIDDEN_PACKAGES:
        assert f"'{forbidden}'" in spec_text


def test_stage_media_tools_extracts_both_ffmpeg_and_ffprobe_with_sha256_check(tmp_path: Path, monkeypatch):
    archive_bytes = _make_ffmpeg_essentials_zip(b"ffmpeg-payload", b"ffprobe-payload")
    local_dir = tmp_path / "local"
    out_studio = tmp_path / "out_studio"
    out_legacy = tmp_path / "out_legacy"
    out_studio.mkdir()
    out_legacy.mkdir()

    monkeypatch.delenv("GITHUB_ACTIONS", raising=False)
    monkeypatch.delenv("IMAGEX_RELEASE_FFPROBE_DIR", raising=False)
    monkeypatch.delenv("IMAGEX_RELEASE_MEDIA_TOOLS_DIR", raising=False)
    monkeypatch.setenv("LOCALAPPDATA", str(local_dir))
    monkeypatch.setattr(stager, "ARCHIVE_SHA256", sha256(archive_bytes).hexdigest())
    monkeypatch.setattr(stager, "urlopen", lambda *_a, **_kw: io.BytesIO(archive_bytes))

    stager.stage_media_tools(out_studio)
    assert {p.name for p in out_studio.iterdir()} == {"ffmpeg.exe", "ffprobe.exe", "LICENSE", "NOTICE.txt"}
    assert (out_studio / "ffmpeg.exe").read_bytes() == b"ffmpeg-payload"
    assert (out_studio / "ffprobe.exe").read_bytes() == b"ffprobe-payload"

    # Legacy default stage() call remains backward-compatible
    stager.stage(out_legacy)
    assert {p.name for p in out_legacy.iterdir()} == {"ffprobe.exe", "LICENSE", "NOTICE.txt"}


def test_stage_media_tools_release_dir_copies_ffmpeg_when_present(tmp_path: Path, monkeypatch):
    runtime_dir = tmp_path / "release_runtime"
    out_dir = tmp_path / "out"
    runtime_dir.mkdir()
    out_dir.mkdir()
    for name in stager.STUDIO_STAGED_FILES:
        (runtime_dir / name).write_text(f"content-{name}", encoding="utf-8")

    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("IMAGEX_RELEASE_FFPROBE_DIR", str(runtime_dir))
    stager.stage_media_tools(out_dir)

    assert {p.name for p in out_dir.iterdir()} == set(stager.STUDIO_STAGED_FILES)
    assert (out_dir / "ffmpeg.exe").read_text(encoding="utf-8") == "content-ffmpeg.exe"
    assert (out_dir / "ffprobe.exe").read_text(encoding="utf-8") == "content-ffprobe.exe"


@pytest.mark.parametrize(
    "files,expected_added",
    [
        (("ffmpeg.exe",), True),
        (("ffprobe.exe",), True),
        (("ffmpeg.exe", "ffprobe.exe"), True),
        ((), False),
    ],
)
def test_pyinstaller_hook_discovers_ffmpeg_and_ffprobe_in_media_tools(
    tmp_path: Path, monkeypatch, files: tuple[str, ...], expected_added: bool
):
    tools_dir = tmp_path / "media-tools"
    if files:
        tools_dir.mkdir()
        for fname in files:
            (tools_dir / fname).touch()

    monkeypatch.setattr(sys, "platform", "win32")
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    monkeypatch.setattr(sys, "_MEIPASS", str(tmp_path), raising=False)
    monkeypatch.setenv("PATH", "HostPath")

    runpy.run_path(str(ROOT / "scripts" / "pyinstaller_ffprobe_hook.py"))

    expected = f"{tools_dir}{os.pathsep}HostPath" if expected_added else "HostPath"
    assert os.environ["PATH"] == expected


def test_browser_runtime_configure_and_status_delegate_to_provisioning(monkeypatch):
    calls: list[str] = []
    monkeypatch.setattr(browser_provisioning, "configure", lambda: calls.append("configure"))
    monkeypatch.setattr(browser_provisioning, "is_managed", lambda: True)
    monkeypatch.setattr(browser_provisioning, "snapshot", lambda: {"phase": "ready"})
    monkeypatch.setenv("PLAYWRIGHT_BROWSERS_PATH", "C:/bundle/b")
    monkeypatch.setenv("PLAYWRIGHT_NODEJS_PATH", "C:/bundle/playwright/driver/node.exe")

    status = browser_runtime.configure_studio_browser_env()

    assert calls == ["configure"]
    assert status == {
        "managed": True,
        "phase": "ready",
        "browsers_path": "C:/bundle/b",
        "nodejs_path": "C:/bundle/playwright/driver/node.exe",
    }


@pytest.mark.asyncio
async def test_browser_runtime_ensure_headless_delegates_configure_then_require(monkeypatch):
    order: list[str] = []

    def fake_configure():
        order.append("configure")

    async def fake_require_browser(*, headless=True, wait=False):
        order.append(f"require:{headless}:{wait}")

    monkeypatch.setattr(browser_provisioning, "configure", fake_configure)
    monkeypatch.setattr(browser_provisioning, "require_browser", AsyncMock(side_effect=fake_require_browser))
    monkeypatch.setattr(browser_provisioning, "is_managed", lambda: False)
    monkeypatch.setattr(browser_provisioning, "snapshot", lambda: {"phase": "unmanaged"})

    result = await browser_runtime.ensure_studio_headless_browser(wait=True)

    assert order == ["configure", "require:True:True"]
    assert result["managed"] is False
    assert result["phase"] == "unmanaged"


def test_stage_media_tools_requires_ffmpeg_when_media_tools_env_set(tmp_path, monkeypatch):
    import scripts.stage_windows_ffprobe as stage_mod

    release_dir = tmp_path / "release_missing_ffmpeg"
    release_dir.mkdir()
    for name in stage_mod.STAGED_FILES:
        (release_dir / name).write_bytes(b"stub")

    dest = tmp_path / "dest"
    dest.mkdir()
    monkeypatch.setenv("IMAGEX_RELEASE_MEDIA_TOOLS_DIR", str(release_dir))
    monkeypatch.delenv("IMAGEX_RELEASE_FFPROBE_DIR", raising=False)
    with pytest.raises(FileNotFoundError, match="ffmpeg.exe"):
        stage_mod.stage_media_tools(dest)
