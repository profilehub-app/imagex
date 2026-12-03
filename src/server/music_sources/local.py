"""Private local music import. Call only with a user-selected byte stream."""
from __future__ import annotations

from hashlib import sha256
import json
import math
import os
from pathlib import Path, PurePosixPath
import subprocess
import tempfile
from typing import BinaryIO

from ..music_library import MusicLibrary

_FORMATS = {
    ".mp3": "mp3",
    ".flac": "flac",
    ".wav": "wav",
    ".m4a": "mov",
    ".m4b": "mov",
    ".opus": "ogg",
}
_CODEC_MATCHERS = {
    "mp3": lambda c: c == "mp3",
    "flac": lambda c: c == "flac",
    "wav": lambda c: c.startswith("pcm_"),
    "mov": lambda c: c in {"aac", "alac"},
    "ogg": lambda c: c in {"opus", "vorbis"},
}
_MAX_BYTES = 100 * 1024 * 1024
_MAX_AUDIOBOOK_BYTES = 500 * 1024 * 1024
_CHUNK_BYTES = 256 * 1024


class InvalidAudio(ValueError):
    """The stream did not meet the supported audio contract."""


class AudioProbeUnavailable(RuntimeError):
    """FFprobe could not be started or did not finish within its budget."""


def _filename(name: str) -> PurePosixPath:
    # Imported names are display hints. Never use them to address local files.
    if not isinstance(name, str) or not name or len(name) > 1024:
        raise InvalidAudio("Audio filename is required")
    return PurePosixPath(PurePosixPath(name.replace("\\", "/")).name)


def _number(text: object) -> int | None:
    if not isinstance(text, str):
        return None
    head = text.split("/", 1)[0].strip()
    return int(head) if head.isascii() and head.isdecimal() and 1 <= len(head) <= 4 and int(head) else None


def _tag(value: object) -> str:
    return "".join(c for c in value if c.isprintable()).strip()[:300] if isinstance(value, str) else ""


def _lyrics(value: object) -> str:
    if not isinstance(value, str):
        return ""
    normalized = value.replace("\r\n", "\n").replace("\r", "\n")
    return "".join(c for c in normalized if c == "\n" or c.isprintable()).strip()[:16_000]


