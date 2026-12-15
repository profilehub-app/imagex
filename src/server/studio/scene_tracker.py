"""Scene Detection (scdet), 2-Pass Vidstab Stabilization, and Motion/Camera Tracking for IMAGEX Studio.

Implements Sprint 3 — Workstream 2 (F2):
1. Scene Split (`scdet`): FFmpeg `scdet` scene cut detection with deterministic parser
   (`lavfi.scd.time` / `pts_time` / `scd_time` fallback) producing `sceneCutsUs` and `scenes`.
2. 2-Pass Stabilization (`vidstabdetect` + `vidstabtransform`):
   - Pass 1 writes transform vectors to `data/studio/cache/stabilize/<stab_id>.trf`.
   - Pass 2 applies `vidstabtransform` and generates `data/studio/cache/stabilize/<stab_id>_preview.mp4`.
   - Strict `RT-T04` compliance: uses `AsciiSafeStaging` and `escape_ffmpeg_filter_path` for both
     source media and `.trf` files so Unicode, accents, emojis, spaces, quotes, brackets, and
     Windows `MAX_PATH` paths never break libavfilter.
3. Motion / Camera Tracking:
   - Point, region, and 4-point planar tracking over decoded frames using OpenCV (`cv2`) when
     available with a pure-NumPy FFT phase-correlation + NCC fallback (zero `torch`/`scipy`/`numba`).
   - Trajectories are smoothed with `OneEuroFilter2D` / `OneEuroFilterPlanar4Point` and returned
     as normalized `[0..1]` keyframes ready to anchor overlays, text, and stickers on the timeline.
"""
from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
from typing import Any, Literal
import uuid

import numpy as np

from src.server.studio import codec_probe
from src.server.studio.fs_utils import (
    atomic_replace_win32,
    build_isolated_subprocess_env,
    get_studio_root,
    safe_resolve_under,
)
from src.server.studio.one_euro_filter import (
    OneEuroFilter2D,
    OneEuroFilterPlanar4Point,
    Point2D,
)
from src.server.studio.staging_utils import (
    AsciiSafeStaging,
    escape_ffmpeg_filter_path,
)

# Must match auth_allowlist.py #04: ^/api/studio/ai/stabilize/(?:stab_)?[a-f0-9]{12,64}/preview$
STAB_ID_RE = re.compile(r"^(?:stab_)?[a-f0-9]{12,64}$")
TRACK_ID_RE = re.compile(r"^trk_[a-f0-9]{12,32}$")

_SCD_TIME_RE = re.compile(r"lavfi\.scd\.time\s*[:=]\s*([0-9]+(?:\.[0-9]+)?)")
_SCD_SCORE_RE = re.compile(r"lavfi\.scd\.score\s*[:=]\s*([0-9]+(?:\.[0-9]+)?)")
_PTS_TIME_RE = re.compile(r"pts_time\s*[:=]\s*([0-9]+(?:\.[0-9]+)?)")
_DURATION_RE = re.compile(r"Duration:\s*(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)")

CropMode = Literal["keep", "black"]
TrackMode = Literal["point", "region", "planar"]


class SceneTrackerError(RuntimeError):
    """Structured error raised by scene detection, stabilization, or motion tracking."""


def generate_stab_id() -> str:
    """Generate a canonical stabilization ID (`stab_<hex16>`) matching auth_allowlist.py #04."""
    return f"stab_{uuid.uuid4().hex[:16]}"


def generate_track_id() -> str:
    """Generate a canonical motion track ID (`trk_<hex16>`)."""
    return f"trk_{uuid.uuid4().hex[:16]}"


def validate_stab_id(stab_id: str) -> str:
    """Validate `stab_id` against the strict allowlist regex and return it unchanged."""
    if not isinstance(stab_id, str) or not STAB_ID_RE.fullmatch(stab_id):
        raise ValueError(f"Invalid stabilization id: {stab_id!r}")
    return stab_id


def get_stabilize_cache_dir(base_dir: str | os.PathLike[str] | None = None) -> Path:
    """Return and ensure `data/studio/cache/stabilize`."""
    target = (get_studio_root(base_dir) / "cache" / "stabilize").resolve()
    target.mkdir(parents=True, exist_ok=True)
    return target


def resolve_stabilize_paths(
    stab_id: str,
    *,
    base_dir: str | os.PathLike[str] | None = None,
) -> tuple[Path, Path]:
    """Return `(trf_path, preview_path)` strictly inside `data/studio/cache/stabilize`."""
    valid_id = validate_stab_id(stab_id)
    cache_dir = get_stabilize_cache_dir(base_dir=base_dir)
    trf_path = safe_resolve_under(cache_dir, f"{valid_id}.trf")
    preview_path = safe_resolve_under(cache_dir, f"{valid_id}_preview.mp4")
    return trf_path, preview_path


def _resolve_ffmpeg_bin(
    *,
    base_dir: str | os.PathLike[str] | None = None,
    ffmpeg_bin: str | os.PathLike[str] | None = None,
) -> str:
    if ffmpeg_bin:
        return str(ffmpeg_bin)
    resolved = codec_probe.resolve_ffmpeg_binaries(base_dir=base_dir)
    if resolved.ffmpeg_path:
        return str(resolved.ffmpeg_path)
    which = shutil.which("ffmpeg")
    if which:
        return which
    raise SceneTrackerError("FFmpeg binary not found in Studio runtime or system PATH.")


def _parse_duration_us_from_ffmpeg_stderr(stderr_text: str) -> int:
    match = _DURATION_RE.search(stderr_text or "")
    if not match:
        return 0
    hours = int(match.group(1))
    minutes = int(match.group(2))
    seconds = float(match.group(3))
    total_s = hours * 3600.0 + minutes * 60.0 + seconds
    return max(0, int(round(total_s * 1_000_000)))


# ---------------------------------------------------------------------------
# 1. Scene Detection (`scdet`)
# ---------------------------------------------------------------------------


