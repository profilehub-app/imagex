"""Base FFmpeg compiler, SegmentedRenderPlanner (RT-12), RT-16 protections,
WindowsWakeLock (RT-07), and HeadlessChromiumPool singleton for IMAGEX Studio.

Supports StudioProjectSpec (`specRevision: "1.8"`).
"""
from __future__ import annotations

import asyncio
from collections.abc import Callable, Mapping, Sequence
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
import json
import logging
import os
from pathlib import Path
import shutil
import subprocess
import sys
import threading
import time
from typing import Any, AsyncIterator
import uuid

from src.server.studio import browser_runtime, codec_probe
from src.server.studio.fs_utils import (
    atomic_replace_win32,
    build_isolated_subprocess_env,
    get_studio_root,
    get_studio_temp_dir,
)
from src.server.studio.job_runner import StudioJobRunner
from src.server.studio.filters.color_grade_filter import build_color_grade_filters
from src.server.studio.filters.restoration_speed_filter import (
    build_atempo_chain,
    build_restoration_speed_filters,
    parse_restoration_speed_config,
)
from src.server.studio.filters.stabilize_filter import build_stabilize_filter
from src.server.studio.staging_utils import AsciiSafeStaging, needs_staging

logger = logging.getLogger(__name__)

SUPPORTED_SPEC_REVISION = "1.8"

# Win32 SetThreadExecutionState flags (RT-07)
ES_CONTINUOUS = 0x80000000
ES_SYSTEM_REQUIRED = 0x00000001
ES_AWAYMODE_REQUIRED = 0x00000040

# RT-16 canonical audio normalization chain
CANONICAL_AUDIO_SAMPLE_RATE = 48000
CANONICAL_AUDIO_CHANNELS = 2
CANONICAL_AUDIO_FILTER = (
    "aresample=48000:async=1000:first_pts=0,"
    "aformat=sample_fmts=fltp:channel_layouts=stereo"
)

HW_ENCODERS: frozenset[str] = frozenset(
    {"h264_amf", "hevc_amf", "h264_nvenc", "hevc_nvenc", "h264_qsv", "hevc_qsv"}
)

H264_ENCODER_PREFERENCE: tuple[str, ...] = ("h264_amf", "h264_nvenc", "h264_qsv", "libx264")
HEVC_ENCODER_PREFERENCE: tuple[str, ...] = ("hevc_amf", "hevc_nvenc", "hevc_qsv", "libx265", "libx264")

_IMAGE_EXTENSIONS: frozenset[str] = frozenset(
    {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".tif", ".tiff", ".avif", ".heic"}
)
_AUDIO_EXTENSIONS: frozenset[str] = frozenset(
    {".mp3", ".wav", ".aac", ".m4a", ".flac", ".ogg", ".opus", ".wma"}
)


# ---------------------------------------------------------------------------
# Exceptions
# ---------------------------------------------------------------------------


class FFmpegCompilerError(RuntimeError):
    """Raised when FFmpeg compilation or execution fails."""

    def __init__(self, message: str, *, error_code: str = "RENDER_FAILED", stderr: str = "") -> None:
        super().__init__(message)
        self.error_code = error_code
        self.stderr = stderr


# ---------------------------------------------------------------------------
# Binary Resolution & Encoder Selection
# ---------------------------------------------------------------------------


def resolve_compiler_binaries(
    base_dir: str | os.PathLike[str] | None = None,
) -> tuple[str, str]:
    """Resolve `(ffmpeg_bin, ffprobe_bin)` via `codec_probe.resolve_ffmpeg_binaries()` with safe fallback."""
    resolved = codec_probe.resolve_ffmpeg_binaries(base_dir=base_dir)
    ffmpeg_bin = str(resolved.ffmpeg_path) if resolved.ffmpeg_path else (shutil.which("ffmpeg") or "")
    ffprobe_bin = str(resolved.ffprobe_path) if resolved.ffprobe_path else (shutil.which("ffprobe") or "")

    if not ffmpeg_bin:
        raise FFmpegCompilerError(
            "FFmpeg binary not found in active_ffmpeg.json, media-tools/, or system PATH.",
            error_code="FFMPEG_NOT_FOUND",
        )
    if not ffprobe_bin:
        # Try sibling of ffmpeg_bin
        sibling = Path(ffmpeg_bin).parent / ("ffprobe.exe" if sys.platform == "win32" else "ffprobe")
        if sibling.is_file():
            ffprobe_bin = str(sibling)
    return ffmpeg_bin, ffprobe_bin