def _probe(ffprobe: Path, staged: Path, demuxer: str) -> dict:
    try:
        result = subprocess.run(
            [
                str(ffprobe), "-hide_banner", "-v", "error", "-protocol_whitelist", "file",
                "-probesize", "4194304", "-analyzeduration", "4000000", "-f", demuxer,
                "-show_entries", "format=duration:format_tags:"
                "stream=codec_type,codec_name:stream_tags:stream_disposition=attached_pic",
                "-of", "json", str(staged),
            ],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            timeout=12, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except (OSError, subprocess.TimeoutExpired):
        raise AudioProbeUnavailable("Could not inspect audio with FFprobe") from None
    if result.returncode or len(result.stdout) > 1024 * 1024:
        raise InvalidAudio("Audio file could not be inspected")
    try:
        parsed = json.loads(result.stdout)
        streams = parsed["streams"]
        audio = [s for s in streams if s["codec_type"] == "audio"]
        if len(audio) != 1 or any(
            s["codec_type"] != "audio"
            and not (s["codec_type"] == "video" and s.get("disposition", {}).get("attached_pic") == 1)
            for s in streams
        ):
            raise InvalidAudio("Expected one audio stream and no video")
        codec = audio[0].get("codec_name", "")
        matcher = _CODEC_MATCHERS.get(demuxer)
        if not matcher or not matcher(codec):
            raise InvalidAudio("Unsupported audio codec")
        fmt = parsed["format"]
        duration = float(fmt["duration"])
        if not math.isfinite(duration) or not 0.001 <= duration <= 86_400:
            raise InvalidAudio("Invalid audio duration")
        tags = {
            k.lower(): v
            for container in (audio[0].get("tags") or {}, fmt.get("tags") or {})
            for k, v in container.items()
        }
        return {
            "title": _tag(tags.get("title")),
            "artist": _tag(tags.get("artist")),
            "album": _tag(tags.get("album")),
            "album_artist": _tag(tags.get("album_artist") or tags.get("albumartist")),
            "genre": _tag(tags.get("genre")),
            "release_date": _tag(tags.get("date") or tags.get("year")),
            "lyrics": _lyrics(tags.get("lyrics") or tags.get("unsyncedlyrics")
                              or next((v for k, v in tags.items() if k.startswith("lyrics-")), "")),
            "track_number": _number(tags.get("track") or tags.get("tracknumber")),
            "disc_number": _number(tags.get("disc") or tags.get("discnumber")),
            "duration_ms": round(duration * 1000),
        }
    except InvalidAudio:
        raise
    except (ValueError, TypeError, AttributeError, KeyError):
        raise InvalidAudio("Audio metadata is invalid") from None


class LocalMusicImport:
    """Stores recognized audio privately under a content-addressed filename."""

    def __init__(self, library: MusicLibrary, blob_dir: Path, *, ffprobe: Path, max_bytes: int = _MAX_BYTES):
        self.library = library
        self.blob_dir = Path(blob_dir).resolve()
        self.ffprobe = Path(ffprobe).resolve()
        if not 0 < max_bytes <= _MAX_AUDIOBOOK_BYTES:
            raise ValueError("Invalid import byte limit")
        self.max_bytes = max_bytes

    def import_audio(self, filename: str, source: BinaryIO) -> dict:
        name = _filename(filename)
        demuxer = _FORMATS.get(name.suffix.lower())
        if not demuxer:
            raise InvalidAudio("Supported formats: MP3, FLAC, PCM WAV, M4A, M4B and Opus")
        effective_max = self.max_bytes if name.suffix.lower() == ".m4b" else min(self.max_bytes, _MAX_BYTES)
        self.blob_dir.mkdir(parents=True, exist_ok=True)
        digest = sha256()
        size = 0
        fd, temp = tempfile.mkstemp(prefix=".music-", suffix=".part", dir=self.blob_dir)
        staged = Path(temp)
        try:
            with os.fdopen(fd, "wb") as target:
                while chunk := source.read(_CHUNK_BYTES):
                    size += len(chunk)
                    if size > effective_max:
                        raise InvalidAudio("Audio exceeds import size limit")
                    digest.update(chunk)
                    target.write(chunk)
                if not size:
                    raise InvalidAudio("Empty audio file")
                target.flush()
                os.fsync(target.fileno())
            metadata = _probe(self.ffprobe, staged, demuxer)
            metadata["title"] = metadata["title"] or _tag(name.stem) or "Untitled"
            source_id = digest.hexdigest()
            blob = self.blob_dir / source_id
            # Identical bytes always have the same address. The binary is committed
            # first so the catalogue cannot point to a partially written file.
            os.replace(staged, blob)
            return self.library.add_track("local", source_id, **metadata)
        finally:
            staged.unlink(missing_ok=True)


def probe_audiobook_chapters(ffprobe: Path | None, media_path: Path) -> list[dict]:
    """Extract embedded chapter markers from `.m4b` / MP4 audiobooks via FFprobe."""
    if ffprobe is None or media_path.is_symlink() or not media_path.is_file():
        return []
    try:
        result = subprocess.run(
            [
                str(ffprobe),
                "-hide_banner",
                "-v",
                "error",
                "-protocol_whitelist",
                "file",
                "-show_chapters",
                "-of",
                "json",
                str(media_path),
            ],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=12,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except (OSError, subprocess.TimeoutExpired):
        return []
    if result.returncode or len(result.stdout) > 2 * 1024 * 1024:
        return []
    try:
        parsed = json.loads(result.stdout)
        raw_chapters = parsed.get("chapters") or []
    except (ValueError, TypeError, AttributeError):
        return []

    chapters: list[dict] = []
    for idx, ch in enumerate(raw_chapters):
        if not isinstance(ch, dict):
            continue
        try:
            start_sec = float(ch.get("start_time"))
            if not math.isfinite(start_sec) or start_sec < 0:
                continue
        except (ValueError, TypeError):
            continue
        end_ms: int | None = None
        if ch.get("end_time") is not None:
            try:
                end_sec = float(ch["end_time"])
                if math.isfinite(end_sec) and end_sec >= start_sec:
                    end_ms = round(end_sec * 1000)
            except (ValueError, TypeError):
                end_ms = None
        tags = ch.get("tags") or {}
        title = _tag(tags.get("title")) if isinstance(tags, dict) else ""
        chapters.append(
            {
                "chapter_id": f"ch_{idx + 1}",
                "index": idx + 1,
                "title": title or f"Chapter {idx + 1}",
                "start_ms": round(start_sec * 1000),
                "end_ms": end_ms,
            }
        )
    chapters.sort(key=lambda item: item["start_ms"])
    return chapters
