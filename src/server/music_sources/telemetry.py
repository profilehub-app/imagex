"""Honest audio quality telemetry measured via FFprobe (Stage S2).

Strictly separates source stream metrics from saved-file metrics, never invents
missing values (returns None instead of 0), and never marks lossy codecs as lossless.
"""
from __future__ import annotations

import json
import math
from pathlib import Path
import re
import subprocess
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from .local import AudioProbeUnavailable, InvalidAudio

QualityProfile = Literal["source_original", "high", "balanced", "compact"]
ProcessingMode = Literal["stream_only", "stream_copy", "transcoded", "transcoded_fallback"]
BitrateMode = Literal["cbr", "vbr", "abr", "unknown"]

LOSSLESS_CODECS = frozenset({
    "flac",
    "alac",
    "wav",
    "pcm_s16le",
    "pcm_s24le",
    "pcm_s32le",
    "pcm_f32le",
    "ape",
    "wv",
})

_CONTAINER_MAP = {
    "mov,mp4,m4a,3gp,3g2,mj2": "m4a",
    "mp4": "m4a",
    "mov": "m4a",
    "matroska,webm": "webm",
    "webm": "webm",
    "ogg": "opus",
    "opus": "opus",
    "mp3": "mp3",
    "flac": "flac",
    "wav": "wav",
}


class AudioStreamMetrics(BaseModel):
    model_config = ConfigDict(extra="forbid")

    codec: str | None = None
    container: str | None = None
    bitrate_kbps: int | None = Field(default=None, ge=1)
    bitrate_mode: BitrateMode = "unknown"
    sample_rate_hz: int | None = Field(default=None, ge=1)
    channels: int | None = Field(default=None, ge=1, le=32)
    size_bytes: int | None = Field(default=None, ge=1)
    is_lossless: bool = False
    integrated_lufs: float | None = Field(default=None, ge=-70.0, le=5.0)
    true_peak_db: float | None = Field(default=None, ge=-90.0, le=12.0)


class AudioTelemetry(BaseModel):
    model_config = ConfigDict(extra="forbid")

    quality_profile: QualityProfile
    processing_mode: ProcessingMode
    fallback_reason: str | None = None
    source: AudioStreamMetrics
    saved_file: AudioStreamMetrics | None = None


def is_codec_lossless(codec: str | None) -> bool:
    """Only true lossless/uncompressed codecs may ever be marked lossless."""
    if not codec:
        return False
    normalized = codec.strip().lower()
    return normalized in LOSSLESS_CODECS or normalized.startswith("pcm_")


def _positive_int(raw: object) -> int | None:
    if raw is None or isinstance(raw, bool):
        return None
    try:
        val = int(round(float(str(raw).strip())))
        return val if val > 0 else None
    except (ValueError, TypeError):
        return None


def _kbps_from_bps(raw: object) -> int | None:
    bps = _positive_int(raw)
    if bps is None:
        return None
    kbps = int(round(bps / 1000.0))
    return kbps if kbps > 0 else None


def _normalize_container(format_name: str | None, suffix: str = "") -> str | None:
    ext = suffix.lower().lstrip(".")
    if ext in {"m4a", "mp3", "opus", "ogg", "webm", "flac", "wav"}:
        return ext
    if not format_name:
        return None
    low = format_name.strip().lower()
    if low in _CONTAINER_MAP:
        return _CONTAINER_MAP[low]
    return low.split(",", 1)[0] or None


