"""Hostile media ingestion, FFprobe analysis, proxy generation, and Media Bin SQLite repository.

Implements Master Plan v12.0:
- Section 7.1 / 7.2: Binary resolution, VFR->CFR, HDR->SDR, dual/tri-tier proxies.
- GAP-A01..A03: VFR detection + CFR normalization, DisplayMatrix/rotate dimensions,
  HDR (HLG/PQ/Dolby Vision) & Display P3 (smpte432) color management.
- RT-01: 10-bit 4:2:2 detection (`requires_mandatory_proxy=True`, `browser_playable=False`).
- RT-02: Alpha channel detection (`pix_fmt` + `tags.alpha_mode`) & Stacked Alpha H.264 proxy.
- RT-03 / RT-11: Anamorphic SAR->1:1 normalization, ITU-R BS.775-3 5.1/7.1 stereo downmix,
  and synthetic `anullsrc` 48kHz stereo stream for silent videos.
- RT-04 / IND-07: Automatic ASCII-safe staging for hostile paths and truncated/moov recovery.
- F17a (Section 37): Media Bin SQLite repository (assets, virtual folders, tags, smart folders,
  SHA-256 deduplication) with zero wildcard column selects (`SELECT *`).
"""
from __future__ import annotations

from datetime import datetime, timezone
from fractions import Fraction
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
from typing import Any
import uuid

from src.core.runtime_paths import get_app_base_dir
from src.server.studio.fs_utils import (
    atomic_replace_win32,
    build_isolated_subprocess_env,
    ensure_studio_dirs,
)
from src.server.studio.staging_utils import AsciiSafeStaging, needs_staging
from src.server.studio.studio_db import get_studio_db_path, open_studio_connection

CREATE_NO_WINDOW = 0x08000000