@dataclass(frozen=True, slots=True)
class SceneSegment:
    """A contiguous scene interval delimited by detected cuts."""

    index: int
    start_us: int
    end_us: int
    score: float | None = None

    @property
    def duration_us(self) -> int:
        return max(0, self.end_us - self.start_us)

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "index": self.index,
            "startUs": self.start_us,
            "endUs": self.end_us,
            "durationUs": self.duration_us,
        }
        if self.score is not None:
            payload["score"] = round(self.score, 4)
        return payload


@dataclass(slots=True)
class SceneDetectResult:
    """Output of `detect_scenes`."""

    cuts_us: list[int]
    scenes: list[SceneSegment]
    threshold: float
    duration_us: int
    raw_cut_count: int = 0

    def to_dict(self) -> dict[str, Any]:
        return {
            "cutsUs": list(self.cuts_us),
            "sceneCutsUs": list(self.cuts_us),
            "scenes": [seg.to_dict() for seg in self.scenes],
            "threshold": self.threshold,
            "durationUs": self.duration_us,
            "rawCutCount": self.raw_cut_count,
        }


def parse_scdet_output(
    log_text: str,
    *,
    min_scene_duration_us: int = 0,
    score_threshold: float | None = None,
) -> list[tuple[int, float | None]]:
    """Deterministically parse FFmpeg `scdet` / `metadata=mode=print` / `showinfo` output.

    Supports:
    - Direct `scdet` filter logs: `[scdet @ ...] lavfi.scd.score: 42.100, lavfi.scd.time: 1.500`
    - `metadata=mode=print` blocks: `frame:45 pts:45000 pts_time:1.5` followed by
      `lavfi.scd.score=42.1` and/or `lavfi.scd.time=1.5`
    - Fallback `pts_time:1.5` lines when `lavfi.scd.time` is absent.

    Returns a sorted list of `(cut_us, score)` tuples deduplicated by `min_scene_duration_us`.
    """
    candidates: list[tuple[int, float | None]] = []
    pending_pts_us: int | None = None
    pending_score: float | None = None

    for raw_line in (log_text or "").splitlines():
        line = raw_line.strip()
        if not line:
            continue

        time_match = _SCD_TIME_RE.search(line)
        score_match = _SCD_SCORE_RE.search(line)
        pts_match = _PTS_TIME_RE.search(line)

        if score_match:
            try:
                pending_score = float(score_match.group(1))
            except ValueError:
                pending_score = None

        if time_match:
            try:
                t_sec = float(time_match.group(1))
            except ValueError:
                continue
            cut_us = int(round(t_sec * 1_000_000))
            if cut_us > 0:
                candidates.append((cut_us, pending_score))
            pending_pts_us = None
            pending_score = None
            continue

        if pts_match:
            try:
                t_sec = float(pts_match.group(1))
                pts_us = int(round(t_sec * 1_000_000))
            except ValueError:
                pts_us = None
            if pts_us is not None and pts_us > 0:
                # If this line also carries a score or explicitly mentions scdet/showinfo, record now
                if score_match or "scdet" in line.lower() or "showinfo" in line.lower():
                    candidates.append((pts_us, pending_score))
                    pending_pts_us = None
                    pending_score = None
                else:
                    pending_pts_us = pts_us
            continue

        # Metadata line with only lavfi.scd.score after a frame header with pts_time
        if score_match and pending_pts_us is not None:
            if score_threshold is None or (pending_score is not None and pending_score >= score_threshold):
                candidates.append((pending_pts_us, pending_score))
            pending_pts_us = None
            pending_score = None

    if score_threshold is not None:
        candidates = [
            (ts, sc) for ts, sc in candidates if sc is None or sc >= score_threshold
        ]

    candidates.sort(key=lambda item: item[0])
    min_gap = max(0, int(min_scene_duration_us))
    filtered: list[tuple[int, float | None]] = []
    last_ts = 0
    for ts, sc in candidates:
        if ts <= 0:
            continue
        if filtered and ts == filtered[-1][0]:
            # Keep highest score if duplicate timestamp
            prev_ts, prev_sc = filtered[-1]
            if sc is not None and (prev_sc is None or sc > prev_sc):
                filtered[-1] = (prev_ts, sc)
            continue
        if min_gap > 0 and (ts - last_ts) < min_gap:
            continue
        filtered.append((ts, sc))
        last_ts = ts

    return filtered


def build_scene_segments(
    cuts: Sequence[tuple[int, float | None]],
    duration_us: int,
) -> list[SceneSegment]:
    """Build contiguous `SceneSegment` intervals from sorted cut timestamps."""
    total_us = max(0, int(duration_us))
    valid_cuts = [(ts, sc) for ts, sc in cuts if ts > 0 and (total_us == 0 or ts < total_us)]

    if not valid_cuts:
        if total_us > 0:
            return [SceneSegment(index=0, start_us=0, end_us=total_us, score=None)]
        return []

    segments: list[SceneSegment] = []
    prev_start = 0
    for idx, (cut_ts, score) in enumerate(valid_cuts):
        segments.append(SceneSegment(index=idx, start_us=prev_start, end_us=cut_ts, score=score))
        prev_start = cut_ts

    tail_end = total_us if total_us > prev_start else prev_start
    if tail_end > prev_start:
        segments.append(SceneSegment(index=len(segments), start_us=prev_start, end_us=tail_end, score=None))
    return segments