def ensure_even_dimensions(width: int, height: int) -> tuple[int, int]:
    """RT-16: Guarantee even dimensions (`width % 2 == 0 and height % 2 == 0`, minimum 2x2)."""
    w = max(2, (int(width) // 2) * 2)
    h = max(2, (int(height) // 2) * 2)
    return w, h


def select_video_encoder(
    *,
    codec: str = "h264",
    base_dir: str | os.PathLike[str] | None = None,
    capabilities: Mapping[str, Any] | None = None,
    prefer_hardware: bool = True,
    requested_encoder: str | None = None,
) -> dict[str, Any]:
    """Select the best available video encoder respecting `codec_probe`, with deterministic libx264 fallback."""
    codec_norm = (codec or "h264").strip().lower()
    if codec_norm in ("h265", "hevc"):
        candidates = HEVC_ENCODER_PREFERENCE
        sw_default = "libx265"
    else:
        candidates = H264_ENCODER_PREFERENCE
        sw_default = "libx264"

    caps: Mapping[str, Any] = capabilities if capabilities is not None else {}
    if not caps:
        try:
            caps = codec_probe.probe_runtime_capabilities(base_dir=base_dir)
        except Exception as exc:
            logger.warning("codec_probe failed during encoder selection; falling back to libx264: %s", exc)
            return {
                "encoder": "libx264",
                "isHardware": False,
                "fallbackUsed": True,
                "reason": f"codec_probe unavailable: {exc}",
            }

    hw_encoders = caps.get("hwEncoders") if isinstance(caps.get("hwEncoders"), Mapping) else {}
    sw_encoders = caps.get("swEncoders") if isinstance(caps.get("swEncoders"), Mapping) else {}

    if requested_encoder:
        req = requested_encoder.strip().lower()
        if req in HW_ENCODERS:
            if hw_encoders.get(req, {}).get("available"):
                return {"encoder": req, "isHardware": True, "fallbackUsed": False, "reason": "requested_hw"}
        elif req in ("libx264", "libx265"):
            if sw_encoders.get(req, True):
                return {"encoder": req, "isHardware": False, "fallbackUsed": False, "reason": "requested_sw"}

    if prefer_hardware:
        for cand in candidates:
            if cand in HW_ENCODERS and hw_encoders.get(cand, {}).get("available"):
                return {
                    "encoder": cand,
                    "isHardware": True,
                    "fallbackUsed": False,
                    "reason": "codec_probe_hw_available",
                }

    if sw_encoders.get(sw_default, True):
        return {
            "encoder": sw_default,
            "isHardware": False,
            "fallbackUsed": prefer_hardware,
            "reason": "software_default" if not prefer_hardware else "no_hw_encoder_available",
        }

    return {
        "encoder": "libx264",
        "isHardware": False,
        "fallbackUsed": True,
        "reason": "deterministic_libx264_fallback",
    }


def _encoder_quality_args(encoder: str, *, crf: int = 20, preset: str = "veryfast") -> list[str]:
    if encoder in ("h264_amf", "hevc_amf"):
        return ["-c:v", encoder, "-quality", "balanced", "-rc", "cqp", "-qp_i", str(crf), "-qp_p", str(crf)]
    if encoder in ("h264_nvenc", "hevc_nvenc"):
        return ["-c:v", encoder, "-preset", "p4", "-cq", str(crf)]
    if encoder in ("h264_qsv", "hevc_qsv"):
        return ["-c:v", encoder, "-global_quality", str(crf)]
    if encoder == "libx265":
        return ["-c:v", "libx265", "-preset", preset, "-crf", str(crf), "-tag:v", "hvc1"]
    return ["-c:v", "libx264", "-preset", preset, "-crf", str(crf)]


# ---------------------------------------------------------------------------
# RT-07: Windows Wake-Lock
# ---------------------------------------------------------------------------


class WindowsWakeLock:
    """RT-07: Prevents Windows system sleep during long FFmpeg renders.

    Calls `ctypes.windll.kernel32.SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)`
    on Windows and always restores `ES_CONTINUOUS` on `__exit__` (including on exceptions).
    Safe no-op on Linux/macOS unless a custom `kernel32` is injected for testing.
    """

    def __init__(
        self,
        *,
        kernel32: Any | None = None,
        platform_name: str | None = None,
    ) -> None:
        self._kernel32 = kernel32
        self._platform_name = platform_name if platform_name is not None else sys.platform
        self._acquired = False

    def _resolve_kernel32(self) -> Any | None:
        if self._kernel32 is not None:
            return self._kernel32
        if self._platform_name != "win32":
            return None
        try:
            import ctypes

            windll = getattr(ctypes, "windll", None)
            if windll is None:
                return None
            return getattr(windll, "kernel32", None)
        except Exception:
            return None

    @property
    def is_acquired(self) -> bool:
        return self._acquired

    def acquire(self) -> bool:
        k32 = self._resolve_kernel32()
        if k32 is None:
            self._acquired = False
            return False
        try:
            k32.SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)
            self._acquired = True
            return True
        except Exception as exc:
            logger.warning("WindowsWakeLock acquire failed: %s", exc)
            self._acquired = False
            return False

    def release(self) -> bool:
        k32 = self._resolve_kernel32()
        if k32 is None:
            self._acquired = False
            return False
        try:
            if self._acquired:
                k32.SetThreadExecutionState(ES_CONTINUOUS)
            return True
        except Exception as exc:
            logger.warning("WindowsWakeLock release failed: %s", exc)
            return False
        finally:
            self._acquired = False

    def __enter__(self) -> WindowsWakeLock:
        self.acquire()
        return self

    def __exit__(self, exc_type: object, exc_val: object, exc_tb: object) -> None:
        self.release()


# ---------------------------------------------------------------------------
# HeadlessChromiumPool Singleton
# ---------------------------------------------------------------------------


class HeadlessChromiumPool:
    """Reusable singleton pool for sparse headless Chromium rendering in upcoming sprints.

    Delegates browser binary resolution and environment configuration to
    `src.server.studio.browser_runtime` without duplicating Playwright setup.
    """

    _instance: HeadlessChromiumPool | None = None
    _instance_lock = threading.Lock()

    def __init__(self, *, max_pages: int = 2) -> None:
        self._max_pages = max(1, int(max_pages))
        self._lock = threading.RLock()
        self._active_pages = 0
        self._closed = False
        self._browser_status: dict[str, Any] | None = None
        self._semaphore: asyncio.Semaphore | None = None
        self._semaphore_loop: asyncio.AbstractEventLoop | None = None

    @classmethod
    def get_instance(cls, *, max_pages: int | None = None) -> HeadlessChromiumPool:
        with cls._instance_lock:
            if cls._instance is None:
                cls._instance = cls(max_pages=max_pages if max_pages is not None else 2)
            elif max_pages is not None:
                cls._instance.set_max_pages(max_pages)
            return cls._instance

    @classmethod
    def reset_instance(cls) -> None:
        with cls._instance_lock:
            if cls._instance is not None:
                cls._instance.shutdown()
                cls._instance = None

    @property
    def max_pages(self) -> int:
        with self._lock:
            return self._max_pages

    @property
    def active_pages(self) -> int:
        with self._lock:
            return self._active_pages

    @property
    def is_closed(self) -> bool:
        with self._lock:
            return self._closed

    def set_max_pages(self, max_pages: int) -> None:
        value = max(1, int(max_pages))
        with self._lock:
            self._max_pages = value
            self._semaphore = None
            self._semaphore_loop = None

    def _get_semaphore(self) -> asyncio.Semaphore:
        loop = asyncio.get_running_loop()
        with self._lock:
            if self._semaphore is None or self._semaphore_loop is not loop:
                self._semaphore = asyncio.Semaphore(self._max_pages)
                self._semaphore_loop = loop
            return self._semaphore

    def get_browser_status(self) -> dict[str, Any]:
        """Delegate status lookup directly to `browser_runtime.get_studio_browser_status()`."""
        status = browser_runtime.get_studio_browser_status()
        with self._lock:
            self._browser_status = dict(status)
        return status

    def configure_browser_env(self) -> dict[str, Any]:
        """Delegate env setup directly to `browser_runtime.configure_studio_browser_env()`."""
        status = browser_runtime.configure_studio_browser_env()
        with self._lock:
            self._browser_status = dict(status)
            self._closed = False
        return status

    async def ensure_ready(self, *, wait: bool = False) -> dict[str, Any]:
        """Delegate headless Chromium readiness to `browser_runtime.ensure_studio_headless_browser()`."""
        status = await browser_runtime.ensure_studio_headless_browser(wait=wait)
        with self._lock:
            self._browser_status = dict(status)
            self._closed = False
        return status

    @asynccontextmanager
    async def acquire_page_slot(self, *, ensure_browser: bool = False) -> AsyncIterator[dict[str, Any]]:
        """Acquire a bounded page concurrency slot from the pool."""
        if self.is_closed:
            raise RuntimeError("HeadlessChromiumPool is shut down")
        if ensure_browser:
            await self.ensure_ready(wait=False)
        sem = self._get_semaphore()
        await sem.acquire()
        with self._lock:
            self._active_pages += 1
            slot_info = {
                "activePages": self._active_pages,
                "maxPages": self._max_pages,
                "browserStatus": dict(self._browser_status or {}),
            }
        try:
            yield slot_info
        finally:
            with self._lock:
                self._active_pages = max(0, self._active_pages - 1)
            sem.release()

    def shutdown(self) -> None:
        """Cleanly shut down pool state."""
        with self._lock:
            self._closed = True
            self._active_pages = 0
            self._semaphore = None
            self._semaphore_loop = None

    async def aclose(self) -> None:
        self.shutdown()


def get_headless_chromium_pool(*, max_pages: int | None = None) -> HeadlessChromiumPool:
    return HeadlessChromiumPool.get_instance(max_pages=max_pages)


# ---------------------------------------------------------------------------
# Spec & Segmented Render Planner (RT-12)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class NormalizedClip:
    clip_id: str
    track_type: str  # "video" | "audio"
    media_type: str  # "video" | "image" | "audio"
    source_path: Path
    timeline_start_us: int
    duration_us: int
    source_in_us: int = 0
    speed: float = 1.0
    volume: float = 1.0
    muted: bool = False
    has_audio: bool | None = None
    color_grade: Mapping[str, Any] | None = None
    stabilize: Mapping[str, Any] | None = None
    restoration_speed: Mapping[str, Any] | None = None

    @property
    def timeline_end_us(self) -> int:
        return self.timeline_start_us + self.duration_us


@dataclass(frozen=True)
class RenderSegment:
    index: int
    start_us: int
    end_us: int
    video_clips: tuple[NormalizedClip, ...]
    audio_clips: tuple[NormalizedClip, ...] = ()

    @property
    def duration_us(self) -> int:
        return max(0, self.end_us - self.start_us)


@dataclass(frozen=True)
class RenderPlan:
    spec_revision: str
    width: int
    height: int
    fps_num: int
    fps_den: int
    total_duration_us: int
    segments: tuple[RenderSegment, ...]

    @property
    def is_segmented(self) -> bool:
        return len(self.segments) > 1


@dataclass
class RenderResult:
    output_path: Path
    output_size_bytes: int
    width: int
    height: int
    duration_sec: float
    encoder_used: str
    fallback_used: bool
    fallback_reason: str | None
    segment_count: int
    used_concat_demuxer: bool
    staged_input_count: int
    diagnostic: dict[str, Any] = field(default_factory=dict)


def _to_us(
    clip: Mapping[str, Any],
    us_keys: Sequence[str],
    sec_keys: Sequence[str],
    default: int = 0,
) -> int:
    for key in us_keys:
        if key in clip and clip[key] is not None:
            return max(0, int(round(float(clip[key]))))
    for key in sec_keys:
        if key in clip and clip[key] is not None:
            return max(0, int(round(float(clip[key]) * 1_000_000.0)))
    return default


def _infer_media_type(path: Path, track_type: str, explicit: str | None) -> str:
    if explicit:
        low = explicit.strip().lower()
        if low in ("video", "image", "audio"):
            return low
    ext = path.suffix.lower()
    if ext in _IMAGE_EXTENSIONS:
        return "image"
    if ext in _AUDIO_EXTENSIONS or track_type == "audio":
        return "audio"
    return "video"


def _probe_media_quick(ffprobe_bin: str, path: Path) -> dict[str, Any]:
    """Quick ffprobe inspection returning duration_us, has_audio, has_video, width, height."""
    if not ffprobe_bin:
        return {"duration_us": 0, "has_audio": False, "has_video": True, "width": 0, "height": 0}
    cmd = [
        ffprobe_bin,
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        str(path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if res.returncode != 0:
        return {"duration_us": 0, "has_audio": False, "has_video": False, "width": 0, "height": 0}
    try:
        data = json.loads(res.stdout or "{}")
    except json.JSONDecodeError:
        return {"duration_us": 0, "has_audio": False, "has_video": False, "width": 0, "height": 0}

    streams = data.get("streams") or []
    fmt = data.get("format") or {}
    has_audio = any(s.get("codec_type") == "audio" for s in streams)
    vstream = next((s for s in streams if s.get("codec_type") == "video"), None)
    has_video = vstream is not None
    width = int(vstream.get("width") or 0) if vstream else 0
    height = int(vstream.get("height") or 0) if vstream else 0

    raw_dur = fmt.get("duration") or (vstream.get("duration") if vstream else None)
    try:
        dur_us = max(0, int(round(float(raw_dur) * 1_000_000.0))) if raw_dur is not None else 0
    except (TypeError, ValueError):
        dur_us = 0

    return {
        "duration_us": dur_us,
        "has_audio": has_audio,
        "has_video": has_video,
        "width": width,
        "height": height,
    }


def _apply_preset_overrides_to_spec(
    spec: Mapping[str, Any] | str,
    preset_cfg: Mapping[str, Any],
) -> Mapping[str, Any] | str:
    """Apply preset `sequenceId`, `fps`, and `inOutRange` overrides before planning."""
    if not preset_cfg:
        return spec
    if isinstance(spec, str):
        try:
            spec_dict = json.loads(spec)
        except json.JSONDecodeError:
            return spec
    elif isinstance(spec, Mapping):
        spec_dict = json.loads(json.dumps(dict(spec)))
    else:
        return spec

    seq_id_override = preset_cfg.get("sequenceId")
    if isinstance(seq_id_override, str) and seq_id_override.strip():
        spec_dict["activeSequenceId"] = seq_id_override.strip()

    fps_override = preset_cfg.get("fps")
    if fps_override is not None:
        try:
            fps_val = int(round(float(fps_override)))
            if fps_val > 0:
                spec_dict["fpsNum"] = fps_val
                spec_dict["fpsDen"] = 1
                if isinstance(spec_dict.get("canvas"), dict):
                    spec_dict["canvas"]["fpsNum"] = fps_val
                    spec_dict["canvas"]["fpsDen"] = 1
                if isinstance(spec_dict.get("sequences"), list):
                    for s in spec_dict["sequences"]:
                        if isinstance(s, dict):
                            s["fps"] = fps_val
                            s["fpsNum"] = fps_val
        except (TypeError, ValueError):
            pass

    in_out = preset_cfg.get("inOutRange")
    if isinstance(in_out, Mapping) and in_out.get("enabled", True):
        try:
            in_us = max(0, int(round(float(in_out.get("inUs", 0)))))
            out_us = max(0, int(round(float(in_out.get("outUs", 0)))))
        except (TypeError, ValueError):
            in_us, out_us = 0, 0
        if out_us > in_us:
            def _clip_tracks(tracks: list[Any]) -> list[Any]:
                new_tracks: list[Any] = []
                for tr in tracks:
                    if not isinstance(tr, dict):
                        continue
                    new_clips: list[Any] = []
                    for c in tr.get("clips") or []:
                        if not isinstance(c, dict):
                            continue
                        c_start = int(c.get("timelineStartUs", c.get("startUs", 0)) or 0)
                        c_dur = int(c.get("durationUs", 0) or 0)
                        c_end = c_start + c_dur
                        ov_start = max(c_start, in_us)
                        ov_end = min(c_end, out_us)
                        if ov_end <= ov_start:
                            continue
                        trim_head = ov_start - c_start
                        c_copy = dict(c)
                        c_copy["timelineStartUs"] = ov_start - in_us
                        c_copy["durationUs"] = ov_end - ov_start
                        src_in = int(c_copy.get("sourceInUs", c_copy.get("inUs", 0)) or 0)
                        c_copy["sourceInUs"] = src_in + trim_head
                        if "sourceOutUs" in c_copy:
                            c_copy["sourceOutUs"] = c_copy["sourceInUs"] + c_copy["durationUs"]
                        new_clips.append(c_copy)
                    tr_copy = dict(tr)
                    tr_copy["clips"] = new_clips
                    new_tracks.append(tr_copy)
                return new_tracks

            if isinstance(spec_dict.get("tracks"), list) and spec_dict["tracks"]:
                spec_dict["tracks"] = _clip_tracks(spec_dict["tracks"])
            elif isinstance(spec_dict.get("sequences"), list):
                active_id = spec_dict.get("activeSequenceId")
                for s in spec_dict["sequences"]:
                    if isinstance(s, dict) and (not active_id or s.get("id") == active_id):
                        if isinstance(s.get("tracks"), list):
                            s["tracks"] = _clip_tracks(s["tracks"])
                        break

    return spec_dict


def parse_project_spec(
    spec: Mapping[str, Any] | str,
    *,
    asset_resolver: Callable[[str], Path | str | None] | None = None,
    ffprobe_bin: str = "",
) -> tuple[dict[str, Any], list[NormalizedClip], list[NormalizedClip]]:
    """Parse and validate a `StudioProjectSpec` (`specRevision: "1.8"`)."""
    if isinstance(spec, str):
        try:
            spec_dict = json.loads(spec)
        except json.JSONDecodeError as exc:
            raise FFmpegCompilerError(f"Invalid project spec JSON: {exc}", error_code="INVALID_SPEC") from exc
    elif isinstance(spec, Mapping):
        spec_dict = dict(spec)
    else:
        raise FFmpegCompilerError("Project spec must be a JSON object", error_code="INVALID_SPEC")

    spec_rev = str(spec_dict.get("specRevision") or SUPPORTED_SPEC_REVISION)
    if spec_rev != SUPPORTED_SPEC_REVISION:
        raise FFmpegCompilerError(
            f"Unsupported specRevision {spec_rev!r}; expected {SUPPORTED_SPEC_REVISION!r}",
            error_code="UNSUPPORTED_SPEC_REVISION",
        )

    # Support both canonical StudioProjectSpec v1.8 (sequences[activeSequenceId]) and flat top-level tracks
    active_seq: Mapping[str, Any] = {}
    raw_sequences = spec_dict.get("sequences")
    if isinstance(raw_sequences, list) and raw_sequences:
        active_seq_id = spec_dict.get("activeSequenceId")
        matched = next(
            (s for s in raw_sequences if isinstance(s, Mapping) and s.get("id") == active_seq_id),
            None,
        )
        if matched is None:
            matched = next((s for s in raw_sequences if isinstance(s, Mapping)), None)
        if matched is not None:
            active_seq = matched

    canvas = spec_dict.get("canvas") if isinstance(spec_dict.get("canvas"), Mapping) else {}
    raw_width = int(canvas.get("width") or active_seq.get("width") or spec_dict.get("width") or 1080)
    raw_height = int(canvas.get("height") or active_seq.get("height") or spec_dict.get("height") or 1920)
    even_w, even_h = ensure_even_dimensions(raw_width, raw_height)

    fps_num = int(
        canvas.get("fpsNum")
        or active_seq.get("fpsNum")
        or active_seq.get("fps")
        or spec_dict.get("fpsNum")
        or spec_dict.get("fps")
        or 30
    )
    fps_den = int(canvas.get("fpsDen") or spec_dict.get("fpsDen") or 1)
    if fps_num <= 0:
        fps_num = 30
    if fps_den <= 0:
        fps_den = 1

    # Asset ID -> Path map from spec.assets if present
    asset_map: dict[str, Path] = {}
    for asset in spec_dict.get("assets") or []:
        if not isinstance(asset, Mapping):
            continue
        aid = str(asset.get("id") or asset.get("assetId") or "").strip()
        apath = asset.get("sourcePath") or asset.get("originalPath") or asset.get("path")
        if aid and apath:
            asset_map[aid] = Path(str(apath))

    video_clips: list[NormalizedClip] = []
    audio_clips: list[NormalizedClip] = []
    cursor_video_us = 0

    raw_tracks = spec_dict.get("tracks") or active_seq.get("tracks") or []
    for t_idx, track in enumerate(raw_tracks):
        if not isinstance(track, Mapping):
            continue
        track_type = str(track.get("type") or track.get("kind") or "video").strip().lower()
        if track_type not in ("video", "audio"):
            continue
        track_muted = bool(track.get("muted", False))
        track_volume = float(track.get("volume", 1.0))

        for c_idx, clip in enumerate(track.get("clips") or []):
            if not isinstance(clip, Mapping):
                continue
            raw_path = clip.get("sourcePath") or clip.get("path") or clip.get("filePath")
            if not raw_path and clip.get("assetId"):
                aid = str(clip["assetId"])
                if aid in asset_map:
                    raw_path = str(asset_map[aid])
                elif asset_resolver is not None:
                    resolved = asset_resolver(aid)
                    if resolved is not None:
                        raw_path = str(resolved)
            if not raw_path:
                raise FFmpegCompilerError(
                    f"Clip {clip.get('id', c_idx)} on track {t_idx} is missing sourcePath/assetId",
                    error_code="MISSING_CLIP_SOURCE",
                )

            src_path = Path(str(raw_path))
            if not src_path.is_file():
                raise FFmpegCompilerError(
                    f"Clip source file not found: {src_path}",
                    error_code="CLIP_SOURCE_NOT_FOUND",
                )

            media_type = _infer_media_type(src_path, track_type, clip.get("mediaType"))
            source_in_us = _to_us(clip, ("sourceInUs", "trimStartUs", "inUs"), ("sourceInSec", "inSec"), 0)
            duration_us = _to_us(clip, ("durationUs",), ("durationSec",), 0)
            source_out_us = _to_us(clip, ("sourceOutUs", "trimEndUs", "outUs"), ("sourceOutSec", "outSec"), 0)

            probe_info: dict[str, Any] | None = None
            if duration_us <= 0:
                if source_out_us > source_in_us:
                    duration_us = source_out_us - source_in_us
                elif media_type == "image":
                    duration_us = 3_000_000
                else:
                    probe_info = _probe_media_quick(ffprobe_bin, src_path)
                    duration_us = max(100_000, int(probe_info["duration_us"]) - source_in_us)

            speed = max(0.1, min(16.0, float(clip.get("speed", 1.0))))
            muted = track_muted or bool(clip.get("muted", False))
            volume = max(0.0, float(clip.get("volume", 1.0)) * track_volume)

            if "hasAudio" in clip and clip["hasAudio"] is not None:
                has_audio: bool | None = bool(clip["hasAudio"])
            elif media_type == "image":
                has_audio = False
            elif media_type == "audio":
                has_audio = True
            else:
                if probe_info is None:
                    probe_info = _probe_media_quick(ffprobe_bin, src_path)
                has_audio = bool(probe_info["has_audio"])

            has_explicit_start = any(
                k in clip and clip[k] is not None
                for k in ("timelineStartUs", "startUs", "timelineStartSec", "startSec")
            )
            if has_explicit_start:
                start_us = _to_us(clip, ("timelineStartUs", "startUs"), ("timelineStartSec", "startSec"), 0)
            elif track_type == "video":
                start_us = cursor_video_us
            else:
                start_us = 0

            raw_color_grade = clip.get("colorGrade") if isinstance(clip.get("colorGrade"), Mapping) else None
            raw_stabilize = clip.get("stabilize") if isinstance(clip.get("stabilize"), Mapping) else None
            raw_restoration = (
                clip.get("restorationSpeed")
                if isinstance(clip.get("restorationSpeed"), Mapping)
                else (clip.get("restoration") if isinstance(clip.get("restoration"), Mapping) else None)
            )
            norm = NormalizedClip(
                clip_id=str(clip.get("id") or f"{track_type}_{t_idx}_{c_idx}"),
                track_type=track_type,
                media_type=media_type,
                source_path=src_path,
                timeline_start_us=start_us,
                duration_us=duration_us,
                source_in_us=source_in_us,
                speed=speed,
                volume=volume,
                muted=muted,
                has_audio=has_audio,
                color_grade=raw_color_grade,
                stabilize=raw_stabilize,
                restoration_speed=raw_restoration,
            )
            if track_type == "video":
                video_clips.append(norm)
                cursor_video_us = max(cursor_video_us, norm.timeline_end_us)
            else:
                audio_clips.append(norm)

    video_clips.sort(key=lambda c: (c.timeline_start_us, c.clip_id))
    audio_clips.sort(key=lambda c: (c.timeline_start_us, c.clip_id))

    canvas_meta = {
        "specRevision": spec_rev,
        "width": even_w,
        "height": even_h,
        "requestedWidth": raw_width,
        "requestedHeight": raw_height,
        "fpsNum": fps_num,
        "fpsDen": fps_den,
    }
    return canvas_meta, video_clips, audio_clips


class SegmentedRenderPlanner:
    """RT-12: Partitions long/complex timelines into independent segments for concat demuxer export.

    Prevents filter_complex explosion and memory exhaustion by bounding each segment by
    `max_segment_duration_us` and `max_clips_per_segment`.
    """

    def __init__(
        self,
        *,
        max_segment_duration_us: int = 60_000_000,
        max_clips_per_segment: int = 12,
    ) -> None:
        self.max_segment_duration_us = max(500_000, int(max_segment_duration_us))
        self.max_clips_per_segment = max(1, int(max_clips_per_segment))

    def plan(
        self,
        spec: Mapping[str, Any] | str,
        *,
        asset_resolver: Callable[[str], Path | str | None] | None = None,
        ffprobe_bin: str = "",
    ) -> RenderPlan:
        meta, video_clips, audio_clips = parse_project_spec(
            spec, asset_resolver=asset_resolver, ffprobe_bin=ffprobe_bin
        )

        if not video_clips and not audio_clips:
            raise FFmpegCompilerError("Project timeline contains no clips to render", error_code="EMPTY_TIMELINE")

        # Video-driven segmentation when video clips exist; otherwise audio-driven
        segments: list[RenderSegment] = []
        if video_clips:
            cur_v: list[NormalizedClip] = []
            cur_start = video_clips[0].timeline_start_us
            cur_dur = 0

            for clip in video_clips:
                would_exceed_clips = len(cur_v) >= self.max_clips_per_segment
                would_exceed_dur = cur_v and (cur_dur + clip.duration_us > self.max_segment_duration_us)
                if would_exceed_clips or would_exceed_dur:
                    seg_end = cur_start + cur_dur
                    seg_audio = self._slice_audio_for_window(audio_clips, cur_start, seg_end)
                    segments.append(
                        RenderSegment(
                            index=len(segments),
                            start_us=cur_start,
                            end_us=seg_end,
                            video_clips=tuple(cur_v),
                            audio_clips=tuple(seg_audio),
                        )
                    )
                    cur_v = [clip]
                    cur_start = seg_end
                    cur_dur = clip.duration_us
                else:
                    cur_v.append(clip)
                    cur_dur += clip.duration_us

            if cur_v:
                seg_end = cur_start + cur_dur
                seg_audio = self._slice_audio_for_window(audio_clips, cur_start, seg_end)
                segments.append(
                    RenderSegment(
                        index=len(segments),
                        start_us=cur_start,
                        end_us=seg_end,
                        video_clips=tuple(cur_v),
                        audio_clips=tuple(seg_audio),
                    )
                )
            total_dur_us = sum(s.duration_us for s in segments)
        else:
            # Audio-only timeline -> single or duration-split black-frame segments
            total_dur_us = max(c.timeline_end_us for c in audio_clips)
            pos = 0
            while pos < total_dur_us:
                end = min(total_dur_us, pos + self.max_segment_duration_us)
                seg_audio = self._slice_audio_for_window(audio_clips, pos, end)
                segments.append(
                    RenderSegment(
                        index=len(segments),
                        start_us=pos,
                        end_us=end,
                        video_clips=(),
                        audio_clips=tuple(seg_audio),
                    )
                )
                pos = end

        return RenderPlan(
            spec_revision=meta["specRevision"],
            width=meta["width"],
            height=meta["height"],
            fps_num=meta["fpsNum"],
            fps_den=meta["fpsDen"],
            total_duration_us=total_dur_us,
            segments=tuple(segments),
        )

    @staticmethod
    def _slice_audio_for_window(
        audio_clips: Sequence[NormalizedClip],
        win_start_us: int,
        win_end_us: int,
    ) -> list[NormalizedClip]:
        sliced: list[NormalizedClip] = []
        for clip in audio_clips:
            if clip.muted:
                continue
            ov_start = max(win_start_us, clip.timeline_start_us)
            ov_end = min(win_end_us, clip.timeline_end_us)
            if ov_end <= ov_start:
                continue
            delta_in = ov_start - clip.timeline_start_us
            sliced.append(
                NormalizedClip(
                    clip_id=clip.clip_id,
                    track_type="audio",
                    media_type="audio",
                    source_path=clip.source_path,
                    timeline_start_us=ov_start - win_start_us,
                    duration_us=ov_end - ov_start,
                    source_in_us=clip.source_in_us + int(round(delta_in * clip.speed)),
                    speed=clip.speed,
                    volume=clip.volume,
                    muted=False,
                    has_audio=True,
                )
            )
        return sliced


# ---------------------------------------------------------------------------
# Base FFmpeg Compiler
# ---------------------------------------------------------------------------


class FFmpegCompiler:
    """Compiles and renders `StudioProjectSpec` (`1.8`) into MP4 with RT-07, RT-12, RT-16, RT-T04."""

    def __init__(
        self,
        *,
        base_dir: str | os.PathLike[str] | None = None,
        max_segment_duration_us: int = 60_000_000,
        max_clips_per_segment: int = 12,
        capabilities: Mapping[str, Any] | None = None,
    ) -> None:
        self.base_dir = Path(base_dir).resolve() if base_dir is not None else None
        self.planner = SegmentedRenderPlanner(
            max_segment_duration_us=max_segment_duration_us,
            max_clips_per_segment=max_clips_per_segment,
        )
        self._capabilities = capabilities

    def build_segment_command(
        self,
        *,
        ffmpeg_bin: str,
        segment: RenderSegment,
        width: int,
        height: int,
        fps_num: int,
        fps_den: int,
        encoder: str,
        output_path: Path,
        staged_paths: Mapping[Path, Path],
        stager: AsciiSafeStaging | None = None,
        crf: int = 20,
        preset: str = "veryfast",
    ) -> list[str]:
        """Build a deterministic FFmpeg command for a single RenderSegment with RT-16 protections."""
        even_w, even_h = ensure_even_dimensions(width, height)
        fps_expr = f"{fps_num}/{fps_den}" if fps_den != 1 else f"{fps_num}"

        inputs: list[str] = []
        filter_parts: list[str] = []
        input_idx = 0

        # 1. Video track clips (or synthetic black video if audio-only)
        if segment.video_clips:
            concat_inputs: list[str] = []
            for idx, clip in enumerate(segment.video_clips):
                src = staged_paths.get(clip.source_path, clip.source_path)
                out_dur_s = max(0.04, clip.duration_us / 1_000_000.0)
                in_s = max(0.0, clip.source_in_us / 1_000_000.0)
                src_dur_s = max(0.04, out_dur_s * clip.speed)

                # Sprint 3 canonical per-clip filter plugins:
                # 1. Stabilization (vidstabtransform) -> 2. Restoration/Speed -> 3. Color Grading (eq/curves/lut3d)
                extra_v_filters: list[str] = []
                extra_a_filters: list[str] = []
                has_custom_setpts = False

                if clip.media_type != "image" and clip.stabilize:
                    stab_expr = build_stabilize_filter(
                        clip.stabilize,
                        staging=stager,
                        base_dir=self.base_dir,
                    )
                    if stab_expr:
                        extra_v_filters.append(stab_expr)

                if clip.media_type != "image" and clip.restoration_speed:
                    rs_cfg = parse_restoration_speed_config(clip.restoration_speed)
                    rs_plan = build_restoration_speed_filters(
                        rs_cfg,
                        source_duration_us=int(round(src_dur_s * 1_000_000.0)),
                    )
                    for vf in rs_plan.video_filters:
                        if vf:
                            extra_v_filters.append(vf)
                            if vf.startswith("setpts="):
                                has_custom_setpts = True
                    for af in rs_plan.audio_filters:
                        if af:
                            extra_a_filters.append(af)

                if clip.color_grade:
                    luts_root = get_studio_root(self.base_dir) / "luts"
                    cg_res = build_color_grade_filters(
                        clip.color_grade,
                        staging=stager,
                        luts_root=luts_root,
                        pad_prefix=f"cg_{idx}",
                    )
                    if cg_res.filters:
                        extra_v_filters.extend(cg_res.filters)

                extra_v_prefix = (",".join(extra_v_filters) + ",") if extra_v_filters else ""

                if clip.media_type == "image":
                    inputs.extend(["-loop", "1", "-t", f"{out_dur_s:.6f}", "-i", str(src)])
                    v_chain = (
                        f"[{input_idx}:v]"
                        f"{extra_v_prefix}"
                        f"scale={even_w}:{even_h}:force_original_aspect_ratio=decrease,"
                        f"pad={even_w}:{even_h}:(ow-iw)/2:(oh-ih)/2:black,"
                        f"scale=trunc(iw/2)*2:trunc(ih/2)*2,"
                        f"setsar=1,fps={fps_expr},format=yuv420p,setpts=PTS-STARTPTS[v{idx}]"
                    )
                else:
                    inputs.extend(["-i", str(src)])
                    if has_custom_setpts:
                        # Always reset PTS to 0 after trim so speed ramp evaluates T from 0.0
                        speed_stage = "setpts=PTS-STARTPTS,"
                    else:
                        speed_expr = (
                            f"(PTS-STARTPTS)/{clip.speed:.6f}"
                            if abs(clip.speed - 1.0) > 1e-4
                            else "PTS-STARTPTS"
                        )
                        speed_stage = f"setpts={speed_expr},"
                    v_chain = (
                        f"[{input_idx}:v]"
                        f"trim=start={in_s:.6f}:duration={src_dur_s:.6f},"
                        f"{speed_stage}"
                        f"{extra_v_prefix}"
                        f"scale={even_w}:{even_h}:force_original_aspect_ratio=decrease,"
                        f"pad={even_w}:{even_h}:(ow-iw)/2:(oh-ih)/2:black,"
                        f"scale=trunc(iw/2)*2:trunc(ih/2)*2,"
                        f"setsar=1,fps={fps_expr},format=yuv420p[v{idx}]"
                    )
                filter_parts.append(v_chain)

                # RT-16: Always produce normalized 48kHz stereo fltp audio (or anullsrc for silent/muted)
                if clip.has_audio and not clip.muted and clip.media_type != "image":
                    if not extra_a_filters and abs(clip.speed - 1.0) > 1e-4:
                        atempo_expr = build_atempo_chain(clip.speed)
                        if atempo_expr:
                            extra_a_filters.append(atempo_expr)
                    extra_a_part = ("," + ",".join(extra_a_filters)) if extra_a_filters else ""
                    vol_part = f",volume={clip.volume:.4f}" if abs(clip.volume - 1.0) > 1e-4 else ""
                    a_chain = (
                        f"[{input_idx}:a]"
                        f"atrim=start={in_s:.6f}:duration={src_dur_s:.6f},"
                        f"asetpts=PTS-STARTPTS{extra_a_part},"
                        f"{CANONICAL_AUDIO_FILTER}{vol_part}[a{idx}]"
                    )
                else:
                    a_chain = (
                        f"anullsrc=r={CANONICAL_AUDIO_SAMPLE_RATE}:cl=stereo,"
                        f"atrim=duration={out_dur_s:.6f},"
                        f"asetpts=PTS-STARTPTS,"
                        f"{CANONICAL_AUDIO_FILTER}[a{idx}]"
                    )
                filter_parts.append(a_chain)
                concat_inputs.append(f"[v{idx}][a{idx}]")
                input_idx += 1

            if len(segment.video_clips) == 1:
                v_base = "[v0]"
                a_base = "[a0]"
            else:
                filter_parts.append(
                    f"{''.join(concat_inputs)}concat=n={len(segment.video_clips)}:v=1:a=1[vbase][abase]"
                )
                v_base = "[vbase]"
                a_base = "[abase]"
        else:
            seg_dur_s = max(0.04, segment.duration_us / 1_000_000.0)
            filter_parts.append(
                f"color=c=black:s={even_w}x{even_h}:r={fps_expr}:d={seg_dur_s:.6f},"
                f"scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p[vbase]"
            )
            filter_parts.append(
                f"anullsrc=r={CANONICAL_AUDIO_SAMPLE_RATE}:cl=stereo,"
                f"atrim=duration={seg_dur_s:.6f},asetpts=PTS-STARTPTS,"
                f"{CANONICAL_AUDIO_FILTER}[abase]"
            )
            v_base = "[vbase]"
            a_base = "[abase]"

        # 2. Extra parallel audio tracks mixed with RT-16 normalization
        if segment.audio_clips:
            mix_labels = [a_base]
            for a_idx, aclip in enumerate(segment.audio_clips):
                src = staged_paths.get(aclip.source_path, aclip.source_path)
                inputs.extend(["-i", str(src)])
                in_s = max(0.0, aclip.source_in_us / 1_000_000.0)
                dur_s = max(0.04, aclip.duration_us / 1_000_000.0)
                delay_ms = max(0, int(round(aclip.timeline_start_us / 1000.0)))

                parts = [
                    f"atrim=start={in_s:.6f}:duration={dur_s:.6f}",
                    "asetpts=PTS-STARTPTS",
                    CANONICAL_AUDIO_FILTER,
                ]
                if abs(aclip.volume - 1.0) > 1e-4:
                    parts.append(f"volume={aclip.volume:.4f}")
                if delay_ms > 0:
                    parts.append(f"adelay={delay_ms}|{delay_ms}")
                filter_parts.append(f"[{input_idx}:a]{','.join(parts)}[aext{a_idx}]")
                mix_labels.append(f"[aext{a_idx}]")
                input_idx += 1

            filter_parts.append(
                f"{''.join(mix_labels)}amix=inputs={len(mix_labels)}:duration=first:"
                f"dropout_transition=0:normalize=0,{CANONICAL_AUDIO_FILTER}[aout]"
            )
            a_final = "[aout]"
        else:
            a_final = a_base

        filter_complex = ";".join(filter_parts)

        cmd: list[str] = [
            ffmpeg_bin,
            "-y",
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            *inputs,
            "-filter_complex",
            filter_complex,
            "-map",
            v_base,
            "-map",
            a_final,
            *_encoder_quality_args(encoder, crf=crf, preset=preset),
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-ar",
            str(CANONICAL_AUDIO_SAMPLE_RATE),
            "-ac",
            str(CANONICAL_AUDIO_CHANNELS),
            "-b:a",
            "192k",
            "-video_track_timescale",
            "90000",
            "-movflags",
            "+faststart",
            str(output_path),
        ]
        return cmd

    def _run_ffmpeg_cmd(
        self,
        cmd: list[str],
        *,
        cwd: Path,
        env: Mapping[str, str],
        job_runner: StudioJobRunner | None = None,
        job_id: str | None = None,
    ) -> tuple[int, str]:
        if job_runner is not None and job_id is not None:
            proc = job_runner.start_subprocess(
                job_id,
                cmd,
                cwd=cwd,
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
            )
            _, stderr_bytes = proc.communicate()
            stderr_text = (stderr_bytes or b"").decode("utf-8", errors="replace")
            return int(proc.returncode or 0), stderr_text

        res = subprocess.run(
            cmd,
            cwd=str(cwd),
            env=dict(env),
            capture_output=True,
            text=True,
            check=False,
        )
        return int(res.returncode), res.stderr or ""

    def render_project(
        self,
        spec: Mapping[str, Any] | str,
        output_path: str | os.PathLike[str],
        *,
        preset: Mapping[str, Any] | None = None,
        asset_resolver: Callable[[str], Path | str | None] | None = None,
        job_runner: StudioJobRunner | None = None,
        job_id: str | None = None,
        on_progress: Callable[[float, str, dict[str, Any]], None] | None = None,
    ) -> RenderResult:
        """Compile and render `spec` (`specRevision: "1.8"`) to `output_path`."""
        ffmpeg_bin, ffprobe_bin = resolve_compiler_binaries(base_dir=self.base_dir)
        preset_cfg = dict(preset or {})

        # Allow per-render override of segment limits
        planner = self.planner
        if "maxSegmentDurationUs" in preset_cfg or "maxClipsPerSegment" in preset_cfg:
            planner = SegmentedRenderPlanner(
                max_segment_duration_us=int(
                    preset_cfg.get("maxSegmentDurationUs", self.planner.max_segment_duration_us)
                ),
                max_clips_per_segment=int(
                    preset_cfg.get("maxClipsPerSegment", self.planner.max_clips_per_segment)
                ),
            )

        effective_spec = _apply_preset_overrides_to_spec(spec, preset_cfg)
        plan = planner.plan(effective_spec, asset_resolver=asset_resolver, ffprobe_bin=ffprobe_bin)

        # Apply optional output dimension override from preset while keeping RT-16 even enforcement
        out_w = int(preset_cfg.get("width") or plan.width)
        out_h = int(preset_cfg.get("height") or plan.height)
        even_w, even_h = ensure_even_dimensions(out_w, out_h)

        codec = str(preset_cfg.get("codec") or "h264")
        prefer_hw = bool(preset_cfg.get("preferHardware", True))
        requested_enc = preset_cfg.get("encoder")
        crf = int(preset_cfg.get("crf", 20))
        enc_preset = str(preset_cfg.get("preset") or "veryfast")

        enc_choice = select_video_encoder(
            codec=codec,
            base_dir=self.base_dir,
            capabilities=self._capabilities,
            prefer_hardware=prefer_hw,
            requested_encoder=str(requested_enc) if requested_enc else None,
        )
        encoder_used = enc_choice["encoder"]
        fallback_used = bool(enc_choice["fallbackUsed"])
        fallback_reason: str | None = enc_choice["reason"] if fallback_used else None

        run_id = job_id or f"rnd_{uuid.uuid4().hex[:12]}"
        job_tmp_dir = get_studio_temp_dir(base_dir=self.base_dir, job_id=run_id)
        isolated_env = build_isolated_subprocess_env(base_dir=self.base_dir, job_id=run_id)

        final_output = Path(output_path).resolve()
        final_output.parent.mkdir(parents=True, exist_ok=True)
        staged_output = job_tmp_dir / f"out_{uuid.uuid4().hex[:10]}.mp4"

        def _emit(prog: float, stage: str, meta: dict[str, Any] | None = None) -> None:
            if on_progress is not None:
                on_progress(prog, stage, meta or {})

        _emit(0.05, "preparing", {"segments": len(plan.segments), "encoder": encoder_used})

        staged_map: dict[Path, Path] = {}
        staged_count = 0

        with WindowsWakeLock():
            with AsciiSafeStaging(stage_dir=job_tmp_dir / "stage", auto_cleanup=True) as stager:
                # Stage all unique clip sources (RT-T04: Unicode/emoji/hostile path resilience)
                all_clips = [
                    c
                    for seg in plan.segments
                    for c in (*seg.video_clips, *seg.audio_clips)
                ]
                for clip in all_clips:
                    if clip.source_path not in staged_map:
                        if needs_staging(clip.source_path):
                            staged = stager.stage_file(clip.source_path, force=True)
                            staged_map[clip.source_path] = staged
                            staged_count += 1
                        else:
                            staged_map[clip.source_path] = clip.source_path

                segment_files: list[Path] = []
                total_segs = len(plan.segments)

                for seg in plan.segments:
                    seg_out = (
                        staged_output
                        if total_segs == 1
                        else job_tmp_dir / f"seg_{seg.index:04d}.mp4"
                    )
                    seg_prog = 0.1 + (0.75 * (seg.index / max(1, total_segs)))
                    _emit(
                        seg_prog,
                        "rendering",
                        {"segmentIndex": seg.index, "segmentCount": total_segs, "encoder": encoder_used},
                    )

                    cmd = self.build_segment_command(
                        ffmpeg_bin=ffmpeg_bin,
                        segment=seg,
                        width=even_w,
                        height=even_h,
                        fps_num=plan.fps_num,
                        fps_den=plan.fps_den,
                        encoder=encoder_used,
                        output_path=seg_out,
                        staged_paths=staged_map,
                        stager=stager,
                        crf=crf,
                        preset=enc_preset,
                    )
                    rc, stderr = self._run_ffmpeg_cmd(
                        cmd, cwd=job_tmp_dir, env=isolated_env, job_runner=job_runner, job_id=job_id
                    )

                    # Deterministic fallback to libx264 if HW encoder fails at runtime
                    if rc != 0 and encoder_used in HW_ENCODERS:
                        logger.warning(
                            "HW encoder %s failed on segment %d (rc=%d); falling back to libx264",
                            encoder_used,
                            seg.index,
                            rc,
                        )
                        fallback_used = True
                        fallback_reason = f"hw_runtime_fallback:{encoder_used}"
                        encoder_used = "libx264"
                        cmd = self.build_segment_command(
                            ffmpeg_bin=ffmpeg_bin,
                            segment=seg,
                            width=even_w,
                            height=even_h,
                            fps_num=plan.fps_num,
                            fps_den=plan.fps_den,
                            encoder=encoder_used,
                            output_path=seg_out,
                            staged_paths=staged_map,
                            stager=stager,
                            crf=crf,
                            preset=enc_preset,
                        )
                        rc, stderr = self._run_ffmpeg_cmd(
                            cmd, cwd=job_tmp_dir, env=isolated_env, job_runner=job_runner, job_id=job_id
                        )

                    if rc != 0:
                        raise FFmpegCompilerError(
                            f"FFmpeg render failed on segment {seg.index} (rc={rc}): {stderr.strip()[:400]}",
                            error_code="FFMPEG_RENDER_FAILED",
                            stderr=stderr,
                        )
                    segment_files.append(seg_out)

                used_concat = False
                if total_segs > 1:
                    used_concat = True
                    _emit(0.90, "finalizing", {"concatSegments": total_segs})
                    concat_list_path = job_tmp_dir / "concat_list.txt"
                    lines = [f"file '{p.resolve().as_posix()}'" for p in segment_files]
                    concat_list_path.write_text("\n".join(lines) + "\n", encoding="ascii")

                    concat_cmd = [
                        ffmpeg_bin,
                        "-y",
                        "-nostdin",
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-f",
                        "concat",
                        "-safe",
                        "0",
                        "-i",
                        str(concat_list_path),
                        "-c",
                        "copy",
                        "-movflags",
                        "+faststart",
                        str(staged_output),
                    ]
                    rc, stderr = self._run_ffmpeg_cmd(
                        concat_cmd, cwd=job_tmp_dir, env=isolated_env, job_runner=job_runner, job_id=job_id
                    )
                    if rc != 0:
                        raise FFmpegCompilerError(
                            f"FFmpeg concat demuxer failed (rc={rc}): {stderr.strip()[:400]}",
                            error_code="FFMPEG_CONCAT_FAILED",
                            stderr=stderr,
                        )

                if not staged_output.is_file():
                    raise FFmpegCompilerError("Rendered output file was not created", error_code="OUTPUT_MISSING")

                atomic_replace_win32(staged_output, final_output)

        # Clean up temporary segment artifacts
        try:
            shutil.rmtree(job_tmp_dir, ignore_errors=True)
        except OSError:
            pass

        probe_out = _probe_media_quick(ffprobe_bin, final_output)
        out_size = final_output.stat().st_size
        out_dur_sec = round(probe_out["duration_us"] / 1_000_000.0, 4)
        out_width = probe_out["width"] or even_w
        out_height = probe_out["height"] or even_h

        _emit(1.0, "completed", {"outputPath": str(final_output), "outputSizeBytes": out_size})

        return RenderResult(
            output_path=final_output,
            output_size_bytes=out_size,
            width=out_width,
            height=out_height,
            duration_sec=out_dur_sec,
            encoder_used=encoder_used,
            fallback_used=fallback_used,
            fallback_reason=fallback_reason,
            segment_count=len(plan.segments),
            used_concat_demuxer=used_concat,
            staged_input_count=staged_count,
            diagnostic={
                "specRevision": plan.spec_revision,
                "encoderUsed": encoder_used,
                "fallbackUsed": fallback_used,
                "fallbackReason": fallback_reason,
                "segmentCount": len(plan.segments),
                "usedConcatDemuxer": used_concat,
                "stagedInputCount": staged_count,
                "outputWidth": out_width,
                "outputHeight": out_height,
                "durationSec": out_dur_sec,
            },
        )
