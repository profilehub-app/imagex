"""Produce an offline audio file from a completed, trusted local media file.

This is a post-download step, not a URL resolver. The caller owns acquisition
and access checks. FFmpeg is forbidden from opening network protocols here.
"""
from __future__ import annotations

from dataclasses import dataclass
import json
from pathlib import Path
import subprocess
from typing import Iterable, Literal

from .local import AudioProbeUnavailable, InvalidAudio, _lyrics, _number, _probe, _tag
from .musicbrainz import lookup_recording
from .tagger import embed_tags_and_cover
from .telemetry import (
    AudioTelemetry,
    BitrateMode,
    ProcessingMode,
    QualityProfile,
    build_telemetry,
    measure_audio_loudness,
    probe_audio_metrics,
)

_VIDEO_FORMATS = {".mp4": "mov", ".m4v": "mov", ".m4a": "mov", ".mov": "mov",
                  ".mkv": "matroska", ".webm": "matroska"}
_AUDIO_FORMATS = {".mp3": "mp3", ".wav": "wav", ".flac": "flac", ".opus": "ogg", ".ogg": "ogg"}
_MAX_BYTES = 256 * 1024 * 1024
MP3Quality = Literal["compact", "balanced", "high"]
_MP3_OPTIONS = {
    "compact": ("-ar", "44100", "-b:a", "128k"),
    "balanced": ("-q:a", "2"),
    "high": ("-q:a", "0"),
}
_MP3_BITRATE_MODE: dict[str, BitrateMode] = {
    "compact": "cbr",
    "balanced": "vbr",
    "high": "vbr",
}
_FIELDS = {"title": "title", "artist": "artist", "album": "album",
           "album_artist": "album_artist", "genre": "genre", "release_date": "date",
           "track_number": "track", "disc_number": "disc", "lyrics": "lyrics", "isrc": "ISRC"}

_STREAM_COPY_TARGET: dict[str, tuple[str, str, str, tuple[str, ...]]] = {
    # source_codec -> (extension, ffmpeg_format, probe_demuxer, extra_args)
    "aac": (".m4a", "ipod", "mov", ("-movflags", "+faststart")),
    "alac": (".m4a", "ipod", "mov", ("-movflags", "+faststart")),
    "opus": (".opus", "ogg", "ogg", ()),
    "flac": (".flac", "flac", "flac", ()),
    "mp3": (".mp3", "mp3", "mp3", ("-id3v2_version", "3")),
}


@dataclass(frozen=True)
class ExportResult:
    output_path: Path
    telemetry: AudioTelemetry
    duration_ms: int | None = None


def is_codec_supported_by_client(codec: str | None, supported_audio_codecs: Iterable[str] | None) -> bool:
    """Check whether the client's reported canPlayType capabilities support a source codec."""
    if not codec:
        return False
    if supported_audio_codecs is None:
        return True
    normalized_client = " ".join(str(item).lower() for item in supported_audio_codecs)
    if not normalized_client.strip():
        return False
    c = codec.strip().lower()
    if c == "aac":
        return "mp4a" in normalized_client or "audio/mp4" in normalized_client or "aac" in normalized_client
    if c == "alac":
        return "alac" in normalized_client
    if c == "opus":
        return "opus" in normalized_client
    if c == "flac":
        return "flac" in normalized_client
    if c == "mp3":
        return "audio/mpeg" in normalized_client or "mp3" in normalized_client
    return False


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


def _merge_metadata(
    source: Path,
    demuxer: str,
    *,
    ffprobe: Path,
    metadata: dict,
    fallback_title: str,
    musicbrainz_user_agent: str,
) -> dict:
    merged = {**_source_tags(ffprobe, source, demuxer), **metadata}
    if musicbrainz_user_agent and merged.get("isrc") and not (merged.get("title") and merged.get("artist")):
        for field, value in lookup_recording(merged["isrc"], musicbrainz_user_agent).items():
            if not merged.get(field):
                merged[field] = value
    if fallback_title and not merged.get("title"):
        merged["title"] = fallback_title
    return merged