def detect_scenes(
    media_path: str | os.PathLike[str],
    *,
    threshold: float = 10.0,
    min_scene_duration_us: int = 250_000,
    max_duration_s: float | None = None,
    base_dir: str | os.PathLike[str] | None = None,
    ffmpeg_bin: str | os.PathLike[str] | None = None,
    timeout_s: float = 180.0,
) -> SceneDetectResult:
    """Run FFmpeg `scdet` scene detection over `media_path` using `AsciiSafeStaging`."""
    src = Path(media_path)
    if not src.exists() or not src.is_file():
        raise FileNotFoundError(f"Media file not found for scene detection: {src}")

    thresh = float(threshold)
    if not math.isfinite(thresh) or thresh < 0.0 or thresh > 100.0:
        raise ValueError(f"threshold must be in [0, 100], got {threshold!r}")

    ffbin = _resolve_ffmpeg_bin(base_dir=base_dir, ffmpeg_bin=ffmpeg_bin)
    env = build_isolated_subprocess_env(base_dir=base_dir, job_id="scdet")

    with AsciiSafeStaging(base_dir=base_dir) as staging:
        staged_input = staging.stage_file(src, force=True)
        cmd: list[str] = [
            ffbin,
            "-hide_banner",
            "-nostats",
            "-i",
            str(staged_input),
        ]
        if max_duration_s is not None and max_duration_s > 0:
            cmd.extend(["-t", f"{float(max_duration_s):.3f}"])
        cmd.extend(
            [
                "-vf",
                f"scdet=threshold={thresh:.2f}:sc_pass=0",
                "-an",
                "-f",
                "null",
                "-",
            ]
        )
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=env,
            timeout=timeout_s,
            check=False,
        )

    combined_log = f"{proc.stdout}\n{proc.stderr}"
    if proc.returncode != 0:
        raise SceneTrackerError(
            f"FFmpeg scdet failed (exit={proc.returncode}): {proc.stderr.strip()[-400:]}"
        )

    duration_us = _parse_duration_us_from_ffmpeg_stderr(proc.stderr)
    raw_cuts = parse_scdet_output(combined_log, min_scene_duration_us=0)
    filtered_cuts = parse_scdet_output(
        combined_log,
        min_scene_duration_us=min_scene_duration_us,
    )
    if duration_us > 0:
        filtered_cuts = [(ts, sc) for ts, sc in filtered_cuts if ts < duration_us]
    cuts_us = [ts for ts, _ in filtered_cuts]
    scenes = build_scene_segments(filtered_cuts, duration_us)

    return SceneDetectResult(
        cuts_us=cuts_us,
        scenes=scenes,
        threshold=thresh,
        duration_us=duration_us,
        raw_cut_count=len(raw_cuts),
    )


# ---------------------------------------------------------------------------
# 2. Vidstab 2-Pass Stabilization (`vidstabdetect` + `vidstabtransform`)
# ---------------------------------------------------------------------------


@dataclass(slots=True)
class StabilizeOptions:
    """Configuration for 2-pass `vidstabdetect` + `vidstabtransform` stabilization."""

    shakiness: int = 5
    accuracy: int = 15
    stepsize: int = 6
    smoothing: int = 10
    zoom: float = 0.0
    optzoom: int = 1
    crop: CropMode = "keep"
    tripod: bool = False
    unsharp: bool = True
    preview_max_height: int = 720

    def __post_init__(self) -> None:
        self.shakiness = max(1, min(10, int(self.shakiness)))
        self.accuracy = max(1, min(15, int(self.accuracy)))
        self.stepsize = max(1, min(32, int(self.stepsize)))
        self.smoothing = max(0, min(60, int(self.smoothing)))
        self.zoom = max(-50.0, min(50.0, float(self.zoom)))
        self.optzoom = max(0, min(2, int(self.optzoom)))
        crop_norm = str(self.crop).strip().lower()
        if crop_norm not in ("keep", "black"):
            raise ValueError(f"crop must be 'keep' or 'black', got {self.crop!r}")
        self.crop = crop_norm  # type: ignore[assignment]
        self.tripod = bool(self.tripod)
        self.unsharp = bool(self.unsharp)
        self.preview_max_height = max(180, min(2160, int(self.preview_max_height)))

    def to_dict(self) -> dict[str, Any]:
        return {
            "shakiness": self.shakiness,
            "accuracy": self.accuracy,
            "stepsize": self.stepsize,
            "smoothing": self.smoothing,
            "zoom": self.zoom,
            "optzoom": self.optzoom,
            "crop": self.crop,
            "tripod": self.tripod,
            "unsharp": self.unsharp,
            "previewMaxHeight": self.preview_max_height,
        }


@dataclass(slots=True)
class StabilizeResult:
    """Output of 2-pass video stabilization."""

    stab_id: str
    trf_path: Path
    preview_path: Path | None
    preview_url: str
    options: StabilizeOptions
    filter_expr: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "stabId": self.stab_id,
            "trfPath": str(self.trf_path),
            "previewPath": str(self.preview_path) if self.preview_path else None,
            "previewUrl": self.preview_url,
            "filterExpr": self.filter_expr,
            "options": self.options.to_dict(),
        }


def _build_vidstabdetect_expr(trf_path: Path, options: StabilizeOptions) -> str:
    escaped_trf = escape_ffmpeg_filter_path(trf_path)
    tripod_int = 1 if options.tripod else 0
    return (
        f"vidstabdetect=result={escaped_trf}"
        f":shakiness={options.shakiness}"
        f":accuracy={options.accuracy}"
        f":stepsize={options.stepsize}"
        f":tripod={tripod_int}"
    )


def _build_vidstabtransform_expr(trf_path: Path, options: StabilizeOptions) -> str:
    escaped_trf = escape_ffmpeg_filter_path(trf_path)
    tripod_int = 1 if options.tripod else 0
    expr = (
        f"vidstabtransform=input={escaped_trf}"
        f":smoothing={options.smoothing}"
        f":zoom={options.zoom:g}"
        f":optzoom={options.optzoom}"
        f":crop={options.crop}"
        f":tripod={tripod_int}"
    )
    if options.unsharp:
        expr = f"{expr},unsharp=5:5:0.80:3:3:0.40"
    return expr