BROWSER_SAFE_PIX_FMTS: frozenset[str] = frozenset({"yuv420p", "yuvj420p", "nv12"})
BROWSER_SAFE_VCODECS: frozenset[str] = frozenset({"h264", "vp8", "vp9", "av1"})
HDR_TRANSFERS: frozenset[str] = frozenset({"arib-std-b67", "smpte2084"})
WIDE_GAMUT_PRIMARIES: frozenset[str] = frozenset({"smpte432", "bt2020"})
IMAGE_EXTENSIONS: frozenset[str] = frozenset(
    {".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".tif", ".tiff", ".heic", ".heif", ".avif", ".dng"}
)
SUBTITLE_EXTENSIONS: frozenset[str] = frozenset({".srt", ".vtt", ".ass", ".ssa"})
AUDIO_ONLY_EXTENSIONS: frozenset[str] = frozenset({".mp3", ".wav", ".flac", ".aac", ".m4a", ".ogg", ".opus", ".wma"})

PROXY_PROFILES: dict[str, dict[str, Any]] = {
    "1080p": {
        "max_side": 1920,
        "crf": "21",
        "audio_bitrate": "160k",
        "maxrate": None,
        "bufsize": None,
        "cache_category": "proxy_1080p",
        "asset_column": "proxy_1080p_path",
    },
    "720p": {
        "max_side": 1280,
        "crf": "23",
        "audio_bitrate": "128k",
        "maxrate": None,
        "bufsize": None,
        "cache_category": "proxy_720p",
        "asset_column": "proxy_720p_path",
    },
    "540p": {
        "max_side": 960,
        "crf": "25",
        "audio_bitrate": "96k",
        "maxrate": "1500k",
        "bufsize": "3000k",
        "cache_category": "proxy_540p",
        "asset_column": "proxy_540p_path",
    },
}

# Explicit 54-column canonical list for studio_assets (v1 + v7 + v8 + v9). Zero wildcard selects!
STUDIO_ASSET_COLUMNS: tuple[str, ...] = (
    # v1 core (28)
    "id",
    "project_id",
    "source_kind",
    "source_ref",
    "content_hash",
    "original_path",
    "proxy_720p_path",
    "proxy_540p_path",
    "filmstrip_path",
    "waveform_path",
    "media_type",
    "width",
    "height",
    "duration_us",
    "fps_num",
    "fps_den",
    "is_vfr",
    "is_hdr",
    "rotation_deg",
    "audio_channels",
    "sample_rate",
    "has_audio",
    "is_restricted",
    "metadata_json",
    "status",
    "error_message",
    "created_at",
    "updated_at",
    # v7 additive (5)
    "folder_id",
    "color_label",
    "is_favorite",
    "perceptual_hash",
    "proxy_1080p_path",
    # v8 additive (8)
    "display_rotation",
    "color_transfer",
    "color_primaries",
    "color_space",
    "is_wide_gamut",
    "vfr_detected",
    "audio_start_time_us",
    "origin",
    # v9 additive (13)
    "pix_fmt",
    "bit_depth",
    "chroma_subsampling",
    "has_alpha",
    "browser_playable",
    "sar",
    "color_range",
    "max_gop_sec",
    "channel_layout",
    "error_code",
    "derived_image_path",
    "proxy_stacked_alpha_path",
    "audio_stream_path",
)
_STUDIO_ASSET_COL_SQL = ", ".join(STUDIO_ASSET_COLUMNS)

_MEDIA_FOLDER_COLUMNS = "id, project_id, parent_id, name, color_label, sort_order, created_at, updated_at"
_MEDIA_TAG_COLUMNS = "id, project_id, name, color_label, created_at"
_SMART_FOLDER_COLUMNS = (
    "id, project_id, name, preset_kind, rules_json, is_builtin, sort_order, created_at, updated_at"
)


class MediaProbeError(RuntimeError):
    """Raised when ffprobe cannot inspect a media file (e.g. missing moov atom)."""

    def __init__(self, message: str, *, error_code: str = "MEDIA_PROBE_FAILED") -> None:
        super().__init__(message)
        self.error_code = error_code


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _subprocess_kwargs(base_dir: str | os.PathLike[str] | None = None) -> dict[str, Any]:
    kwargs: dict[str, Any] = {
        "env": build_isolated_subprocess_env(base_dir=base_dir),
        "capture_output": True,
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
    }
    if sys.platform == "win32":
        kwargs["creationflags"] = CREATE_NO_WINDOW
    return kwargs


def _resolve_media_binary(name: str, env_var: str) -> str:
    """Resolve ffmpeg/ffprobe per Section 7.1, active_ffmpeg.json & IND-05 (`media-tools/`)."""
    explicit = os.environ.get(env_var, "").strip()
    if explicit and Path(explicit).is_file():
        return explicit

    try:
        from src.server.studio.codec_probe import resolve_ffmpeg_binaries
        resolved = resolve_ffmpeg_binaries()
        active_bin = resolved.ffmpeg_bin if name == "ffmpeg" else resolved.ffprobe_bin
        if active_bin and Path(active_bin).is_file():
            return str(active_bin)
    except Exception:
        pass

    exe_name = f"{name}.exe" if sys.platform == "win32" else name
    candidate_roots: list[Path] = []
    meipass = getattr(sys, "_MEIPASS", None)
    if meipass:
        candidate_roots.append(Path(meipass) / "media-tools")
    try:
        candidate_roots.append(get_app_base_dir() / "media-tools")
    except Exception:
        pass

    for folder in candidate_roots:
        candidate = folder / exe_name
        if candidate.is_file():
            return str(candidate)

    found = shutil.which(name)
    if found:
        return found

    if name == "ffmpeg":
        try:
            import imageio_ffmpeg  # type: ignore[import-not-found]

            return str(imageio_ffmpeg.get_ffmpeg_exe())
        except Exception:
            pass

    raise FileNotFoundError(f"Required media binary not found: {name}")


def resolve_ffmpeg_bin() -> str:
    return _resolve_media_binary("ffmpeg", "IMAGEX_FFMPEG_PATH")


def resolve_ffprobe_bin() -> str:
    return _resolve_media_binary("ffprobe", "IMAGEX_FFPROBE_PATH")


def compute_sha256(path: str | os.PathLike[str], *, chunk_size: int = 1024 * 1024) -> str:
    """Compute hex SHA-256 content hash for deduplication (F17a)."""
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        while True:
            buf = fh.read(chunk_size)
            if not buf:
                break
            h.update(buf)
    return h.hexdigest()


def _parse_rational(value: Any) -> Fraction | None:
    if value is None:
        return None
    raw = str(value).strip()
    if not raw or raw in ("0/0", "N/A", "nan"):
        return None
    try:
        if "/" in raw:
            num_s, den_s = raw.split("/", 1)
            num = int(num_s)
            den = int(den_s)
            if num <= 0 or den <= 0:
                return None
            return Fraction(num, den)
        flt = float(raw)
        if flt <= 0:
            return None
        return Fraction(flt).limit_denominator(100000)
    except (ValueError, ZeroDivisionError):
        return None


def extract_display_dimensions(video_stream: dict[str, Any]) -> tuple[int, int, int, str]:
    """Extract display dimensions applying SAR->1:1 and DisplayMatrix/rotate (GAP-A02 + RT-03)."""
    coded_w = max(0, int(video_stream.get("width") or 0))
    coded_h = max(0, int(video_stream.get("height") or 0))

    sar_str = str(video_stream.get("sample_aspect_ratio") or "1:1").strip()
    sar = Fraction(1, 1)
    if ":" in sar_str and sar_str not in ("0:1", "N/A", "0:0"):
        try:
            num_s, den_s = sar_str.split(":", 1)
            num, den = int(num_s), int(den_s)
            if num > 0 and den > 0:
                sar = Fraction(num, den)
        except ValueError:
            sar = Fraction(1, 1)

    if coded_w > 0 and coded_h > 0:
        if sar != Fraction(1, 1):
            sq_w = max(2, int(round(coded_w * float(sar))) & ~1)
            sq_h = max(2, coded_h & ~1)
        else:
            sq_w = coded_w
            sq_h = coded_h
    else:
        sq_w, sq_h = coded_w, coded_h

    rot = 0
    for sd in video_stream.get("side_data_list") or []:
        if isinstance(sd, dict) and "rotation" in sd:
            try:
                rot = int(round(float(sd["rotation"]))) % 360
                break
            except (TypeError, ValueError):
                pass
    if rot == 0:
        tags = video_stream.get("tags") or {}
        if isinstance(tags, dict) and "rotate" in tags:
            try:
                rot = int(round(float(tags["rotate"]))) % 360
            except (TypeError, ValueError):
                rot = 0

    # Normalize to canonical right-angle buckets when close
    if rot in (90, 270):
        return sq_h, sq_w, rot, f"{sar.numerator}:{sar.denominator}"
    return sq_w, sq_h, rot, f"{sar.numerator}:{sar.denominator}"


def classify_pixel_format(video_stream: dict[str, Any]) -> dict[str, Any]:
    """Classify pix_fmt, bit depth, chroma subsampling, alpha, and browser playability (RT-01/RT-02)."""
    pix_fmt = str(video_stream.get("pix_fmt") or "unknown").lower().strip()
    codec = str(video_stream.get("codec_name") or "unknown").lower().strip()

    raw_bprs = video_stream.get("bits_per_raw_sample")
    bit_depth = 8
    if raw_bprs is not None and str(raw_bprs).isdigit():
        bit_depth = int(str(raw_bprs))
    elif "16" in pix_fmt:
        bit_depth = 16
    elif "12" in pix_fmt:
        bit_depth = 12
    elif "10" in pix_fmt or "p010" in pix_fmt:
        bit_depth = 10

    if any(k in pix_fmt for k in ("444", "rgb", "bgr", "gbr", "argb", "abgr")):
        chroma = "4:4:4"
    elif "422" in pix_fmt:
        chroma = "4:2:2"
    else:
        chroma = "4:2:0"

    tags = video_stream.get("tags") or {}
    alpha_mode_tag = str(tags.get("alpha_mode") or tags.get("ALPHA_MODE") or "").strip() == "1"
    has_alpha = alpha_mode_tag or any(
        k in pix_fmt for k in ("yuva", "rgba", "bgra", "argb", "abgr", "gbrap", "ya8", "ya16")
    )

    alpha_codec_override: str | None = None
    if has_alpha:
        if codec == "vp9":
            alpha_codec_override = "libvpx-vp9"
        elif codec == "vp8":
            alpha_codec_override = "libvpx"

    # 10-bit 4:2:2, ProRes/FFV1/DNxHD, or video with alpha are NEVER safe as direct <video src="original">
    browser_playable = (
        codec in BROWSER_SAFE_VCODECS
        and pix_fmt in BROWSER_SAFE_PIX_FMTS
        and bit_depth <= 8
        and not has_alpha
    )
    requires_mandatory_proxy = not browser_playable

    return {
        "pix_fmt": pix_fmt,
        "codec_name": codec,
        "bit_depth": bit_depth,
        "chroma_subsampling": chroma,
        "has_alpha": has_alpha,
        "alpha_codec_override": alpha_codec_override,
        "browser_playable": browser_playable,
        "requires_mandatory_proxy": requires_mandatory_proxy,
    }


def build_stereo_downmix_filter(channels: int, channel_layout: str = "") -> str:
    """Build ITU-R BS.775-3 safe stereo downmix filter preserving FC dialog without LFE (RT-03)."""
    layout = (channel_layout or "").lower()
    if channels <= 2:
        return "aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo"
    if channels == 6 or "5.1" in layout:
        return (
            "pan=stereo|"
            "FL<1.0*FL+0.707*FC+0.707*BL|"
            "FR<1.0*FR+0.707*FC+0.707*BR,"
            "aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo"
        )
    if channels == 8 or "7.1" in layout:
        return (
            "pan=stereo|"
            "FL<1.0*FL+0.707*FC+0.5*BL+0.5*SL|"
            "FR<1.0*FR+0.707*FC+0.5*BR+0.5*SR,"
            "aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo"
        )
    return (
        "aresample=ochl=stereo:rematrix_maxval=1.0,"
        "aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo"
    )


def resolve_sdr_input_color_tags(
    color_space: str,
    color_range: str,
    width: int,
    height: int,
) -> tuple[str, str]:
    """Deterministic SDR color matrix/range inference preventing BT.601/Full-range shifts (RT-15)."""
    raw_space = (color_space or "unknown").lower().strip()
    raw_range = (color_range or "unknown").lower().strip()
    if raw_space in ("unknown", "reserved", ""):
        in_matrix = "bt709" if (width >= 1280 or height >= 720) else "smpte170m"
    elif raw_space in ("bt470bg", "smpte170m", "fcc"):
        in_matrix = "bt601"
    else:
        in_matrix = "bt709"
    in_range = "full" if raw_range in ("pc", "jpeg", "full") else "tv"
    return in_matrix, in_range


def _probe_fallback_duration_us(
    ffprobe_bin: str,
    target_path: Path,
    *,
    base_dir: str | os.PathLike[str] | None = None,
) -> int:
    """Fallback packet-count duration probe for streams with duration='N/A' (RT-04)."""
    cmd = [
        ffprobe_bin,
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-count_packets",
        "-show_entries",
        "stream=nb_read_packets,r_frame_rate",
        "-of",
        "json",
        str(target_path),
    ]
    proc = subprocess.run(cmd, **_subprocess_kwargs(base_dir))
    if proc.returncode != 0:
        return 0
    try:
        payload = json.loads(proc.stdout or "{}")
        streams = payload.get("streams") or []
        if not streams:
            return 0
        s0 = streams[0]
        packets = int(s0.get("nb_read_packets") or 0)
        fps = _parse_rational(s0.get("r_frame_rate"))
        if packets > 0 and fps and float(fps) > 0:
            return int(round((packets / float(fps)) * 1_000_000))
    except Exception:
        return 0
    return 0


def probe_media_file(
    path: str | os.PathLike[str],
    *,
    base_dir: str | os.PathLike[str] | None = None,
    compute_hash: bool = True,
) -> dict[str, Any]:
    """Run FFprobe on ``path`` (auto-staging hostile paths) and extract full v9 NLE metadata."""
    src = Path(path)
    if not src.exists() or not src.is_file():
        raise FileNotFoundError(f"Media file not found: {src}")

    ffprobe_bin = resolve_ffprobe_bin()
    content_hash = compute_sha256(src) if compute_hash else None

    with AsciiSafeStaging(base_dir=base_dir) as staging:
        probe_target = staging.stage_file(src, force=False) if needs_staging(src) else src
        cmd = [
            ffprobe_bin,
            "-v",
            "quiet",
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
            str(probe_target),
        ]
        proc = subprocess.run(cmd, **_subprocess_kwargs(base_dir))
        if proc.returncode != 0 or not (proc.stdout or "").strip():
            # Re-run with -v error to capture diagnostic reason (e.g. moov atom not found)
            err_proc = subprocess.run(
                [ffprobe_bin, "-v", "error", "-show_format", str(probe_target)],
                **_subprocess_kwargs(base_dir),
            )
            err_text = (err_proc.stderr or proc.stderr or "").strip()
            lowered = err_text.lower()
            if "moov atom not found" in lowered:
                raise MediaProbeError(
                    f"Corrupt or truncated media file (moov atom missing): {err_text}",
                    error_code="MEDIA_CORRUPT_MOOV_MISSING",
                )
            raise MediaProbeError(
                f"ffprobe failed for {src.name}: {err_text or 'empty output'}",
                error_code="MEDIA_PROBE_FAILED",
            )

        try:
            raw = json.loads(proc.stdout)
        except json.JSONDecodeError as exc:
            raise MediaProbeError(f"Invalid ffprobe JSON output: {exc}", error_code="MEDIA_PROBE_INVALID_JSON") from exc

        fmt = raw.get("format") or {}
        streams = raw.get("streams") or []
        video_streams = [s for s in streams if s.get("codec_type") == "video"]
        audio_streams = [s for s in streams if s.get("codec_type") == "audio"]
        subtitle_streams = [s for s in streams if s.get("codec_type") == "subtitle"]

        ext = src.suffix.lower()
        fmt_name = str(fmt.get("format_name") or "").lower()

        # Determine media_type cleanly
        if ext in SUBTITLE_EXTENSIONS or (subtitle_streams and not video_streams and not audio_streams):
            media_type = "subtitle"
        elif video_streams:
            v0 = video_streams[0]
            v_codec = str(v0.get("codec_name") or "").lower()
            is_still_image = (
                ext in IMAGE_EXTENSIONS
                or (
                    not audio_streams
                    and (
                        v_codec in ("png", "mjpeg", "webp", "bmp", "tiff", "heic", "avif")
                        and any(tok in fmt_name for tok in ("image2", "png_pipe", "jpeg_pipe", "webp_pipe", "mjpeg"))
                    )
                )
            )
            media_type = "image" if is_still_image else "video"
        elif audio_streams or ext in AUDIO_ONLY_EXTENSIONS:
            media_type = "audio"
        else:
            media_type = "video"

        # Duration extraction with RT-04 fallback
        duration_sec = 0.0
        for candidate in (
            fmt.get("duration"),
            video_streams[0].get("duration") if video_streams else None,
            audio_streams[0].get("duration") if audio_streams else None,
        ):
            if candidate is not None and str(candidate).strip() not in ("", "N/A"):
                try:
                    val = float(candidate)
                    if val > 0:
                        duration_sec = val
                        break
                except ValueError:
                    continue
        duration_us = int(round(duration_sec * 1_000_000))
        truncated_warning = False
        if duration_us <= 0 and media_type == "video" and video_streams:
            duration_us = _probe_fallback_duration_us(ffprobe_bin, probe_target, base_dir=base_dir)
            if duration_us > 0:
                truncated_warning = True

    # Video metadata
    width = 0
    height = 0
    coded_width = 0
    coded_height = 0
    rotation_deg = 0
    sar = "1:1"
    fps_num = 0
    fps_den = 1
    avg_frame_rate_str = "0/1"
    r_frame_rate_str = "0/1"
    is_vfr = False
    is_hdr = False
    is_dolby_vision = False
    is_wide_gamut = False
    color_transfer = "unknown"
    color_primaries = "unknown"
    color_space = "unknown"
    color_range = "unknown"
    pix_fmt = "unknown"
    codec_name = "unknown"
    bit_depth = 8
    chroma_subsampling = "4:2:0"
    has_alpha = False
    alpha_codec_override: str | None = None
    browser_playable = True
    requires_mandatory_proxy = False

    if video_streams:
        v0 = video_streams[0]
        coded_width = int(v0.get("width") or 0)
        coded_height = int(v0.get("height") or 0)
        width, height, rotation_deg, sar = extract_display_dimensions(v0)

        avg_frame_rate_str = str(v0.get("avg_frame_rate") or "0/1")
        r_frame_rate_str = str(v0.get("r_frame_rate") or "0/1")
        avg_frac = _parse_rational(avg_frame_rate_str)
        r_frac = _parse_rational(r_frame_rate_str)

        chosen_fps = avg_frac or r_frac
        if chosen_fps is not None:
            fps_num = chosen_fps.numerator
            fps_den = chosen_fps.denominator

        # GAP-A01: VFR detection (>1% divergence between avg_frame_rate and r_frame_rate)
        if avg_frac is not None and r_frac is not None:
            avg_f = float(avg_frac)
            r_f = float(r_frac)
            if max(avg_f, r_f) > 0 and abs(avg_f - r_f) / max(avg_f, r_f) > 0.01:
                is_vfr = True

        # GAP-A03: HDR / Dolby Vision / Display P3
        color_transfer = str(v0.get("color_transfer") or "unknown").lower().strip() or "unknown"
        color_primaries = str(v0.get("color_primaries") or "unknown").lower().strip() or "unknown"
        color_space = str(v0.get("color_space") or "unknown").lower().strip() or "unknown"
        color_range = str(v0.get("color_range") or "unknown").lower().strip() or "unknown"

        side_data_types = [
            str(sd.get("side_data_type") or "").lower()
            for sd in (v0.get("side_data_list") or [])
            if isinstance(sd, dict)
        ]
        is_dolby_vision = any("dovi" in sdt or "dolby vision" in sdt for sdt in side_data_types)
        is_hdr = color_transfer in HDR_TRANSFERS or is_dolby_vision
        is_wide_gamut = is_hdr or color_primaries in WIDE_GAMUT_PRIMARIES

        # RT-01 & RT-02: Pixel format, 10-bit 4:2:2, Alpha
        px = classify_pixel_format(v0)
        pix_fmt = px["pix_fmt"]
        codec_name = px["codec_name"]
        bit_depth = px["bit_depth"]
        chroma_subsampling = px["chroma_subsampling"]
        has_alpha = px["has_alpha"]
        alpha_codec_override = px["alpha_codec_override"]
        if media_type == "video":
            browser_playable = px["browser_playable"]
            requires_mandatory_proxy = px["requires_mandatory_proxy"]
        else:
            browser_playable = True
            requires_mandatory_proxy = False

    # Audio metadata (RT-03)
    audio_stream_count = len(audio_streams)
    has_audio = audio_stream_count > 0
    is_silent = not has_audio
    audio_channels = 0
    sample_rate = 0
    channel_layout = "none" if is_silent else "stereo"
    audio_start_time_us = 0
    needs_downmix = False

    if audio_streams:
        a0 = audio_streams[0]
        audio_channels = int(a0.get("channels") or 0)
        sample_rate = int(a0.get("sample_rate") or 0)
        channel_layout = str(a0.get("channel_layout") or "").strip() or (
            "mono" if audio_channels == 1 else "stereo" if audio_channels == 2 else f"{audio_channels}ch"
        )
        start_time_raw = a0.get("start_time")
        if start_time_raw is not None and str(start_time_raw) not in ("", "N/A"):
            try:
                audio_start_time_us = int(round(float(start_time_raw) * 1_000_000))
            except ValueError:
                audio_start_time_us = 0
        needs_downmix = audio_channels >= 6 or ("5.1" in channel_layout) or ("7.1" in channel_layout)

    file_size_bytes = src.stat().st_size

    return {
        "path": str(src.resolve()),
        "filename": src.name,
        "file_size_bytes": file_size_bytes,
        "content_hash": content_hash,
        "media_type": media_type,
        "format_name": fmt_name,
        "width": width,
        "height": height,
        "coded_width": coded_width,
        "coded_height": coded_height,
        "duration_us": duration_us,
        "fps_num": fps_num,
        "fps_den": fps_den,
        "avg_frame_rate": avg_frame_rate_str,
        "r_frame_rate": r_frame_rate_str,
        "is_vfr": is_vfr,
        "vfr_detected": is_vfr,
        "rotation_deg": rotation_deg,
        "display_rotation": rotation_deg,
        "sar": sar,
        "is_hdr": is_hdr,
        "is_dolby_vision": is_dolby_vision,
        "is_wide_gamut": is_wide_gamut,
        "color_transfer": color_transfer,
        "color_primaries": color_primaries,
        "color_space": color_space,
        "color_range": color_range,
        "pix_fmt": pix_fmt,
        "codec_name": codec_name,
        "bit_depth": bit_depth,
        "chroma_subsampling": chroma_subsampling,
        "has_alpha": has_alpha,
        "alpha_codec_override": alpha_codec_override,
        "browser_playable": browser_playable,
        "requires_mandatory_proxy": requires_mandatory_proxy,
        "audio_streams": audio_stream_count,
        "has_audio": has_audio,
        "is_silent": is_silent,
        "audio_channels": audio_channels,
        "sample_rate": sample_rate,
        "channel_layout": channel_layout,
        "audio_start_time_us": audio_start_time_us,
        "needs_downmix": needs_downmix,
        "truncated_warning": truncated_warning,
    }


def _build_color_filter_chain(probe: dict[str, Any], *, allow_zscale: bool = True) -> list[str]:
    """Build HDR->SDR tonemap or Display P3 / SDR BT.709 normalization filters (GAP-A03 + RT-15)."""
    is_hdr = bool(probe.get("is_hdr"))
    is_wide_gamut = bool(probe.get("is_wide_gamut"))
    color_primaries = str(probe.get("color_primaries") or "unknown").lower()
    color_transfer = str(probe.get("color_transfer") or "unknown").lower()
    color_space = str(probe.get("color_space") or "unknown").lower()
    color_range = str(probe.get("color_range") or "unknown").lower()
    width = int(probe.get("width") or 0)
    height = int(probe.get("height") or 0)

    if is_hdr:
        if allow_zscale:
            pin = color_primaries if color_primaries not in ("unknown", "reserved", "") else "bt2020"
            tin = color_transfer if color_transfer in HDR_TRANSFERS else "arib-std-b67"
            min_cs = color_space if color_space not in ("unknown", "reserved", "") else "bt2020nc"
            return [
                f"zscale=pin={pin}:tin={tin}:min={min_cs}:t=linear:npl=100",
                "format=gbrpf32le",
                "tonemap=hable:desat=0",
                "zscale=p=bt709:t=bt709:m=bt709:r=tv",
                "format=yuv420p",
            ]
        return ["format=yuv420p"]

    if is_wide_gamut and color_primaries == "smpte432" and allow_zscale:
        return [
            "zscale=pin=smpte432:tin=bt709:min=bt709:p=bt709:t=bt709:m=bt709:r=tv",
            "format=yuv420p",
        ]

    in_matrix, in_range = resolve_sdr_input_color_tags(color_space, color_range, width, height)
    if color_range in ("pc", "jpeg", "full") or in_matrix == "bt601":
        return [
            f"scale=in_color_matrix={in_matrix}:in_range={in_range}:out_color_matrix=bt709:out_range=tv",
            "format=yuv420p",
        ]
    return ["format=yuv420p"]


def _build_scale_filter_chain(probe: dict[str, Any], max_side: int) -> list[str]:
    """Normalize anamorphic SAR->1:1 and clamp max dimension preserving even WxH (RT-03/RT-16)."""
    filters: list[str] = []
    sar = str(probe.get("sar") or "1:1")
    if sar != "1:1":
        filters.append("scale=trunc(iw*sar/2)*2:trunc(ih/2)*2:flags=lanczos")
        filters.append("setsar=1:1")

    # Downscale only if larger than max_side, always keeping even dimensions >= 2
    filters.append(
        f"scale='if(gt(max(iw,ih),{max_side}),if(gte(iw,ih),{max_side},-2),iw)':"
        f"'if(gt(max(iw,ih),{max_side}),if(gte(iw,ih),-2,{max_side}),ih)':flags=lanczos"
    )
    filters.append("scale=trunc(iw/2)*2:trunc(ih/2)*2")
    return filters


def _run_ffmpeg_to_atomic_output(
    cmd: list[str],
    tmp_output: Path,
    final_output: Path,
    *,
    base_dir: str | os.PathLike[str] | None = None,
) -> Path:
    proc = subprocess.run(cmd, **_subprocess_kwargs(base_dir))
    if proc.returncode != 0 or not tmp_output.exists() or tmp_output.stat().st_size == 0:
        try:
            tmp_output.unlink(missing_ok=True)
        except OSError:
            pass
        stderr = (proc.stderr or "").strip()
        raise RuntimeError(f"FFmpeg command failed (exit={proc.returncode}): {stderr[-800:]}")
    return atomic_replace_win32(tmp_output, final_output)


def generate_video_proxy(
    source_path: str | os.PathLike[str],
    output_path: str | os.PathLike[str],
    profile: str = "720p",
    probe: dict[str, Any] | None = None,
    *,
    base_dir: str | os.PathLike[str] | None = None,
    threads: int = 4,
) -> Path:
    """Generate an 8-bit yuv420p CFR BT.709 fast-seek H.264 proxy (1080p / 720p / 540p)."""
    prof_key = profile.strip().lower()
    if prof_key == "mobile":
        prof_key = "540p"
    if prof_key not in PROXY_PROFILES:
        raise ValueError(f"Unsupported proxy profile: {profile!r}. Expected one of {sorted(PROXY_PROFILES)}")

    spec = PROXY_PROFILES[prof_key]
    src = Path(source_path)
    out = Path(output_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    info = probe if probe is not None else probe_media_file(src, base_dir=base_dir, compute_hash=False)
    ffmpeg_bin = resolve_ffmpeg_bin()

    fps_num = int(info.get("fps_num") or 30)
    fps_den = int(info.get("fps_den") or 1)
    if fps_num <= 0 or fps_den <= 0:
        fps_num, fps_den = 30, 1
    target_fps = f"{fps_num}/{fps_den}"

    with AsciiSafeStaging(base_dir=base_dir) as staging:
        staged_in = staging.stage_file(src, force=False) if needs_staging(src) else src

        def _build_cmd(allow_zscale: bool, tmp_out: Path) -> list[str]:
            vf_parts = [f"fps=fps={target_fps}:round=near"]
            vf_parts.extend(_build_scale_filter_chain(info, int(spec["max_side"])))
            vf_parts.extend(_build_color_filter_chain(info, allow_zscale=allow_zscale))
            vf_chain = ",".join(vf_parts)

            cmd: list[str] = [
                ffmpeg_bin,
                "-y",
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                "-protocol_whitelist",
                "file,pipe",
                "-threads",
                str(max(1, int(threads))),
            ]
            if info.get("truncated_warning"):
                cmd.extend(["-fflags", "+genpts+igndts", "-err_detect", "ignore_err"])
            cmd.extend(["-i", str(staged_in)])
            cmd.extend(["-map", "0:v:0", "-vf", vf_chain, "-fps_mode", "cfr"])
            cmd.extend(
                [
                    "-c:v",
                    "libx264",
                    "-profile:v",
                    "main",
                    "-level",
                    "4.0" if prof_key == "1080p" else "3.1",
                    "-preset",
                    "veryfast",
                    "-crf",
                    str(spec["crf"]),
                    "-bf",
                    "0",
                    "-g",
                    "15",
                    "-keyint_min",
                    "15",
                    "-sc_threshold",
                    "0",
                    "-pix_fmt",
                    "yuv420p",
                    "-colorspace",
                    "bt709",
                    "-color_primaries",
                    "bt709",
                    "-color_trc",
                    "bt709",
                    "-color_range",
                    "tv",
                ]
            )
            if spec["maxrate"]:
                cmd.extend(["-maxrate", str(spec["maxrate"]), "-bufsize", str(spec["bufsize"])])

            if info.get("has_audio"):
                downmix = build_stereo_downmix_filter(
                    int(info.get("audio_channels") or 2),
                    str(info.get("channel_layout") or "stereo"),
                )
                cmd.extend(
                    [
                        "-map",
                        "0:a:0",
                        "-af",
                        f"aresample=async=1000:first_pts=0,{downmix}",
                        "-c:a",
                        "aac",
                        "-b:a",
                        str(spec["audio_bitrate"]),
                        "-ac",
                        "2",
                        "-ar",
                        "48000",
                    ]
                )
            else:
                cmd.append("-an")

            cmd.extend(["-movflags", "+faststart", str(tmp_out)])
            return cmd

        tmp_out = out.with_name(f".{out.stem}_{uuid.uuid4().hex[:8]}.tmp.mp4")
        try:
            return _run_ffmpeg_to_atomic_output(_build_cmd(True, tmp_out), tmp_out, out, base_dir=base_dir)
        except RuntimeError:
            if info.get("is_hdr") or info.get("is_wide_gamut"):
                # Safe fallback if zscale fails on incomplete color metadata
                tmp_out_fb = out.with_name(f".{out.stem}_{uuid.uuid4().hex[:8]}_fb.tmp.mp4")
                return _run_ffmpeg_to_atomic_output(
                    _build_cmd(False, tmp_out_fb), tmp_out_fb, out, base_dir=base_dir
                )
            raise


def generate_stacked_alpha_proxy(
    source_path: str | os.PathLike[str],
    output_path: str | os.PathLike[str],
    probe: dict[str, Any] | None = None,
    *,
    profile: str = "720p",
    base_dir: str | os.PathLike[str] | None = None,
    threads: int = 4,
) -> Path:
    """Generate a vertically stacked RGB (top) + Alpha grayscale (bottom) H.264 8-bit proxy (RT-02).

    Output height is exactly 2x the scaled RGB height so WebGL2 samples RGB from [0.0..0.5]
    and Alpha from [0.5..1.0] in a single hardware-decoded H.264 video slot.
    """
    prof_key = profile.strip().lower()
    if prof_key == "mobile":
        prof_key = "540p"
    spec = PROXY_PROFILES.get(prof_key, PROXY_PROFILES["720p"])
    max_side = int(spec["max_side"])

    src = Path(source_path)
    out = Path(output_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    info = probe if probe is not None else probe_media_file(src, base_dir=base_dir, compute_hash=False)
    ffmpeg_bin = resolve_ffmpeg_bin()

    fps_num = int(info.get("fps_num") or 30)
    fps_den = int(info.get("fps_den") or 1)
    if fps_num <= 0 or fps_den <= 0:
        fps_num, fps_den = 30, 1
    target_fps = f"{fps_num}/{fps_den}"

    scale_expr = (
        f"scale='if(gt(max(iw,ih),{max_side}),if(gte(iw,ih),{max_side},-2),iw)':"
        f"'if(gt(max(iw,ih),{max_side}),if(gte(iw,ih),-2,{max_side}),ih)':flags=lanczos,"
        "scale=trunc(iw/2)*2:trunc(ih/2)*2"
    )
    filter_complex = (
        f"[0:v]fps=fps={target_fps}:round=near,format=yuva420p,{scale_expr},format=yuva420p,split[rgb][a];"
        "[rgb]format=yuv420p[top];"
        "[a]alphaextract,format=yuv420p[bot];"
        "[top][bot]vstack=inputs=2[stacked]"
    )

    with AsciiSafeStaging(base_dir=base_dir) as staging:
        staged_in = staging.stage_file(src, force=False) if needs_staging(src) else src
        tmp_out = out.with_name(f".{out.stem}_{uuid.uuid4().hex[:8]}.tmp.mp4")

        cmd: list[str] = [
            ffmpeg_bin,
            "-y",
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-protocol_whitelist",
            "file,pipe",
            "-threads",
            str(max(1, int(threads))),
        ]
        # RT-02: WebM VP8/VP9 alpha requires forcing libvpx decoder BEFORE -i
        alpha_decoder = info.get("alpha_codec_override")
        if alpha_decoder:
            cmd.extend(["-c:v", str(alpha_decoder)])

        cmd.extend(["-i", str(staged_in)])
        cmd.extend(["-filter_complex", filter_complex, "-map", "[stacked]", "-fps_mode", "cfr"])
        cmd.extend(
            [
                "-c:v",
                "libx264",
                "-profile:v",
                "main",
                "-preset",
                "veryfast",
                "-crf",
                "20",
                "-bf",
                "0",
                "-g",
                "15",
                "-keyint_min",
                "15",
                "-sc_threshold",
                "0",
                "-pix_fmt",
                "yuv420p",
            ]
        )

        if info.get("has_audio"):
            downmix = build_stereo_downmix_filter(
                int(info.get("audio_channels") or 2),
                str(info.get("channel_layout") or "stereo"),
            )
            cmd.extend(
                [
                    "-map",
                    "0:a:0",
                    "-af",
                    f"aresample=async=1000:first_pts=0,{downmix}",
                    "-c:a",
                    "aac",
                    "-b:a",
                    "128k",
                    "-ac",
                    "2",
                    "-ar",
                    "48000",
                ]
            )
        else:
            cmd.append("-an")

        cmd.extend(["-movflags", "+faststart", str(tmp_out)])
        return _run_ffmpeg_to_atomic_output(cmd, tmp_out, out, base_dir=base_dir)


def extract_audio_stream(
    source_path: str | os.PathLike[str],
    output_path: str | os.PathLike[str],
    probe: dict[str, Any] | None = None,
    *,
    base_dir: str | os.PathLike[str] | None = None,
) -> Path:
    """Extract normalized 48 kHz stereo AAC audio stream (RT-03 / RT-11).

    - For 5.1 / 7.1 surround: applies ITU-R BS.775-3 ``pan=stereo|FL<...`` preserving FC dialog.
    - For silent videos (``audio_streams == 0``): generates synthetic 48 kHz stereo via ``anullsrc``.
    """
    src = Path(source_path)
    out = Path(output_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    info = probe if probe is not None else probe_media_file(src, base_dir=base_dir, compute_hash=False)
    ffmpeg_bin = resolve_ffmpeg_bin()
    tmp_out = out.with_name(f".{out.stem}_{uuid.uuid4().hex[:8]}.tmp.m4a")

    if info.get("is_silent") or not info.get("has_audio"):
        dur_sec = max(0.1, float(info.get("duration_us") or 500_000) / 1_000_000.0)
        cmd = [
            ffmpeg_bin,
            "-y",
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=channel_layout=stereo:sample_rate=48000",
            "-t",
            f"{dur_sec:.6f}",
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-ac",
            "2",
            "-ar",
            "48000",
            "-movflags",
            "+faststart",
            str(tmp_out),
        ]
        return _run_ffmpeg_to_atomic_output(cmd, tmp_out, out, base_dir=base_dir)

    downmix = build_stereo_downmix_filter(
        int(info.get("audio_channels") or 2),
        str(info.get("channel_layout") or "stereo"),
    )
    af_chain = f"aresample=async=1000:first_pts=0,{downmix}"

    with AsciiSafeStaging(base_dir=base_dir) as staging:
        staged_in = staging.stage_file(src, force=False) if needs_staging(src) else src
        cmd = [
            ffmpeg_bin,
            "-y",
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-protocol_whitelist",
            "file,pipe",
            "-i",
            str(staged_in),
            "-vn",
            "-map",
            "0:a:0",
            "-af",
            af_chain,
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-ac",
            "2",
            "-ar",
            "48000",
            "-movflags",
            "+faststart",
            str(tmp_out),
        ]
        return _run_ffmpeg_to_atomic_output(cmd, tmp_out, out, base_dir=base_dir)


# ---------------------------------------------------------------------------
# Media Bin SQLite Repository (F17a — Zero wildcard SELECT *, full v9 schema)
# ---------------------------------------------------------------------------


def _row_to_asset_dict(row: sqlite3.Row) -> dict[str, Any]:
    data = dict(row)
    raw_meta = data.get("metadata_json")
    try:
        data["metadata"] = json.loads(raw_meta) if isinstance(raw_meta, str) and raw_meta else {}
    except json.JSONDecodeError:
        data["metadata"] = {}
    for bool_col in (
        "is_vfr",
        "vfr_detected",
        "is_hdr",
        "is_wide_gamut",
        "has_audio",
        "has_alpha",
        "browser_playable",
        "is_restricted",
        "is_favorite",
    ):
        if bool_col in data and data[bool_col] is not None:
            data[bool_col] = bool(data[bool_col])
    data["requires_mandatory_proxy"] = bool(
        data.get("media_type") == "video" and not data.get("browser_playable", True)
    )
    return data


class MediaBinRepository:
    """SQLite persistence layer for IMAGEX Studio Media Bin (v9 schema, zero SELECT *)."""

    def __init__(
        self,
        db_path: str | os.PathLike[str] | None = None,
        *,
        base_dir: str | os.PathLike[str] | None = None,
    ) -> None:
        self.base_dir = Path(base_dir).resolve() if base_dir is not None else None
        self.db_path = Path(db_path) if db_path is not None else get_studio_db_path(self.base_dir)

    def _connect(self) -> sqlite3.Connection:
        return open_studio_connection(self.db_path)

    def import_local_asset(
        self,
        project_id: str,
        file_path: str | os.PathLike[str],
        *,
        source_kind: str = "local_upload",
        source_ref: str | None = None,
        folder_id: str | None = None,
        color_label: str = "none",
        is_restricted: bool = False,
        origin: str = "standard",
        generate_proxy: bool = False,
        proxy_profile: str = "720p",
    ) -> dict[str, Any]:
        """Probe ``file_path`` and persist a full v9 row into ``studio_assets``."""
        src = Path(file_path).resolve()
        asset_id = f"ast_{uuid.uuid4().hex[:12]}"
        now = _utc_now_iso()
        ref = source_ref or str(src)

        try:
            probe = probe_media_file(src, base_dir=self.base_dir, compute_hash=True)
        except MediaProbeError as exc:
            conn = self._connect()
            try:
                conn.execute(
                    f"""
                    INSERT INTO studio_assets ({_STUDIO_ASSET_COL_SQL})
                    VALUES ({", ".join("?" for _ in STUDIO_ASSET_COLUMNS)});
                    """,
                    (
                        asset_id,
                        project_id,
                        source_kind,
                        ref,
                        None,
                        str(src),
                        None,
                        None,
                        None,
                        None,
                        "video",
                        0,
                        0,
                        0,
                        0,
                        1,
                        0,
                        0,
                        0,
                        0,
                        0,
                        0,
                        1 if is_restricted else 0,
                        json.dumps({"filename": src.name}),
                        "error",
                        str(exc),
                        now,
                        now,
                        folder_id,
                        color_label,
                        0,
                        None,
                        None,
                        0,
                        "unknown",
                        "unknown",
                        "unknown",
                        0,
                        0,
                        0,
                        origin,
                        "unknown",
                        8,
                        "4:2:0",
                        0,
                        0,
                        "1:1",
                        "unknown",
                        0.0,
                        "none",
                        exc.error_code,
                        None,
                        None,
                        None,
                    ),
                )
                conn.commit()
            finally:
                conn.close()
            raise

        meta_payload = {
            "filename": probe["filename"],
            "fileSizeBytes": probe["file_size_bytes"],
            "formatName": probe["format_name"],
            "codecName": probe["codec_name"],
            "codedWidth": probe["coded_width"],
            "codedHeight": probe["coded_height"],
            "avgFrameRate": probe["avg_frame_rate"],
            "rFrameRate": probe["r_frame_rate"],
            "isDolbyVision": probe["is_dolby_vision"],
            "alphaCodecOverride": probe["alpha_codec_override"],
            "needsDownmix": probe["needs_downmix"],
            "isSilent": probe["is_silent"],
            "truncatedWarning": probe["truncated_warning"],
            "requiresMandatoryProxy": probe["requires_mandatory_proxy"],
        }

        proxy_1080p_path: str | None = None
        proxy_720p_path: str | None = None
        proxy_540p_path: str | None = None
        proxy_stacked_alpha_path: str | None = None
        derived_image_path: str | None = None
        if probe["media_type"] == "image":
            try:
                from src.server.studio.image_ingest import ingest_image
                img_res = ingest_image(src, base_dir=self.base_dir)
                derived_image_path = img_res.get("derivedImagePath")
                if img_res.get("width"):
                    probe["width"] = int(img_res["width"])
                if img_res.get("height"):
                    probe["height"] = int(img_res["height"])
                if "hasAlpha" in img_res:
                    probe["has_alpha"] = bool(img_res["hasAlpha"])
                meta_payload["derivedImagePath"] = derived_image_path
                meta_payload["iccConvertedToSrgb"] = bool(img_res.get("iccConvertedToSrgb", False))
            except Exception:
                derived_image_path = None

        if generate_proxy and probe["media_type"] == "video":
            dirs = ensure_studio_dirs(self.base_dir)
            proxies_dir = dirs["cache_proxies"]
            hash_prefix = (probe["content_hash"] or asset_id)[:16]
            if probe["has_alpha"]:
                stacked_out = proxies_dir / f"{hash_prefix}_stacked_alpha.mp4"
                generate_stacked_alpha_proxy(src, stacked_out, probe=probe, profile=proxy_profile, base_dir=self.base_dir)
                proxy_stacked_alpha_path = str(stacked_out)
            else:
                prof_key = "540p" if proxy_profile == "mobile" else proxy_profile
                if prof_key not in PROXY_PROFILES:
                    prof_key = "720p"
                proxy_out = proxies_dir / f"{hash_prefix}_{prof_key}.mp4"
                generate_video_proxy(src, proxy_out, profile=prof_key, probe=probe, base_dir=self.base_dir)
                if prof_key == "1080p":
                    proxy_1080p_path = str(proxy_out)
                elif prof_key == "540p":
                    proxy_540p_path = str(proxy_out)
                else:
                    proxy_720p_path = str(proxy_out)

        conn = self._connect()
        try:
            conn.execute(
                f"""
                INSERT INTO studio_assets ({_STUDIO_ASSET_COL_SQL})
                VALUES ({", ".join("?" for _ in STUDIO_ASSET_COLUMNS)});
                """,
                (
                    asset_id,
                    project_id,
                    source_kind,
                    ref,
                    probe["content_hash"],
                    str(src),
                    proxy_720p_path,
                    proxy_540p_path,
                    None,
                    None,
                    probe["media_type"],
                    probe["width"],
                    probe["height"],
                    probe["duration_us"],
                    probe["fps_num"],
                    probe["fps_den"],
                    1 if probe["is_vfr"] else 0,
                    1 if probe["is_hdr"] else 0,
                    probe["rotation_deg"],
                    probe["audio_channels"],
                    probe["sample_rate"],
                    1 if probe["has_audio"] else 0,
                    1 if is_restricted else 0,
                    json.dumps(meta_payload, ensure_ascii=False),
                    "ready",
                    None,
                    now,
                    now,
                    folder_id,
                    color_label,
                    0,
                    None,
                    proxy_1080p_path,
                    probe["display_rotation"],
                    probe["color_transfer"],
                    probe["color_primaries"],
                    probe["color_space"],
                    1 if probe["is_wide_gamut"] else 0,
                    1 if probe["vfr_detected"] else 0,
                    probe["audio_start_time_us"],
                    origin,
                    probe["pix_fmt"],
                    probe["bit_depth"],
                    probe["chroma_subsampling"],
                    1 if probe["has_alpha"] else 0,
                    1 if probe["browser_playable"] else 0,
                    probe["sar"],
                    probe["color_range"],
                    0.0,
                    probe["channel_layout"],
                    None,
                    derived_image_path,
                    proxy_stacked_alpha_path,
                    None,
                ),
            )
            conn.commit()
        finally:
            conn.close()

        asset = self.get_asset(asset_id)
        assert asset is not None
        return asset

    def get_asset(self, asset_id: str) -> dict[str, Any] | None:
        conn = self._connect()
        try:
            row = conn.execute(
                f"SELECT {_STUDIO_ASSET_COL_SQL} FROM studio_assets WHERE id = ?;",
                (asset_id,),
            ).fetchone()
            return _row_to_asset_dict(row) if row is not None else None
        finally:
            conn.close()

    def list_assets(
        self,
        *,
        project_id: str | None = None,
        folder_id: str | None = None,
        media_type: str | None = None,
        tag_id: str | None = None,
        color_label: str | None = None,
        is_favorite: bool | None = None,
        include_restricted: bool = True,
    ) -> list[dict[str, Any]]:
        clauses: list[str] = []
        params: list[Any] = []
        join_sql = ""

        if tag_id:
            join_sql = "INNER JOIN studio_asset_tags sat ON sat.asset_id = a.id"
            clauses.append("sat.tag_id = ?")
            params.append(tag_id)
        if project_id:
            clauses.append("a.project_id = ?")
            params.append(project_id)
        if folder_id is not None:
            clauses.append("a.folder_id = ?")
            params.append(folder_id)
        if media_type:
            clauses.append("a.media_type = ?")
            params.append(media_type)
        if color_label:
            clauses.append("a.color_label = ?")
            params.append(color_label)
        if is_favorite is not None:
            clauses.append("a.is_favorite = ?")
            params.append(1 if is_favorite else 0)
        if not include_restricted:
            clauses.append("a.is_restricted = 0")

        prefixed_cols = ", ".join(f"a.{col}" for col in STUDIO_ASSET_COLUMNS)
        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        sql = f"SELECT {prefixed_cols} FROM studio_assets a {join_sql} {where_sql} ORDER BY a.created_at DESC;"

        conn = self._connect()
        try:
            rows = conn.execute(sql, tuple(params)).fetchall()
            return [_row_to_asset_dict(r) for r in rows]
        finally:
            conn.close()

    def update_asset_paths(
        self,
        asset_id: str,
        *,
        proxy_1080p_path: str | None = None,
        proxy_720p_path: str | None = None,
        proxy_540p_path: str | None = None,
        proxy_stacked_alpha_path: str | None = None,
        audio_stream_path: str | None = None,
        derived_image_path: str | None = None,
        status: str | None = None,
        error_code: str | None = None,
        error_message: str | None = None,
    ) -> dict[str, Any] | None:
        updates: list[str] = ["updated_at = ?"]
        params: list[Any] = [_utc_now_iso()]

        field_map = {
            "proxy_1080p_path": proxy_1080p_path,
            "proxy_720p_path": proxy_720p_path,
            "proxy_540p_path": proxy_540p_path,
            "proxy_stacked_alpha_path": proxy_stacked_alpha_path,
            "audio_stream_path": audio_stream_path,
            "derived_image_path": derived_image_path,
            "status": status,
            "error_code": error_code,
            "error_message": error_message,
        }
        for col, val in field_map.items():
            if val is not None:
                updates.append(f"{col} = ?")
                params.append(val)

        params.append(asset_id)
        conn = self._connect()
        try:
            conn.execute(
                f"UPDATE studio_assets SET {', '.join(updates)} WHERE id = ?;",
                tuple(params),
            )
            conn.commit()
        finally:
            conn.close()
        return self.get_asset(asset_id)

    def find_duplicates(
        self,
        *,
        project_id: str | None = None,
        include_restricted: bool = True,
    ) -> list[dict[str, Any]]:
        """Group exact duplicate assets sharing the same SHA-256 ``content_hash`` (F17a)."""
        clauses = ["content_hash IS NOT NULL", "length(trim(content_hash)) > 0"]
        params: list[Any] = []
        if project_id:
            clauses.append("project_id = ?")
            params.append(project_id)
        if not include_restricted:
            clauses.append("is_restricted = 0")

        where_sql = " AND ".join(clauses)
        conn = self._connect()
        try:
            dup_hashes = conn.execute(
                f"""
                SELECT content_hash, COUNT(id) AS dup_count
                FROM studio_assets
                WHERE {where_sql}
                GROUP BY content_hash
                HAVING COUNT(id) > 1
                ORDER BY dup_count DESC, content_hash ASC;
                """,
                tuple(params),
            ).fetchall()

            groups: list[dict[str, Any]] = []
            for row in dup_hashes:
                h = str(row["content_hash"])
                item_clauses = ["content_hash = ?"]
                item_params: list[Any] = [h]
                if project_id:
                    item_clauses.append("project_id = ?")
                    item_params.append(project_id)
                if not include_restricted:
                    item_clauses.append("is_restricted = 0")
                asset_rows = conn.execute(
                    f"""
                    SELECT {_STUDIO_ASSET_COL_SQL}
                    FROM studio_assets
                    WHERE {" AND ".join(item_clauses)}
                    ORDER BY created_at ASC;
                    """,
                    tuple(item_params),
                ).fetchall()
                group_assets = [_row_to_asset_dict(ar) for ar in asset_rows]
                groups.append(
                    {
                        "groupId": f"sha256:{str(h)[:16]}",
                        "matchType": "exact_sha256",
                        "canonicalAssetId": group_assets[0]["id"] if group_assets else "",
                        "content_hash": h,
                        "count": int(row["dup_count"]),
                        "assets": group_assets,
                    }
                )
            return groups
        finally:
            conn.close()

    # --- Virtual Folders (studio_media_folders) ---

    def create_folder(
        self,
        project_id: str,
        name: str,
        *,
        parent_id: str | None = None,
        color_label: str = "none",
        sort_order: int = 0,
    ) -> dict[str, Any]:
        folder_id = f"mfol_{uuid.uuid4().hex[:8]}"
        now = _utc_now_iso()
        conn = self._connect()
        try:
            conn.execute(
                f"""
                INSERT INTO studio_media_folders ({_MEDIA_FOLDER_COLUMNS})
                VALUES (?, ?, ?, ?, ?, ?, ?, ?);
                """,
                (folder_id, project_id, parent_id, name.strip(), color_label, int(sort_order), now, now),
            )
            conn.commit()
            row = conn.execute(
                f"SELECT {_MEDIA_FOLDER_COLUMNS} FROM studio_media_folders WHERE id = ?;",
                (folder_id,),
            ).fetchone()
            return dict(row)
        finally:
            conn.close()

    def list_folders(self, project_id: str) -> list[dict[str, Any]]:
        conn = self._connect()
        try:
            rows = conn.execute(
                f"""
                SELECT {_MEDIA_FOLDER_COLUMNS}
                FROM studio_media_folders
                WHERE project_id = ?
                ORDER BY sort_order ASC, name ASC;
                """,
                (project_id,),
            ).fetchall()
            return [dict(r) for r in rows]
        finally:
            conn.close()

    def move_asset_to_folder(self, asset_id: str, folder_id: str | None) -> dict[str, Any] | None:
        conn = self._connect()
        try:
            conn.execute(
                "UPDATE studio_assets SET folder_id = ?, updated_at = ? WHERE id = ?;",
                (folder_id, _utc_now_iso(), asset_id),
            )
            conn.commit()
        finally:
            conn.close()
        return self.get_asset(asset_id)

    # --- Tags (studio_media_tags / studio_asset_tags) ---

    def create_tag(
        self,
        name: str,
        *,
        project_id: str | None = None,
        color_label: str = "blue",
    ) -> dict[str, Any]:
        tag_id = f"mtag_{uuid.uuid4().hex[:8]}"
        now = _utc_now_iso()
        conn = self._connect()
        try:
            conn.execute(
                f"INSERT INTO studio_media_tags ({_MEDIA_TAG_COLUMNS}) VALUES (?, ?, ?, ?, ?);",
                (tag_id, project_id, name.strip(), color_label, now),
            )
            conn.commit()
            row = conn.execute(
                f"SELECT {_MEDIA_TAG_COLUMNS} FROM studio_media_tags WHERE id = ?;",
                (tag_id,),
            ).fetchone()
            return dict(row)
        finally:
            conn.close()

    def attach_tag(self, asset_id: str, tag_id: str) -> None:
        conn = self._connect()
        try:
            conn.execute(
                """
                INSERT OR IGNORE INTO studio_asset_tags (asset_id, tag_id, created_at)
                VALUES (?, ?, ?);
                """,
                (asset_id, tag_id, _utc_now_iso()),
            )
            conn.commit()
        finally:
            conn.close()

    def get_asset_tags(self, asset_id: str) -> list[dict[str, Any]]:
        conn = self._connect()
        try:
            rows = conn.execute(
                """
                SELECT t.id, t.project_id, t.name, t.color_label, t.created_at
                FROM studio_media_tags t
                INNER JOIN studio_asset_tags sat ON sat.tag_id = t.id
                WHERE sat.asset_id = ?
                ORDER BY t.name ASC;
                """,
                (asset_id,),
            ).fetchall()
            return [dict(r) for r in rows]
        finally:
            conn.close()

    # --- Smart Folders (studio_smart_folders) ---

    def create_smart_folder(
        self,
        name: str,
        rules: dict[str, Any],
        *,
        project_id: str | None = None,
        preset_kind: str = "custom",
        is_builtin: bool = False,
        sort_order: int = 0,
    ) -> dict[str, Any]:
        sf_id = f"sfol_{uuid.uuid4().hex[:8]}"
        now = _utc_now_iso()
        conn = self._connect()
        try:
            conn.execute(
                f"""
                INSERT INTO studio_smart_folders ({_SMART_FOLDER_COLUMNS})
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);
                """,
                (
                    sf_id,
                    project_id,
                    name.strip(),
                    preset_kind,
                    json.dumps(rules, ensure_ascii=False),
                    1 if is_builtin else 0,
                    int(sort_order),
                    now,
                    now,
                ),
            )
            conn.commit()
            row = conn.execute(
                f"SELECT {_SMART_FOLDER_COLUMNS} FROM studio_smart_folders WHERE id = ?;",
                (sf_id,),
            ).fetchone()
            out = dict(row)
            out["rules"] = json.loads(out["rules_json"])
            return out
        finally:
            conn.close()

    def evaluate_smart_folder(
        self,
        smart_folder_id: str,
        project_id: str,
        *,
        include_restricted: bool = True,
    ) -> list[dict[str, Any]]:
        """Evaluate a dynamic SmartFolderRuleSet against a project's assets."""
        conn = self._connect()
        try:
            row = conn.execute(
                f"SELECT {_SMART_FOLDER_COLUMNS} FROM studio_smart_folders WHERE id = ?;",
                (smart_folder_id,),
            ).fetchone()
            if row is None:
                raise KeyError(f"Smart folder not found: {smart_folder_id}")
            rules = json.loads(row["rules_json"] or "{}")
        finally:
            conn.close()

        assets = self.list_assets(project_id=project_id, include_restricted=include_restricted)
        match_mode = str(rules.get("matchMode") or "all").lower()

        matched: list[dict[str, Any]] = []
        for asset in assets:
            checks: list[bool] = []
            if rules.get("mediaTypes"):
                checks.append(asset["media_type"] in rules["mediaTypes"])
            if rules.get("orientations"):
                w, h = int(asset.get("width") or 0), int(asset.get("height") or 0)
                ori = "portrait" if h > w else "landscape" if w > h else "square"
                checks.append(ori in rules["orientations"])
            if rules.get("minWidthPx") is not None:
                checks.append(int(asset.get("width") or 0) >= int(rules["minWidthPx"]))
            if rules.get("minFps") is not None:
                fps_den = max(1, int(asset.get("fps_den") or 1))
                fps_val = float(asset.get("fps_num") or 0) / fps_den
                checks.append(fps_val >= float(rules["minFps"]))
            if rules.get("hasAudio") is not None:
                checks.append(bool(asset.get("has_audio")) is bool(rules["hasAudio"]))
            if rules.get("colorLabels"):
                checks.append(asset.get("color_label") in rules["colorLabels"])
            if rules.get("missingProxyTier"):
                col = PROXY_PROFILES.get(str(rules["missingProxyTier"]), {}).get("asset_column", "proxy_720p_path")
                checks.append(not bool(asset.get(col)))
            if rules.get("hasProxyTier"):
                col = PROXY_PROFILES.get(str(rules["hasProxyTier"]), {}).get("asset_column", "proxy_720p_path")
                checks.append(bool(asset.get(col)))
            if rules.get("requiresMandatoryProxy") is not None:
                checks.append(bool(asset.get("requires_mandatory_proxy")) is bool(rules["requiresMandatoryProxy"]))

            if not checks:
                matched.append(asset)
            elif match_mode == "any" and any(checks):
                matched.append(asset)
            elif match_mode != "any" and all(checks):
                matched.append(asset)

        return matched
