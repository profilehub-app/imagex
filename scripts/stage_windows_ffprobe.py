"""Stage the pinned Windows ffprobe tool from a verified build archive."""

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


def archive_is_valid(path: Path) -> bool:
    if not path.is_file():
        return False
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest() == ARCHIVE_SHA256


def stage(destination: Path) -> None:
    release_runtime = os.environ.get("IMAGEX_RELEASE_FFPROBE_DIR")
    if release_runtime:
        for name in STAGED_FILES:
            shutil.copyfile(Path(release_runtime) / name, destination / name)
        return
    if os.environ.get("GITHUB_ACTIONS") == "true":
        raise RuntimeError("Public Windows builds require the release FFprobe and its source archive.")
    # Local-only convenience build. The public workflow must use its own
    # reproducible, separately licensed FFprobe above.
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

    with ZipFile(archive) as package:
        for member, name in (("bin/ffprobe.exe", "ffprobe.exe"), ("LICENSE", "LICENSE")):
            with package.open(f"{ARCHIVE_ROOT}/{member}") as src, (destination / name).open("wb") as dst:
                shutil.copyfileobj(src, dst)
    (destination / "NOTICE.txt").write_text(
        f"FFprobe (FFmpeg {VERSION}), supplied by Gyan Doshi.\n"
        f"Binary archive: {DOWNLOAD_URL}\nUpstream source: {SOURCE_URL}\n"
        "See the accompanying LICENSE for this separately executed component.\n",
        encoding="utf-8",
    )