def stabilize_video_two_pass(
    media_path: str | os.PathLike[str],
    *,
    options: StabilizeOptions | None = None,
    stab_id: str | None = None,
    base_dir: str | os.PathLike[str] | None = None,
    ffmpeg_bin: str | os.PathLike[str] | None = None,
    generate_preview: bool = True,
    timeout_s: float = 300.0,
) -> StabilizeResult:
    """Execute 2-pass `vidstabdetect` + `vidstabtransform` with strict `RT-T04` staging.

    - Pass 1 analyzes camera motion and saves `<stab_id>.trf` under `data/studio/cache/stabilize/`.
    - Pass 2 transforms the video and writes `<stab_id>_preview.mp4` (`+faststart`, `yuv420p`)
      for Range 206 streaming preview.
    """
    src = Path(media_path)
    if not src.exists() or not src.is_file():
        raise FileNotFoundError(f"Media file not found for stabilization: {src}")

    opts = options if options is not None else StabilizeOptions()
    resolved_id = validate_stab_id(stab_id) if stab_id is not None else generate_stab_id()
    trf_final_path, preview_final_path = resolve_stabilize_paths(resolved_id, base_dir=base_dir)

    ffbin = _resolve_ffmpeg_bin(base_dir=base_dir, ffmpeg_bin=ffmpeg_bin)
    env = build_isolated_subprocess_env(base_dir=base_dir, job_id=resolved_id)

    with AsciiSafeStaging(base_dir=base_dir) as staging:
        staged_input = staging.stage_file(src, force=True)

        # Pass 1: write `.trf` into the ASCII-safe stage directory first, then atomically install
        tmp_trf = staging.stage_dir / f"{resolved_id}_{uuid.uuid4().hex[:8]}.trf"
        detect_expr = _build_vidstabdetect_expr(tmp_trf, opts)

        pass1_cmd = [
            ffbin,
            "-hide_banner",
            "-y",
            "-i",
            str(staged_input),
            "-vf",
            detect_expr,
            "-an",
            "-f",
            "null",
            "-",
        ]
        p1 = subprocess.run(
            pass1_cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=env,
            timeout=timeout_s,
            check=False,
        )
        if p1.returncode != 0 or not tmp_trf.exists() or tmp_trf.stat().st_size == 0:
            tmp_trf.unlink(missing_ok=True)
            raise SceneTrackerError(
                f"vidstabdetect Pass 1 failed (exit={p1.returncode}): {p1.stderr.strip()[-400:]}"
            )

        atomic_replace_win32(tmp_trf, trf_final_path)

        # Stage final `.trf` back into ASCII-safe stage dir for Pass 2 (RT-T04 double guarantee)
        staged_trf = staging.stage_file(trf_final_path, force=True)
        transform_expr = _build_vidstabtransform_expr(staged_trf, opts)
        canonical_filter_expr = _build_vidstabtransform_expr(trf_final_path, opts)

        preview_out: Path | None = None
        if generate_preview:
            tmp_preview = staging.stage_dir / f"{resolved_id}_{uuid.uuid4().hex[:8]}_preview.mp4"
            vf_preview = (
                f"{transform_expr},"
                f"scale=-2:'min({opts.preview_max_height},ih)'"
            )
            pass2_cmd = [
                ffbin,
                "-hide_banner",
                "-y",
                "-i",
                str(staged_input),
                "-vf",
                vf_preview,
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-crf",
                "23",
                "-pix_fmt",
                "yuv420p",
                "-movflags",
                "+faststart",
                "-c:a",
                "aac",
                "-b:a",
                "128k",
                str(tmp_preview),
            ]
            p2 = subprocess.run(
                pass2_cmd,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                env=env,
                timeout=timeout_s,
                check=False,
            )
            if p2.returncode != 0 or not tmp_preview.exists() or tmp_preview.stat().st_size == 0:
                tmp_preview.unlink(missing_ok=True)
                raise SceneTrackerError(
                    f"vidstabtransform Pass 2 failed (exit={p2.returncode}): {p2.stderr.strip()[-400:]}"
                )

            atomic_replace_win32(tmp_preview, preview_final_path)
            preview_out = preview_final_path

    return StabilizeResult(
        stab_id=resolved_id,
        trf_path=trf_final_path,
        preview_path=preview_out,
        preview_url=f"/api/studio/ai/stabilize/{resolved_id}/preview",
        options=opts,
        filter_expr=canonical_filter_expr,
    )


# ---------------------------------------------------------------------------
# 3. Motion / Camera Tracking (OpenCV + Pure-NumPy Fallback + 1-Euro Filter)
# ---------------------------------------------------------------------------


@dataclass(slots=True)
class TrackKeyframe:
    """Normalized `[0..1]` motion tracking keyframe ready for timeline overlay anchoring."""

    time_us: int
    x: float
    y: float
    width: float
    height: float
    rotation_deg: float = 0.0
    scale: float = 1.0
    confidence: float = 1.0
    corners: list[list[float]] | None = None

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "timeUs": self.time_us,
            "x": round(self.x, 6),
            "y": round(self.y, 6),
            "width": round(self.width, 6),
            "height": round(self.height, 6),
            "rotationDeg": round(self.rotation_deg, 4),
            "scale": round(self.scale, 6),
            "confidence": round(self.confidence, 4),
        }
        if self.corners is not None:
            payload["corners"] = [[round(pt[0], 6), round(pt[1], 6)] for pt in self.corners]
        return payload


@dataclass(slots=True)
class MotionTrackResult:
    """Output of motion/camera tracking."""

    track_id: str
    mode: TrackMode
    keyframes: list[TrackKeyframe]
    backend: str
    fps: float
    frame_count: int
    one_euro: dict[str, float] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "trackId": self.track_id,
            "mode": self.mode,
            "backend": self.backend,
            "fps": round(self.fps, 4),
            "frameCount": self.frame_count,
            "oneEuro": dict(self.one_euro),
            "keyframes": [kf.to_dict() for kf in self.keyframes],
        }


def _to_gray_float32(frame: np.ndarray) -> np.ndarray:
    arr = np.asarray(frame)
    if arr.ndim == 2:
        gray = arr.astype(np.float32, copy=False)
    elif arr.ndim == 3 and arr.shape[2] >= 3:
        # Standard Rec.709 luminance approximation
        gray = (
            0.2126 * arr[:, :, 0].astype(np.float32)
            + 0.7152 * arr[:, :, 1].astype(np.float32)
            + 0.0722 * arr[:, :, 2].astype(np.float32)
        )
    else:
        raise ValueError(f"Unsupported frame shape for tracking: {arr.shape}")
    return gray


def _clamp01(val: float) -> float:
    return 0.0 if val < 0.0 else (1.0 if val > 1.0 else val)