def probe_audio_metrics(
    ffprobe: Path,
    media_path: Path,
    *,
    demuxer: str | None = None,
    bitrate_mode: BitrateMode = "unknown",
) -> AudioStreamMetrics:
    """Inspect a local media file via FFprobe and return observed metrics only."""
    cmd = [
        str(ffprobe),
        "-hide_banner",
        "-v",
        "error",
        "-protocol_whitelist",
        "file",
    ]
    if demuxer:
        cmd.extend(["-f", demuxer])
    cmd.extend([
        "-select_streams",
        "a:0",
        "-show_entries",
        "format=format_name,bit_rate,size:stream=codec_name,bit_rate,sample_rate,channels",
        "-of",
        "json",
        str(media_path),
    ])
    try:
        result = subprocess.run(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=12,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except (OSError, subprocess.TimeoutExpired):
        raise AudioProbeUnavailable("Could not inspect audio metrics with FFprobe") from None
    if result.returncode or len(result.stdout) > 1024 * 1024:
        raise InvalidAudio("Audio metrics could not be inspected")
    try:
        info = json.loads(result.stdout)
        streams = info.get("streams") or []
        if not streams:
            raise InvalidAudio("Media file has no audio stream")
        stream = streams[0]
        fmt = info.get("format") or {}
    except InvalidAudio:
        raise
    except (ValueError, TypeError, KeyError, AttributeError):
        raise InvalidAudio("Malformed FFprobe metrics payload") from None

    codec = str(stream.get("codec_name") or "").strip().lower() or None
    container = _normalize_container(fmt.get("format_name"), media_path.suffix)
    bitrate_kbps = _kbps_from_bps(stream.get("bit_rate")) or _kbps_from_bps(fmt.get("bit_rate"))
    sample_rate_hz = _positive_int(stream.get("sample_rate"))
    channels = _positive_int(stream.get("channels"))
    size_bytes = _positive_int(fmt.get("size"))
    if size_bytes is None and media_path.is_file():
        st_size = media_path.stat().st_size
        size_bytes = st_size if st_size > 0 else None

    return AudioStreamMetrics(
        codec=codec,
        container=container,
        bitrate_kbps=bitrate_kbps,
        bitrate_mode=bitrate_mode,
        sample_rate_hz=sample_rate_hz,
        channels=channels,
        size_bytes=size_bytes,
        is_lossless=is_codec_lossless(codec),
    )


def build_telemetry(
    *,
    quality_profile: QualityProfile,
    processing_mode: ProcessingMode,
    source: AudioStreamMetrics,
    saved_file: AudioStreamMetrics | None = None,
    fallback_reason: str | None = None,
) -> AudioTelemetry:
    """Build an AudioTelemetry object enforcing strict lossless and source/output separation."""
    source_lossless = is_codec_lossless(source.codec)
    clean_source = source.model_copy(update={"is_lossless": source_lossless})

    clean_saved: AudioStreamMetrics | None = None
    if saved_file is not None:
        saved_lossless = (
            source_lossless
            and is_codec_lossless(saved_file.codec)
            and processing_mode == "stream_copy"
        )
        clean_saved = saved_file.model_copy(update={"is_lossless": saved_lossless})

    return AudioTelemetry(
        quality_profile=quality_profile,
        processing_mode=processing_mode,
        fallback_reason=fallback_reason,
        source=clean_source,
        saved_file=clean_saved,
    )


_EBUR128_INTEGRATED_RE = re.compile(r"^\s*I:\s*([+-]?\d+(?:\.\d+)?)\s*LUFS\b", re.MULTILINE)
_EBUR128_TRUE_PEAK_RE = re.compile(r"^\s*Peak:\s*([+-]?\d+(?:\.\d+)?)\s*dBFS\b", re.MULTILINE)


def parse_ebur128_summary(stderr_text: str) -> tuple[float | None, float | None]:
    """Parse integrated loudness (LUFS) and true peak (dBFS) from FFmpeg ebur128=peak=true output."""
    if not stderr_text:
        return (None, None)
    idx = stderr_text.rfind("Summary:")
    section = stderr_text[idx:] if idx >= 0 else stderr_text

    lufs: float | None = None
    m_i = _EBUR128_INTEGRATED_RE.search(section)
    if m_i:
        try:
            val = round(float(m_i.group(1)), 2)
            if math.isfinite(val) and -70.0 <= val <= 5.0:
                lufs = val
        except ValueError:
            lufs = None

    peak: float | None = None
    m_p = _EBUR128_TRUE_PEAK_RE.search(section)
    if m_p:
        try:
            val = round(float(m_p.group(1)), 2)
            if math.isfinite(val) and -90.0 <= val <= 12.0:
                peak = val
        except ValueError:
            peak = None

    return (lufs, peak)


def measure_audio_loudness(
    ffmpeg: Path | None,
    media_path: Path,
    *,
    timeout_sec: float = 15.0,
) -> tuple[float | None, float | None]:
    """Measure real ITU-R BS.1770 integrated loudness and true peak via FFmpeg ebur128.

    Strictly local (`-protocol_whitelist file`). Any failure, missing binary, or timeout
    degrades cleanly to `(None, None)` without blocking export/import.
    """
    if ffmpeg is None or not media_path.is_file():
        return (None, None)
    cmd = [
        str(ffmpeg),
        "-hide_banner",
        "-nostdin",
        "-protocol_whitelist",
        "file",
        "-i",
        str(media_path),
        "-vn",
        "-af",
        "ebur128=peak=true",
        "-f",
        "null",
        "-",
    ]
    try:
        result = subprocess.run(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            timeout=timeout_sec,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except (OSError, subprocess.TimeoutExpired):
        return (None, None)
    if result.returncode != 0 or not result.stderr:
        return (None, None)
    text = result.stderr.decode("utf-8", errors="replace")
    return parse_ebur128_summary(text)
