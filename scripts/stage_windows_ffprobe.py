"""Stage the pinned Windows FFmpeg/FFprobe tools from a verified build archive."""

from hashlib import file_digest
import os
from pathlib import Path
import shutil
from tempfile import NamedTemporaryFile
from urllib.request import urlopen
from zipfile import ZipFile


VERSION = "9.0.2"
ARCHIVE_ROOT = f"ffmpeg-{VERSION}-essentials_build"
ARCHIVE_NAME = f"{ARCHIVE_ROOT}.zip"
ARCHIVE_SHA256 = "60f467265b1e312373dbcd92200c2618a74850f98d3d078e94296bb3fa2047ba"
DOWNLOAD_URL = f"https://github.com/GyanD/codexffmpeg/releases/download/{VERSION}/{ARCHIVE_NAME}"
SOURCE_URL = "https://github.com/FFmpeg/FFmpeg/tree/n9.0.2"
STAGED_FILES = ("ffprobe.exe", "LICENSE", "NOTICE.txt")
STUDIO_STAGED_FILES = ("ffmpeg.exe", "ffprobe.exe", "LICENSE", "NOTICE.txt")


def archive_is_valid(path: Path) -> bool:
    if not path.is_file():
        return False
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest() == ARCHIVE_SHA256


def stage(destination: Path, *, include_ffmpeg: bool = False) -> None:
    media_tools_runtime = os.environ.get("IMAGEX_RELEASE_MEDIA_TOOLS_DIR")
    ffprobe_runtime = os.environ.get("IMAGEX_RELEASE_FFPROBE_DIR")
    release_runtime = media_tools_runtime or ffprobe_runtime
    if release_runtime:
        runtime_dir = Path(release_runtime)
        for name in STAGED_FILES:
            shutil.copyfile(runtime_dir / name, destination / name)
        if include_ffmpeg:
            ffmpeg_src = runtime_dir / "ffmpeg.exe"
            if media_tools_runtime and not ffmpeg_src.is_file():
                raise FileNotFoundError(
                    f"IMAGEX_RELEASE_MEDIA_TOOLS_DIR is set but ffmpeg.exe is missing: {ffmpeg_src}"
                )
            if ffmpeg_src.is_file():
                shutil.copyfile(ffmpeg_src, destination / "ffmpeg.exe")
        return
    if os.environ.get("GITHUB_ACTIONS") == "true":
        raise RuntimeError("Public Windows builds require the release FFprobe and its source archive.")
    # Local-only convenience build. The public workflow must use its own
    # reproducible, separately licensed FFmpeg/FFprobe above.
    local = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData/Local")
    cache = local / "IMAGEX" / "build-tools"
    cache.mkdir(parents=True, exist_ok=True)
    archive = cache / ARCHIVE_NAME
    if not archive_is_valid(archive):
        with NamedTemporaryFile(dir=cache, suffix=".download", delete=False) as stream:
            temp = Path(stream.name)
            try:
                with urlopen(DOWNLOAD_URL, timeout=60) as response:
                    shutil.copyfileobj(response, stream)
            except BaseException:
                stream.close()
                temp.unlink(missing_ok=True)
                raise
        try:
            if not archive_is_valid(temp):
                raise RuntimeError("FFprobe build archive has an unexpected SHA-256.")
            temp.replace(archive)
        finally:
            temp.unlink(missing_ok=True)

    members = [("bin/ffprobe.exe", "ffprobe.exe"), ("LICENSE", "LICENSE")]
    if include_ffmpeg:
        members.insert(0, ("bin/ffmpeg.exe", "ffmpeg.exe"))

    with ZipFile(archive) as package:
        for member, name in members:
            with package.open(f"{ARCHIVE_ROOT}/{member}") as src, (destination / name).open("wb") as dst:
                shutil.copyfileobj(src, dst)

    component_label = f"FFmpeg and FFprobe (FFmpeg {VERSION})" if include_ffmpeg else f"FFprobe (FFmpeg {VERSION})"
    (destination / "NOTICE.txt").write_text(
        f"{component_label}, supplied by Gyan Doshi.\n"
        f"Binary archive: {DOWNLOAD_URL}\nUpstream source: {SOURCE_URL}\n"
        "See the accompanying LICENSE for this separately executed component.\n",
        encoding="utf-8",
    )


def stage_media_tools(destination: Path) -> None:
    """Stage both ffmpeg.exe and ffprobe.exe (plus LICENSE/NOTICE.txt) for media-tools/."""
    stage(destination, include_ffmpeg=True)