def _normalize_init_box(
    init_box: Sequence[float],
) -> tuple[float, float, float, float]:
    if len(init_box) != 4:
        raise ValueError(f"init_box must have 4 floats (x, y, w, h), got {len(init_box)}")
    bx, by, bw, bh = (float(init_box[0]), float(init_box[1]), float(init_box[2]), float(init_box[3]))
    bw = max(0.02, min(1.0, bw))
    bh = max(0.02, min(1.0, bh))
    bx = max(0.0, min(1.0 - bw, bx))
    by = max(0.0, min(1.0 - bh, by))
    return bx, by, bw, bh


def _extract_patch(gray: np.ndarray, cx: float, cy: float, half_w: int, half_h: int) -> np.ndarray:
    h, w = gray.shape
    x0 = int(round(cx)) - half_w
    y0 = int(round(cy)) - half_h
    x1 = x0 + 2 * half_w
    y1 = y0 + 2 * half_h

    pad_left = max(0, -x0)
    pad_top = max(0, -y0)
    pad_right = max(0, x1 - w)
    pad_bottom = max(0, y1 - h)

    sx0 = max(0, x0)
    sy0 = max(0, y0)
    sx1 = min(w, x1)
    sy1 = min(h, y1)

    patch = gray[sy0:sy1, sx0:sx1]
    if pad_left or pad_top or pad_right or pad_bottom:
        patch = np.pad(
            patch,
            ((pad_top, pad_bottom), (pad_left, pad_right)),
            mode="edge",
        )
    return patch


def _phase_correlation_shift(prev_patch: np.ndarray, curr_patch: np.ndarray) -> tuple[float, float, float]:
    """Pure-NumPy 2D FFT phase correlation returning `(dx, dy, confidence)`."""
    if prev_patch.shape != curr_patch.shape or prev_patch.size == 0:
        return 0.0, 0.0, 0.0

    ph, pw = prev_patch.shape
    a = prev_patch - float(np.mean(prev_patch))
    b = curr_patch - float(np.mean(curr_patch))

    if float(np.std(a)) < 1e-4 or float(np.std(b)) < 1e-4:
        return 0.0, 0.0, 0.2

    win_y = np.hanning(ph).astype(np.float32)
    win_x = np.hanning(pw).astype(np.float32)
    window = np.outer(win_y, win_x)

    fa = np.fft.fft2(a * window)
    fb = np.fft.fft2(b * window)
    cross_power = fa * np.conj(fb)
    denom = np.abs(cross_power) + 1e-8
    corr = np.fft.ifft2(cross_power / denom).real

    peak_idx = int(np.argmax(corr))
    py, px = divmod(peak_idx, pw)
    peak_val = float(corr[py, px])

    # Parabolic sub-pixel refinement around peak (circular wrap)
    def _subpixel(vec_prev: float, vec_curr: float, vec_next: float) -> float:
        d = vec_prev - 2.0 * vec_curr + vec_next
        if abs(d) < 1e-8:
            return 0.0
        return max(-0.5, min(0.5, 0.5 * (vec_prev - vec_next) / d))

    sub_x = _subpixel(
        float(corr[py, (px - 1) % pw]),
        peak_val,
        float(corr[py, (px + 1) % pw]),
    )
    sub_y = _subpixel(
        float(corr[(py - 1) % ph, px]),
        peak_val,
        float(corr[(py + 1) % ph, px]),
    )

    # Shift of `curr` relative to `prev`
    raw_dx = px + sub_x
    raw_dy = py + sub_y
    if raw_dx > pw / 2.0:
        raw_dx -= pw
    if raw_dy > ph / 2.0:
        raw_dy -= ph

    dx = -raw_dx
    dy = -raw_dy
    confidence = max(0.0, min(1.0, peak_val * 2.5))
    return float(dx), float(dy), float(confidence)


def _ncc_local_refine(
    template: np.ndarray,
    frame_gray: np.ndarray,
    est_cx: float,
    est_cy: float,
    search_radius: int = 12,
) -> tuple[float, float, float]:
    """Pure-NumPy normalized cross-correlation refinement around `(est_cx, est_cy)`."""
    th, tw = template.shape
    half_h = th // 2
    half_w = tw // 2
    fh, fw = frame_gray.shape

    tmpl = template - float(np.mean(template))
    tmpl_norm = float(np.linalg.norm(tmpl))
    if tmpl_norm < 1e-4:
        return est_cx, est_cy, 0.2

    best_score = -1.0
    best_cx = est_cx
    best_cy = est_cy

    cx_i = int(round(est_cx))
    cy_i = int(round(est_cy))

    step = 2 if search_radius > 10 else 1
    for dy in range(-search_radius, search_radius + 1, step):
        for dx in range(-search_radius, search_radius + 1, step):
            cand_cx = cx_i + dx
            cand_cy = cy_i + dy
            if cand_cx < 0 or cand_cx >= fw or cand_cy < 0 or cand_cy >= fh:
                continue
            cand = _extract_patch(frame_gray, cand_cx, cand_cy, half_w, half_h)
            if cand.shape != template.shape:
                continue
            c_zero = cand - float(np.mean(cand))
            c_norm = float(np.linalg.norm(c_zero))
            if c_norm < 1e-4:
                continue
            score = float(np.sum(tmpl * c_zero)) / (tmpl_norm * c_norm)
            if score > best_score:
                best_score = score
                best_cx = float(cand_cx)
                best_cy = float(cand_cy)

    # Fine 1-px pass around coarse optimum
    if step > 1 and best_score > -1.0:
        bcx_i = int(round(best_cx))
        bcy_i = int(round(best_cy))
        for dy in range(-2, 3):
            for dx in range(-2, 3):
                cand_cx = bcx_i + dx
                cand_cy = bcy_i + dy
                if cand_cx < 0 or cand_cx >= fw or cand_cy < 0 or cand_cy >= fh:
                    continue
                cand = _extract_patch(frame_gray, cand_cx, cand_cy, half_w, half_h)
                if cand.shape != template.shape:
                    continue
                c_zero = cand - float(np.mean(cand))
                c_norm = float(np.linalg.norm(c_zero))
                if c_norm < 1e-4:
                    continue
                score = float(np.sum(tmpl * c_zero)) / (tmpl_norm * c_norm)
                if score > best_score:
                    best_score = score
                    best_cx = float(cand_cx)
                    best_cy = float(cand_cy)

    return best_cx, best_cy, max(0.0, min(1.0, (best_score + 1.0) * 0.5))