def _run_ffmpeg(command: list[str], output: Path) -> None:
    try:
        result = subprocess.run(
            command,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=120,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except (OSError, subprocess.TimeoutExpired):
        raise AudioProbeUnavailable("FFmpeg unavailable or export timed out") from None
    if result.returncode or not output.is_file() or not 0 < output.stat().st_size < _MAX_BYTES:
        raise InvalidAudio("Audio could not be exported as a complete file")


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
    merged = _merge_metadata(
        source,
        demuxer,
        ffprobe=ffprobe,
        metadata=metadata,
        fallback_title=fallback_title,
        musicbrainz_user_agent=musicbrainz_user_agent,
    )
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
    _run_ffmpeg(command, output)
    payload = _probe(ffprobe, output, "mp3")
    duration = metadata.get("duration_ms")
    if duration and abs(payload["duration_ms"] - duration) > max(350, duration * 0.01):
        raise InvalidAudio("Exported audio duration does not match the source")


def export_audio(
    source: Path,
    output_dir: Path,
    *,
    stem: str = "offline",
    ffmpeg: Path,
    ffprobe: Path,
    metadata: dict,
    fallback_title: str = "",
    musicbrainz_user_agent: str = "",
    quality: QualityProfile = "balanced",
    supported_audio_codecs: Iterable[str] | None = None,
    cover_bytes: bytes | None = None,
    cover_mime: str | None = None,
) -> ExportResult:
    """Export audio using source_original (stream copy / transparent AAC fallback) or MP3 presets.

    Measures real source and output metrics via FFprobe and embeds tags/cover via Mutagen.
    """
    if quality not in ("source_original", "high", "balanced", "compact"):
        raise ValueError("Unsupported audio quality profile")
    if source.is_symlink() or not source.is_file() or not 0 < source.stat().st_size <= _MAX_BYTES:
        raise InvalidAudio("No completed local media within the export limit")
    demuxer = (_VIDEO_FORMATS | _AUDIO_FORMATS).get(source.suffix.lower())
    if not demuxer:
        raise InvalidAudio("Unsupported local media format")

    source_metrics = probe_audio_metrics(ffprobe, source, demuxer=demuxer)
    merged = _merge_metadata(
        source,
        demuxer,
        ffprobe=ffprobe,
        metadata=metadata,
        fallback_title=fallback_title,
        musicbrainz_user_agent=musicbrainz_user_agent,
    )

    output_dir.mkdir(parents=True, exist_ok=True)
    processing_mode: ProcessingMode
    fallback_reason: str | None = None
    out_bitrate_mode: BitrateMode = "unknown"

    if quality != "source_original":
        output_path = output_dir / f"{stem}.mp3"
        export_mp3(
            source,
            output_path,
            ffmpeg=ffmpeg,
            ffprobe=ffprobe,
            metadata=merged,
            fallback_title=fallback_title,
            musicbrainz_user_agent=musicbrainz_user_agent,
            quality=quality,
        )
        embed_tags_and_cover(output_path, merged, cover_bytes=cover_bytes, cover_mime=cover_mime, format_hint="mp3")
        processing_mode = "transcoded"
        out_bitrate_mode = _MP3_BITRATE_MODE[quality]
        out_demuxer = "mp3"
    else:
        src_codec = (source_metrics.codec or "").lower()
        target_spec = _STREAM_COPY_TARGET.get(src_codec)
        client_ok = target_spec is not None and is_codec_supported_by_client(src_codec, supported_audio_codecs)

        if client_ok and target_spec is not None:
            ext, ff_fmt, out_demuxer, extra_args = target_spec
            output_path = output_dir / f"{stem}{ext}"
            if output_path.exists() or output_path.is_symlink():
                raise InvalidAudio("Export output already exists")
            command = [
                str(ffmpeg), "-hide_banner", "-nostdin", "-v", "error", "-n",
                "-protocol_whitelist", "file", "-f", demuxer, "-i", str(source),
                "-vn", "-map", "0:a:0", "-map_metadata", "-1", "-map_chapters", "-1",
                "-c:a", "copy", *extra_args, "-fs", str(_MAX_BYTES), "-f", ff_fmt, str(output_path),
            ]
            _run_ffmpeg(command, output_path)
            embed_tags_and_cover(output_path, merged, cover_bytes=cover_bytes, cover_mime=cover_mime)
            processing_mode = "stream_copy"
            out_bitrate_mode = source_metrics.bitrate_mode
        else:
            # Transparent fallback: prefer AAC in M4A unless client explicitly only supports MP3
            fallback_reason = f"{src_codec or 'unknown'}_not_supported_on_client"
            if supported_audio_codecs is not None and not is_codec_supported_by_client("aac", supported_audio_codecs) and is_codec_supported_by_client("mp3", supported_audio_codecs):
                output_path = output_dir / f"{stem}.mp3"
                export_mp3(
                    source,
                    output_path,
                    ffmpeg=ffmpeg,
                    ffprobe=ffprobe,
                    metadata=merged,
                    fallback_title=fallback_title,
                    musicbrainz_user_agent=musicbrainz_user_agent,
                    quality="high",
                )
                embed_tags_and_cover(output_path, merged, cover_bytes=cover_bytes, cover_mime=cover_mime, format_hint="mp3")
                out_demuxer = "mp3"
                out_bitrate_mode = "vbr"
            else:
                output_path = output_dir / f"{stem}.m4a"
                if output_path.exists() or output_path.is_symlink():
                    raise InvalidAudio("Export output already exists")
                target_kbps = max(source_metrics.bitrate_kbps or 0, 192)
                command = [
                    str(ffmpeg), "-hide_banner", "-nostdin", "-v", "error", "-n",
                    "-protocol_whitelist", "file", "-f", demuxer, "-i", str(source),
                    "-vn", "-map", "0:a:0", "-map_metadata", "-1", "-map_chapters", "-1",
                    "-c:a", "aac", "-b:a", f"{target_kbps}k", "-movflags", "+faststart",
                    "-fs", str(_MAX_BYTES), "-f", "ipod", str(output_path),
                ]
                _run_ffmpeg(command, output_path)
                embed_tags_and_cover(output_path, merged, cover_bytes=cover_bytes, cover_mime=cover_mime, format_hint="m4a")
                out_demuxer = "mov"
                out_bitrate_mode = "abr"
            processing_mode = "transcoded_fallback"

    payload = _probe(ffprobe, output_path, out_demuxer)
    duration = metadata.get("duration_ms")
    if duration and abs(payload["duration_ms"] - duration) > max(350, duration * 0.01):
        raise InvalidAudio("Exported audio duration does not match the source")

    saved_metrics = probe_audio_metrics(ffprobe, output_path, demuxer=out_demuxer, bitrate_mode=out_bitrate_mode)
    lufs, true_peak = measure_audio_loudness(ffmpeg, output_path)
    if lufs is not None or true_peak is not None:
        saved_metrics = saved_metrics.model_copy(
            update={"integrated_lufs": lufs, "true_peak_db": true_peak}
        )
    telemetry = build_telemetry(
        quality_profile=quality,
        processing_mode=processing_mode,
        source=source_metrics,
        saved_file=saved_metrics,
        fallback_reason=fallback_reason,
    )
    probed_duration = payload.get("duration_ms") if isinstance(payload, dict) else None
    duration_ms = int(probed_duration) if isinstance(probed_duration, (int, float)) and probed_duration > 0 else None
    return ExportResult(output_path=output_path, telemetry=telemetry, duration_ms=duration_ms)
