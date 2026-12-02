"""Produce an offline MP3 from a completed, trusted local media file.

This is a post-download step, not a URL resolver. The caller owns acquisition
and access checks. FFmpeg is forbidden from opening network protocols here.
"""
import json
from pathlib import Path
from typing import Literal
import subprocess

from .local import _probe, _tag, _lyrics, _number, AudioProbeUnavailable, InvalidAudio
from .musicbrainz import lookup_recording

_VIDEO_FORMATS = {".mp4": "mov", ".m4v": "mov", ".m4a": "mov", ".mov": "mov",
                  ".mkv": "matroska", ".webm": "matroska"}
_AUDIO_FORMATS = {".mp3": "mp3", ".wav": "wav", ".flac": "flac"}
_MAX_BYTES = 256 * 1024 * 1024
MP3Quality = Literal["compact", "balanced", "high"]
_MP3_OPTIONS = {
    "compact": ("-ar", "44100", "-b:a", "128k"),
    "balanced": ("-q:a", "2"),
    "high": ("-q:a", "0"),
}
_FIELDS = {"title": "title", "artist": "artist", "album": "album",
           "album_artist": "album_artist", "genre": "genre", "release_date": "date",
           "track_number": "track", "disc_number": "disc", "lyrics": "lyrics", "isrc": "ISRC"}


def _source_tags(ffprobe: Path, source: Path, demuxer: str) -> dict:
    try:
        result = subprocess.run([
            str(ffprobe), "-hide_banner", "-v", "error", "-protocol_whitelist", "file",
            "-f", demuxer, "-select_streams", "a:0", "-show_entries", "format_tags:stream_tags",
            "-of", "json", str(source),
        ], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            timeout=12, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except (OSError, subprocess.TimeoutExpired):
        raise AudioProbeUnavailable("Could not inspect source for export") from None
    if result.returncode or len(result.stdout) > 1024 * 1024:
        raise InvalidAudio("Cannot inspect audio source")
    try:
        info = json.loads(result.stdout)
        streams = info.get("streams") or []
        if not streams:
            raise InvalidAudio("Source has no audio track")
        tags = {name.lower(): value for item in (info["format"], streams[0])
                for name, value in item.get("tags", {}).items()}
    except (KeyError, ValueError, TypeError, AttributeError):
        raise InvalidAudio("Malformed source metadata") from None
    metadata = {field: _tag(tags.get(tag.lower())) for field, tag in _FIELDS.items()
                if field not in ("lyrics", "track_number", "disc_number")}
    metadata["lyrics"] = _lyrics(tags.get("lyrics") or tags.get("unsyncedlyrics") or
                                 next((v for k, v in tags.items() if k.startswith("lyrics-")), ""))
    for field in ("track_number", "disc_number"):
        metadata[field] = _number(tags.get(_FIELDS[field]))
    return {key: value for key, value in metadata.items() if value}


def export_mp3(source: Path, output: Path, *, ffmpeg: Path, ffprobe: Path,
               metadata: dict, fallback_title: str = "",
               musicbrainz_user_agent: str = "", quality: MP3Quality | None = None) -> None:
    """Write to a private staging path; never overwrite the input or a file at output."""
    if output.exists() or output.is_symlink():
        raise InvalidAudio("Export output already exists")
    if source.is_symlink() or not source.is_file() or not 0 < source.stat().st_size <= _MAX_BYTES:
        raise InvalidAudio("No completed local media within the export limit")
    demuxer = (_VIDEO_FORMATS | _AUDIO_FORMATS).get(source.suffix.lower())
    if not demuxer:
        raise InvalidAudio("Unsupported local media format")
    merged = {**_source_tags(ffprobe, source, demuxer), **metadata}
    if musicbrainz_user_agent and merged.get("isrc") and not (merged.get("title") and merged.get("artist")):
        for field, value in lookup_recording(merged["isrc"], musicbrainz_user_agent).items():
            if not merged.get(field):
                merged[field] = value
    if fallback_title and not merged.get("title"):
        merged["title"] = fallback_title
    tags = []
    for field, tag in _FIELDS.items():
        if (value := merged.get(field)):
            tags.extend(("-metadata", f"{tag}={value}"))
    # Map only the first audio track and (for audio files) an existing album
    # attachment. A video's frames or thumbnail are never used as cover art.
    command = [
        str(ffmpeg), "-hide_banner", "-nostdin", "-v", "error", "-n",
        "-protocol_whitelist", "file", "-f", demuxer, "-i", str(source),
        "-map", "0:a:0",
    ]
    if source.suffix.lower() in _AUDIO_FORMATS or source.suffix.lower() == ".m4a":
        command += ["-map", "0:v:disp:attached_pic?", "-c:v", "copy"]
    command += ["-map_metadata", "-1", "-map_chapters", "-1"]
    if quality is not None and quality not in _MP3_OPTIONS:
        raise ValueError("Unsupported MP3 encoding preset")
    if demuxer == "mp3" and quality is None:
        command += ["-c:a", "copy"]
    else:
        command += ["-c:a", "libmp3lame", *_MP3_OPTIONS[quality or "balanced"]]
    command += [*tags, "-id3v2_version", "3", "-fs", str(_MAX_BYTES), "-f", "mp3", str(output)]
    try:
        result = subprocess.run(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                timeout=120, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except (OSError, subprocess.TimeoutExpired):
        raise AudioProbeUnavailable("FFmpeg unavailable or export timed out") from None
    if result.returncode or not output.is_file() or not 0 < output.stat().st_size < _MAX_BYTES:
        raise InvalidAudio("Audio could not be exported as a complete MP3")
    payload = _probe(ffprobe, output, "mp3")
    duration = metadata.get("duration_ms")
    if duration and abs(payload["duration_ms"] - duration) > max(350, duration * 0.01):
        raise InvalidAudio("Exported audio duration does not match the source")