def _track_raw_opencv(
    grays: list[np.ndarray],
    bx: float,
    by: float,
    bw: float,
    bh: float,
    mode: TrackMode,
) -> list[tuple[float, float, float, float, float, float, float, list[Point2D] | None]]:
    """OpenCV PyrLK + template-matching tracker returning raw unsmoothed normalized states."""
    import cv2  # Local import so pure-NumPy fallback works even without cv2

    h, w = grays[0].shape
    cx = (bx + bw * 0.5) * w
    cy = (by + bh * 0.5) * h
    box_w = max(8.0, bw * w)
    box_h = max(8.0, bh * h)

    corners_px: list[Point2D] = [
        (cx - box_w * 0.5, cy - box_h * 0.5),
        (cx + box_w * 0.5, cy - box_h * 0.5),
        (cx + box_w * 0.5, cy + box_h * 0.5),
        (cx - box_w * 0.5, cy + box_h * 0.5),
    ]

    # Reference template for region/drift recovery
    half_w = max(6, min(int(round(box_w * 0.5)), w // 3))
    half_h = max(6, min(int(round(box_h * 0.5)), h // 3))
    tmpl_u8 = np.clip(_extract_patch(grays[0], cx, cy, half_w, half_h), 0, 255).astype(np.uint8)

    prev_u8 = np.clip(grays[0], 0, 255).astype(np.uint8)
    raw_states: list[tuple[float, float, float, float, float, float, float, list[Point2D] | None]] = [
        (
            _clamp01(cx / w),
            _clamp01(cy / h),
            bw,
            bh,
            0.0,
            1.0,
            1.0,
            [(_clamp01(px / w), _clamp01(py / h)) for px, py in corners_px] if mode == "planar" else None,
        )
    ]

    lk_params = {
        "winSize": (21, 21),
        "maxLevel": 3,
        "criteria": (cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 20, 0.03),
    }

    rot_deg = 0.0
    scale = 1.0

    for idx in range(1, len(grays)):
        curr_u8 = np.clip(grays[idx], 0, 255).astype(np.uint8)
        # Seed a 3x3 grid of points inside the tracked box for robust LK flow
        grid_pts: list[list[float]] = []
        for gy in (-0.35, 0.0, 0.35):
            for gx in (-0.35, 0.0, 0.35):
                px = max(1.0, min(w - 2.0, cx + gx * box_w))
                py = max(1.0, min(h - 2.0, cy + gy * box_h))
                grid_pts.append([px, py])
        p0 = np.array(grid_pts, dtype=np.float32).reshape(-1, 1, 2)
        p1, st, _err = cv2.calcOpticalFlowPyrLK(prev_u8, curr_u8, p0, None, **lk_params)

        good_old = p0[st.ravel() == 1].reshape(-1, 2) if p1 is not None and st is not None else np.empty((0, 2))
        good_new = p1[st.ravel() == 1].reshape(-1, 2) if p1 is not None and st is not None else np.empty((0, 2))

        conf = 0.5
        if len(good_old) >= 3:
            deltas = good_new - good_old
            dx = float(np.median(deltas[:, 0]))
            dy = float(np.median(deltas[:, 1]))
            cx = max(0.0, min(float(w - 1), cx + dx))
            cy = max(0.0, min(float(h - 1), cy + dy))
            conf = min(1.0, len(good_old) / 9.0)

            if mode == "planar" and len(good_old) >= 4:
                mat, _inliers = cv2.estimateAffinePartial2D(good_old, good_new)
                if mat is not None:
                    a, b = float(mat[0, 0]), float(mat[0, 1])
                    step_scale = math.hypot(a, b)
                    if 0.85 <= step_scale <= 1.15:
                        scale = max(0.25, min(4.0, scale * step_scale))
                        rot_deg += math.degrees(math.atan2(-b, a))
                    new_corners: list[Point2D] = []
                    for cpx, cpy in corners_px:
                        nx = mat[0, 0] * cpx + mat[0, 1] * cpy + mat[0, 2]
                        ny = mat[1, 0] * cpx + mat[1, 1] * cpy + mat[1, 2]
                        new_corners.append((float(nx), float(ny)))
                    corners_px = new_corners
                else:
                    corners_px = [(cpx + dx, cpy + dy) for cpx, cpy in corners_px]
            else:
                corners_px = [(cpx + dx, cpy + dy) for cpx, cpy in corners_px]

        # Template-matching verification/recovery for region & low-texture synthetic frames
        if mode in ("region", "point") or len(good_old) < 3:
            search_margin = max(24, int(max(box_w, box_h) * 0.75))
            rx0 = max(0, int(round(cx)) - half_w - search_margin)
            ry0 = max(0, int(round(cy)) - half_h - search_margin)
            rx1 = min(w, int(round(cx)) + half_w + search_margin)
            ry1 = min(h, int(round(cy)) + half_h + search_margin)
            roi = curr_u8[ry0:ry1, rx0:rx1]
            if roi.shape[0] >= tmpl_u8.shape[0] and roi.shape[1] >= tmpl_u8.shape[1]:
                res = cv2.matchTemplate(roi, tmpl_u8, cv2.TM_CCOEFF_NORMED)
                _min_v, max_v, _min_loc, max_loc = cv2.minMaxLoc(res)
                if max_v >= 0.45:
                    t_cx = rx0 + max_loc[0] + tmpl_u8.shape[1] * 0.5
                    t_cy = ry0 + max_loc[1] + tmpl_u8.shape[0] * 0.5
                    if len(good_old) < 3 or math.hypot(t_cx - cx, t_cy - cy) > 2.0:
                        shift_x = t_cx - cx
                        shift_y = t_cy - cy
                        cx, cy = t_cx, t_cy
                        corners_px = [(cpx + shift_x, cpy + shift_y) for cpx, cpy in corners_px]
                    conf = max(conf, float(max_v))

        norm_corners = (
            [(_clamp01(px / w), _clamp01(py / h)) for px, py in corners_px]
            if mode == "planar"
            else None
        )
        raw_states.append(
            (
                _clamp01(cx / w),
                _clamp01(cy / h),
                _clamp01((box_w * scale) / w),
                _clamp01((box_h * scale) / h),
                rot_deg,
                scale,
                _clamp01(conf),
                norm_corners,
            )
        )
        prev_u8 = curr_u8

    return raw_states


def _track_raw_numpy(
    grays: list[np.ndarray],
    bx: float,
    by: float,
    bw: float,
    bh: float,
    mode: TrackMode,
) -> list[tuple[float, float, float, float, float, float, float, list[Point2D] | None]]:
    """Pure-NumPy phase-correlation + NCC fallback tracker (zero torch/scipy/numba/cv2)."""
    h, w = grays[0].shape
    cx = (bx + bw * 0.5) * w
    cy = (by + bh * 0.5) * h
    box_w = max(8.0, bw * w)
    box_h = max(8.0, bh * h)

    half_w = max(8, min(int(round(box_w * 0.5)), w // 3))
    half_h = max(8, min(int(round(box_h * 0.5)), h // 3))
    # Wider patch for phase correlation so larger motions fit inside the window
    pc_half_w = max(16, min(half_w * 2, w // 2))
    pc_half_h = max(16, min(half_h * 2, h // 2))

    template = _extract_patch(grays[0], cx, cy, half_w, half_h)

    def _make_corners(center_x: float, center_y: float) -> list[Point2D]:
        return [
            (_clamp01((center_x - box_w * 0.5) / w), _clamp01((center_y - box_h * 0.5) / h)),
            (_clamp01((center_x + box_w * 0.5) / w), _clamp01((center_y - box_h * 0.5) / h)),
            (_clamp01((center_x + box_w * 0.5) / w), _clamp01((center_y + box_h * 0.5) / h)),
            (_clamp01((center_x - box_w * 0.5) / w), _clamp01((center_y + box_h * 0.5) / h)),
        ]

    raw_states: list[tuple[float, float, float, float, float, float, float, list[Point2D] | None]] = [
        (
            _clamp01(cx / w),
            _clamp01(cy / h),
            bw,
            bh,
            0.0,
            1.0,
            1.0,
            _make_corners(cx, cy) if mode == "planar" else None,
        )
    ]

    for idx in range(1, len(grays)):
        prev_pc = _extract_patch(grays[idx - 1], cx, cy, pc_half_w, pc_half_h)
        curr_pc = _extract_patch(grays[idx], cx, cy, pc_half_w, pc_half_h)
        dx, dy, pc_conf = _phase_correlation_shift(prev_pc, curr_pc)
        est_cx = max(0.0, min(float(w - 1), cx + dx))
        est_cy = max(0.0, min(float(h - 1), cy + dy))

        ref_cx, ref_cy, ncc_conf = _ncc_local_refine(
            template,
            grays[idx],
            est_cx,
            est_cy,
            search_radius=max(10, int(max(half_w, half_h) * 0.6)),
        )
        cx, cy = ref_cx, ref_cy
        conf = max(pc_conf, ncc_conf)
        raw_states.append(
            (
                _clamp01(cx / w),
                _clamp01(cy / h),
                bw,
                bh,
                0.0,
                1.0,
                _clamp01(conf),
                _make_corners(cx, cy) if mode == "planar" else None,
            )
        )

    return raw_states


def track_motion_in_frames(
    frames: Sequence[np.ndarray],
    *,
    fps: float = 30.0,
    start_time_us: int = 0,
    mode: TrackMode = "point",
    init_box: Sequence[float] = (0.4, 0.4, 0.2, 0.2),
    min_cutoff: float = 1.0,
    beta: float = 0.007,
    d_cutoff: float = 1.0,
    force_numpy: bool = False,
    track_id: str | None = None,
) -> MotionTrackResult:
    """Track a point, region, or 4-point planar quad across frames and smooth with 1-Euro."""
    if not frames:
        raise ValueError("frames must not be empty")
    if mode not in ("point", "region", "planar"):
        raise ValueError(f"Unsupported track mode: {mode!r}")
    if not math.isfinite(fps) or fps <= 0.0:
        raise ValueError(f"fps must be finite and > 0, got {fps!r}")

    bx, by, bw, bh = _normalize_init_box(init_box)
    grays = [_to_gray_float32(f) for f in frames]

    use_opencv = False
    if not force_numpy:
        try:
            import cv2  # noqa: F401

            use_opencv = True
        except ImportError:
            use_opencv = False

    if use_opencv:
        raw_states = _track_raw_opencv(grays, bx, by, bw, bh, mode)
        backend = "opencv"
    else:
        raw_states = _track_raw_numpy(grays, bx, by, bw, bh, mode)
        backend = "numpy_phase_corr"

    dt = 1.0 / float(fps)
    f2d = OneEuroFilter2D(min_cutoff=min_cutoff, beta=beta, d_cutoff=d_cutoff, default_dt=dt)
    fquad = (
        OneEuroFilterPlanar4Point(min_cutoff=min_cutoff, beta=beta, d_cutoff=d_cutoff, default_dt=dt)
        if mode == "planar"
        else None
    )

    keyframes: list[TrackKeyframe] = []
    for idx, state in enumerate(raw_states):
        rx, ry, rw, rh, rot, sc, conf, rcorners = state
        t_sec = idx * dt
        time_us = int(start_time_us + round(t_sec * 1_000_000))
        sx, sy = f2d.filter(rx, ry, timestamp=t_sec)
        smooth_corners: list[list[float]] | None = None
        if fquad is not None and rcorners is not None:
            q = fquad.filter(rcorners, timestamp=t_sec)
            smooth_corners = [[_clamp01(pt[0]), _clamp01(pt[1])] for pt in q]

        keyframes.append(
            TrackKeyframe(
                time_us=time_us,
                x=_clamp01(sx),
                y=_clamp01(sy),
                width=_clamp01(rw),
                height=_clamp01(rh),
                rotation_deg=rot,
                scale=sc,
                confidence=conf,
                corners=smooth_corners,
            )
        )

    return MotionTrackResult(
        track_id=track_id or generate_track_id(),
        mode=mode,
        keyframes=keyframes,
        backend=backend,
        fps=float(fps),
        frame_count=len(keyframes),
        one_euro=f2d.config.to_dict(),
    )


def _decode_frames_for_tracking(
    staged_input: Path,
    *,
    start_us: int = 0,
    end_us: int | None = None,
    sample_fps: float = 15.0,
    max_frames: int = 300,
    max_width: int = 480,
    base_dir: str | os.PathLike[str] | None = None,
    ffmpeg_bin: str | os.PathLike[str] | None = None,
) -> tuple[list[np.ndarray], float]:
    """Decode downscaled grayscale frames via OpenCV or FFmpeg pipe."""
    target_fps = max(1.0, min(60.0, float(sample_fps)))
    limit = max(2, min(1800, int(max_frames)))

    # Prefer OpenCV VideoCapture when available for zero-overhead decoding
    try:
        import cv2

        cap = cv2.VideoCapture(str(staged_input))
        if cap.isOpened():
            try:
                src_fps = float(cap.get(cv2.CAP_PROP_FPS) or 30.0)
                if not math.isfinite(src_fps) or src_fps <= 0.0:
                    src_fps = 30.0
                if start_us > 0:
                    cap.set(cv2.CAP_PROP_POS_MSEC, start_us / 1000.0)
                stride = max(1, int(round(src_fps / target_fps)))
                eff_fps = src_fps / stride
                frames: list[np.ndarray] = []
                frame_idx = 0
                while len(frames) < limit:
                    ok, frame = cap.read()
                    if not ok or frame is None:
                        break
                    cur_ms = float(cap.get(cv2.CAP_PROP_POS_MSEC) or 0.0)
                    if end_us is not None and end_us > start_us and (cur_ms * 1000.0) > end_us:
                        break
                    if frame_idx % stride == 0:
                        gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
                        fh, fw = gray.shape
                        if fw > max_width:
                            scale = max_width / float(fw)
                            gray = cv2.resize(
                                gray,
                                (max_width, max(2, int(round(fh * scale)))),
                                interpolation=cv2.INTER_AREA,
                            )
                        frames.append(gray)
                    frame_idx += 1
                if frames:
                    return frames, eff_fps
            finally:
                cap.release()
    except ImportError:
        pass

    # Fallback: FFmpeg raw gray pipe
    ffbin = _resolve_ffmpeg_bin(base_dir=base_dir, ffmpeg_bin=ffmpeg_bin)
    env = build_isolated_subprocess_env(base_dir=base_dir, job_id="track")
    out_w, out_h = 320, 180
    cmd: list[str] = [ffbin, "-hide_banner", "-loglevel", "error"]
    if start_us > 0:
        cmd.extend(["-ss", f"{start_us / 1_000_000.0:.6f}"])
    cmd.extend(["-i", str(staged_input)])
    if end_us is not None and end_us > start_us:
        cmd.extend(["-t", f"{(end_us - start_us) / 1_000_000.0:.6f}"])
    cmd.extend(
        [
            "-vf",
            f"fps={target_fps:.3f},scale={out_w}:{out_h}",
            "-frames:v",
            str(limit),
            "-f",
            "rawvideo",
            "-pix_fmt",
            "gray",
            "pipe:1",
        ]
    )
    proc = subprocess.run(cmd, capture_output=True, env=env, timeout=120.0, check=False)
    if proc.returncode != 0 or not proc.stdout:
        raise SceneTrackerError(
            f"Failed to decode frames for motion tracking: {proc.stderr.decode('utf-8', 'replace')[-300:]}"
        )
    frame_bytes = out_w * out_h
    n_frames = len(proc.stdout) // frame_bytes
    if n_frames == 0:
        raise SceneTrackerError("No frames decoded for motion tracking.")
    buf = np.frombuffer(proc.stdout[: n_frames * frame_bytes], dtype=np.uint8)
    frames = [buf[i * frame_bytes : (i + 1) * frame_bytes].reshape((out_h, out_w)) for i in range(n_frames)]
    return frames, target_fps


def track_motion(
    media_path: str | os.PathLike[str],
    *,
    start_us: int = 0,
    end_us: int | None = None,
    sample_fps: float = 15.0,
    max_frames: int = 300,
    mode: TrackMode = "point",
    init_box: Sequence[float] = (0.4, 0.4, 0.2, 0.2),
    min_cutoff: float = 1.0,
    beta: float = 0.007,
    d_cutoff: float = 1.0,
    force_numpy: bool = False,
    base_dir: str | os.PathLike[str] | None = None,
    ffmpeg_bin: str | os.PathLike[str] | None = None,
) -> MotionTrackResult:
    """Decode frames from `media_path` (via `AsciiSafeStaging`) and run motion tracking."""
    src = Path(media_path)
    if not src.exists() or not src.is_file():
        raise FileNotFoundError(f"Media file not found for motion tracking: {src}")

    with AsciiSafeStaging(base_dir=base_dir) as staging:
        staged_input = staging.stage_file(src, force=True)
        frames, eff_fps = _decode_frames_for_tracking(
            staged_input,
            start_us=start_us,
            end_us=end_us,
            sample_fps=sample_fps,
            max_frames=max_frames,
            base_dir=base_dir,
            ffmpeg_bin=ffmpeg_bin,
        )

    return track_motion_in_frames(
        frames,
        fps=eff_fps,
        start_time_us=start_us,
        mode=mode,
        init_box=init_box,
        min_cutoff=min_cutoff,
        beta=beta,
        d_cutoff=d_cutoff,
        force_numpy=force_numpy,
    )


__all__ = [
    "CropMode",
    "MotionTrackResult",
    "STAB_ID_RE",
    "SceneDetectResult",
    "SceneSegment",
    "SceneTrackerError",
    "StabilizeOptions",
    "StabilizeResult",
    "TRACK_ID_RE",
    "TrackKeyframe",
    "TrackMode",
    "build_scene_segments",
    "detect_scenes",
    "generate_stab_id",
    "generate_track_id",
    "get_stabilize_cache_dir",
    "parse_scdet_output",
    "resolve_stabilize_paths",
    "stabilize_video_two_pass",
    "track_motion",
    "track_motion_in_frames",
    "validate_stab_id",
]
