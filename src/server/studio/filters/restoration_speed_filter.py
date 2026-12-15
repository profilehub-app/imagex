"""FFmpeg filter plugin for Sprint 3 (F3): Speed Ramp, Optical Flow, Motion Blur & Restoration.

Pure, deterministic builders for:
- Speed Ramp (linear segments & CapCut-style presets): exact resulting duration,
  FFmpeg ``setpts`` expression, and chained ``atempo`` stages (``0.5..2.0`` per stage
  covering ``0.1x..16.0x`` with optional pitch preservation).
- Optical Flow: ``none``, ``frame_blending``, ``optical_flow_mci`` (minterpolate MCI),
  and on-demand ``rife_onnx`` hook with deterministic MCI fallback.
- Synthetic Motion Blur: ``tmix`` proportional to ``shutterAngle`` (0..360 deg)
  and ``samples`` (2..16).
- Video Restoration:
  - Deflicker (``deflicker=size=...:mode=...``)
  - Denoise (fast ``hqdn3d`` and high-quality ``nlmeans``)
  - Video Enhancer Fast Mode (luma ``unsharp`` + light ``hqdn3d`` + subtle micro-contrast)

Zero ``torch``, ``scipy``, or ``numba`` dependencies.
"""
from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
import math
from typing import Any

# ---------------------------------------------------------------------------
# Constants & Canonical Enumerations
# ---------------------------------------------------------------------------

MIN_SPEED: float = 0.1
MAX_SPEED: float = 16.0
ATEMPO_STAGE_MIN: float = 0.5
ATEMPO_STAGE_MAX: float = 2.0
CANONICAL_SAMPLE_RATE: int = 48_000

OPTICAL_FLOW_MODES: tuple[str, ...] = (
    "none",
    "frame_blending",
    "optical_flow_mci",
    "rife_onnx",
)

DEFLICKER_MODES: tuple[str, ...] = (
    "am",
    "gm",
    "hm",
    "qmean",
    "cm",
    "pm",
    "median",
)

DENOISE_MODES: tuple[str, ...] = ("none", "hqdn3d", "nlmeans")
ENHANCER_MODES: tuple[str, ...] = ("none", "fast", "hd_ai")

# Normalized (t_norm in [0.0, 1.0], speed in [0.1, 16.0]) CapCut-style Speed Ramp presets.
SPEED_RAMP_PRESETS: dict[str, tuple[tuple[float, float], ...]] = {
    "montage": (
        (0.00, 0.50),
        (0.18, 2.50),
        (0.36, 0.50),
        (0.55, 3.00),
        (0.76, 0.55),
        (1.00, 1.00),
    ),
    "hero": (
        (0.00, 1.00),
        (0.20, 4.00),
        (0.45, 0.35),
        (0.75, 0.35),
        (0.90, 3.50),
        (1.00, 1.00),
    ),
    "bullet": (
        (0.00, 4.00),
        (0.25, 0.25),
        (0.75, 0.25),
        (1.00, 4.00),
    ),
    "jump_cut": (
        (0.00, 1.00),
        (0.22, 5.00),
        (0.32, 0.80),
        (0.56, 5.00),
        (0.66, 0.80),
        (1.00, 1.00),
    ),
    "flash_in": (
        (0.00, 5.00),
        (0.28, 1.00),
        (1.00, 1.00),
    ),
    "flash_out": (
        (0.00, 1.00),
        (0.72, 1.00),
        (1.00, 5.00),
    ),
    "custom": (
        (0.00, 1.00),
        (1.00, 1.00),
    ),
}


# ---------------------------------------------------------------------------
# Dataclasses
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class SpeedRampPoint:
    """Single linear speed ramp control point in microseconds."""

    time_us: int
    speed: float

    def to_dict(self) -> dict[str, Any]:
        return {"timeUs": int(self.time_us), "speed": round(float(self.speed), 6)}


@dataclass(frozen=True)
class SpeedRampSpec:
    """Linear speed ramp configuration (Bezier curves couple in Sprint 8)."""

    enabled: bool = False
    preset: str = "custom"
    points: tuple[SpeedRampPoint, ...] = ()
    preserve_pitch: bool = True
    sample_rate: int = CANONICAL_SAMPLE_RATE


@dataclass(frozen=True)
class SpeedRampSegment:
    """Analytical segment between two consecutive linear speed ramp points."""

    start_us: int
    end_us: int
    start_speed: float
    end_speed: float
    source_duration_us: int
    output_duration_us: int
    output_start_us: int
    output_end_us: int
    effective_speed: float

    def to_dict(self) -> dict[str, Any]:
        return {
            "startUs": self.start_us,
            "endUs": self.end_us,
            "startSpeed": round(self.start_speed, 6),
            "endSpeed": round(self.end_speed, 6),
            "sourceDurationUs": self.source_duration_us,
            "outputDurationUs": self.output_duration_us,
            "outputStartUs": self.output_start_us,
            "outputEndUs": self.output_end_us,
            "effectiveSpeed": round(self.effective_speed, 6),
        }


@dataclass(frozen=True)
class SpeedRampAnalysis:
    """Full deterministic speed ramp analysis & compiled FFmpeg expressions."""

    preset: str
    source_duration_us: int
    output_duration_us: int
    average_speed: float
    preserve_pitch: bool
    points: tuple[SpeedRampPoint, ...]
    segments: tuple[SpeedRampSegment, ...]
    video_setpts_expr: str
    audio_filter_chain: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "preset": self.preset,
            "sourceDurationUs": self.source_duration_us,
            "outputDurationUs": self.output_duration_us,
            "averageSpeed": round(self.average_speed, 6),
            "preservePitch": self.preserve_pitch,
            "points": [p.to_dict() for p in self.points],
            "segments": [s.to_dict() for s in self.segments],
            "videoSetptsExpr": self.video_setpts_expr,
            "audioFilterChain": self.audio_filter_chain,
        }


@dataclass(frozen=True)
class OpticalFlowSpec:
    """Optical flow frame interpolation configuration."""

    mode: str = "none"
    target_fps: float = 60.0
    rife_model_id: str = "rife-v4.15-lite-onnx"


@dataclass(frozen=True)
class MotionBlurSpec:
    """Synthetic motion blur configuration via temporal frame mixing."""

    enabled: bool = False
    shutter_angle: float = 180.0
    samples: int = 4


@dataclass(frozen=True)
class DeflickerSpec:
    """Temporal luminance deflicker configuration."""

    enabled: bool = False
    size: int = 5
    mode: str = "am"


@dataclass(frozen=True)
class DenoiseSpec:
    """Video denoising configuration (fast hqdn3d or high-quality nlmeans)."""

    mode: str = "none"
    luma_spatial: float = 4.0
    chroma_spatial: float = 3.0
    luma_tmp: float = 6.0
    chroma_tmp: float = 4.5
    nlmeans_strength: float = 1.0
    nlmeans_patch: int = 7
    nlmeans_research: int = 15


@dataclass(frozen=True)
class EnhancerSpec:
    """Video enhancer configuration (Fast FFmpeg mode or HD AI ONNX upscale)."""

    mode: str = "none"
    luma_amount: float = 0.85
    luma_radius: int = 5
    denoise_strength: float = 1.5
    micro_contrast: float = 1.04
    scale_factor: int = 2
    model_id: str = "span-x2-fp16"


@dataclass(frozen=True)
class RestorationSpeedConfig:
    """Unified Sprint 3 WS3 filter configuration."""

    speed_ramp: SpeedRampSpec = SpeedRampSpec()
    optical_flow: OpticalFlowSpec = OpticalFlowSpec()
    motion_blur: MotionBlurSpec = MotionBlurSpec()
    deflicker: DeflickerSpec = DeflickerSpec()
    denoise: DenoiseSpec = DenoiseSpec()
    enhancer: EnhancerSpec = EnhancerSpec()


@dataclass(frozen=True)
class RestorationSpeedFilterPlan:
    """Compiled FFmpeg video/audio filter plan with metadata and fallback notes."""

    video_filters: tuple[str, ...]
    audio_filters: tuple[str, ...]
    video_chain: str
    audio_chain: str
    output_duration_us: int | None
    speed_analysis: SpeedRampAnalysis | None
    requested_optical_flow_mode: str
    effective_optical_flow_mode: str
    rife_hook_active: bool
    fallback_notes: tuple[str, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "videoFilters": list(self.video_filters),
            "audioFilters": list(self.audio_filters),
            "videoChain": self.video_chain,
            "audioChain": self.audio_chain,
            "outputDurationUs": self.output_duration_us,
            "speedAnalysis": self.speed_analysis.to_dict() if self.speed_analysis else None,
            "requestedOpticalFlowMode": self.requested_optical_flow_mode,
            "effectiveOpticalFlowMode": self.effective_optical_flow_mode,
            "rifeHookActive": self.rife_hook_active,
            "fallbackNotes": list(self.fallback_notes),
        }


# ---------------------------------------------------------------------------
# Helpers & Clamping
# ---------------------------------------------------------------------------


def _clamp(value: float, lo: float, hi: float) -> float:
    if not math.isfinite(value):
        return lo
    return max(lo, min(hi, float(value)))


def _clamp_odd(value: int, lo: int, hi: int) -> int:
    clamped = max(lo, min(hi, int(value)))
    if clamped % 2 == 0:
        clamped = clamped + 1 if clamped + 1 <= hi else clamped - 1
    return clamped


def _fmt(value: float, digits: int = 4) -> str:
    formatted = f"{value:.{digits}f}".rstrip("0").rstrip(".")
    return "0" if formatted in ("", "-0") else formatted


# ---------------------------------------------------------------------------
# Speed Ramp: Presets, Exact Duration, setpts & atempo Chain
# ---------------------------------------------------------------------------


def list_speed_ramp_presets() -> dict[str, list[dict[str, float]]]:
    """Return all built-in speed ramp presets as normalized control points."""
    return {
        name: [{"tNorm": t_norm, "speed": speed} for t_norm, speed in pts]
        for name, pts in SPEED_RAMP_PRESETS.items()
    }


def normalize_speed_ramp_points(
    points: Sequence[SpeedRampPoint],
    source_duration_us: int,
) -> tuple[SpeedRampPoint, ...]:
    """Sort, clamp, deduplicate and span points across ``[0, source_duration_us]``."""
    dur = max(1, int(source_duration_us))
    if not points:
        return (SpeedRampPoint(0, 1.0), SpeedRampPoint(dur, 1.0))

    by_time: dict[int, float] = {}
    for pt in points:
        t = max(0, min(dur, int(pt.time_us)))
        spd = _clamp(float(pt.speed), MIN_SPEED, MAX_SPEED)
        by_time[t] = spd

    sorted_pts = [SpeedRampPoint(t, by_time[t]) for t in sorted(by_time)]
    if sorted_pts[0].time_us > 0:
        sorted_pts.insert(0, SpeedRampPoint(0, sorted_pts[0].speed))
    if sorted_pts[-1].time_us < dur:
        sorted_pts.append(SpeedRampPoint(dur, sorted_pts[-1].speed))
    if len(sorted_pts) == 1:
        sorted_pts.append(SpeedRampPoint(dur, sorted_pts[0].speed))
    return tuple(sorted_pts)


def expand_speed_ramp_preset(
    preset: str,
    source_duration_us: int,
    custom_points: Sequence[SpeedRampPoint] = (),
) -> tuple[SpeedRampPoint, ...]:
    """Expand a named preset (or custom points) into concrete ``(time_us, speed)`` points."""
    key = (preset or "custom").strip().lower()
    dur = max(1, int(source_duration_us))
    if key == "custom":
        return normalize_speed_ramp_points(custom_points, dur)
    if key not in SPEED_RAMP_PRESETS:
        raise ValueError(
            f"Unsupported speed ramp preset '{preset}'. Allowed: {sorted(SPEED_RAMP_PRESETS)}"
        )
    raw_pts = [
        SpeedRampPoint(time_us=int(round(t_norm * dur)), speed=spd)
        for t_norm, spd in SPEED_RAMP_PRESETS[key]
    ]
    return normalize_speed_ramp_points(raw_pts, dur)


def _segment_output_duration_us(dt_us: int, v0: float, v1: float) -> float:
    """Exact integral of ``dt / v(t)`` for linear ``v(t)`` from ``v0`` to ``v1``."""
    if dt_us <= 0:
        return 0.0
    if abs(v1 - v0) < 1e-6:
        return dt_us / v0
    return dt_us * math.log(v1 / v0) / (v1 - v0)


def calculate_speed_ramp_segments(
    points: Sequence[SpeedRampPoint],
    source_duration_us: int,
) -> tuple[int, tuple[SpeedRampSegment, ...]]:
    """Compute exact output duration and per-segment breakdown for linear speed points."""
    norm_pts = normalize_speed_ramp_points(points, source_duration_us)
    segments: list[SpeedRampSegment] = []
    acc_out_us = 0.0

    for idx in range(len(norm_pts) - 1):
        p0 = norm_pts[idx]
        p1 = norm_pts[idx + 1]
        dt = p1.time_us - p0.time_us
        if dt <= 0:
            continue
        out_dt = _segment_output_duration_us(dt, p0.speed, p1.speed)
        out_start = int(round(acc_out_us))
        acc_out_us += out_dt
        out_end = int(round(acc_out_us))
        eff_speed = dt / out_dt if out_dt > 0 else p0.speed
        segments.append(
            SpeedRampSegment(
                start_us=p0.time_us,
                end_us=p1.time_us,
                start_speed=p0.speed,
                end_speed=p1.speed,
                source_duration_us=dt,
                output_duration_us=max(1, int(round(out_dt))),
                output_start_us=out_start,
                output_end_us=max(out_start + 1, out_end),
                effective_speed=eff_speed,
            )
        )

    total_out_us = max(1, int(round(acc_out_us)))
    return total_out_us, tuple(segments)


def build_atempo_stages(speed: float) -> tuple[float, ...]:
    """Decompose any speed in ``[0.1, 16.0]`` into chained FFmpeg ``atempo`` factors in ``[0.5, 2.0]``."""
    target = _clamp(float(speed), MIN_SPEED, MAX_SPEED)
    if abs(target - 1.0) < 1e-4:
        return ()

    stages: list[float] = []
    remaining = target
    while remaining > ATEMPO_STAGE_MAX + 1e-6:
        stages.append(ATEMPO_STAGE_MAX)
        remaining /= ATEMPO_STAGE_MAX
    while remaining < ATEMPO_STAGE_MIN - 1e-6:
        stages.append(ATEMPO_STAGE_MIN)
        remaining /= ATEMPO_STAGE_MIN

    remaining = _clamp(remaining, ATEMPO_STAGE_MIN, ATEMPO_STAGE_MAX)
    if abs(remaining - 1.0) >= 1e-4 or not stages:
        stages.append(remaining)
    return tuple(stages)


def build_atempo_chain(
    speed: float,
    *,
    preserve_pitch: bool = True,
    sample_rate: int = CANONICAL_SAMPLE_RATE,
) -> str:
    """Build an FFmpeg audio speed filter chain supporting ``0.1x..16.0x``."""
    target = _clamp(float(speed), MIN_SPEED, MAX_SPEED)
    if abs(target - 1.0) < 1e-4:
        return ""

    if preserve_pitch:
        stages = build_atempo_stages(target)
        return ",".join(f"atempo={_fmt(stage, 6)}" for stage in stages)

    sr = max(8_000, int(sample_rate))
    # Without pitch preservation: shift playback rate via asetrate and resample back to canonical sr.
    new_rate = max(4_000, int(round(sr * target)))
    return f"asetrate={new_rate},aresample={sr}"


def build_speed_ramp_setpts_expr(
    segments: Sequence[SpeedRampSegment],
) -> str:
    """Build a valid FFmpeg ``setpts`` filter string from linear speed ramp segments.

    Uses exact piecewise analytical integration ``integral(1/v(t) dt)`` evaluated in
    seconds ``T`` and converted back to timebase ticks via ``/TB``.
    """
    if not segments:
        return ""

    # Fast path: single constant-speed segment
    if len(segments) == 1 and abs(segments[0].start_speed - segments[0].end_speed) < 1e-6:
        spd = segments[0].start_speed
        if abs(spd - 1.0) < 1e-4:
            return ""
        return f"setpts=PTS/{_fmt(spd, 6)}"

    # Check if all segments share essentially 1.0x speed
    if all(
        abs(seg.start_speed - 1.0) < 1e-4 and abs(seg.end_speed - 1.0) < 1e-4
        for seg in segments
    ):
        return ""

    def _seg_expr(seg: SpeedRampSegment) -> str:
        t0 = seg.start_us / 1_000_000.0
        dt = seg.source_duration_us / 1_000_000.0
        out0 = seg.output_start_us / 1_000_000.0
        v0 = seg.start_speed
        v1 = seg.end_speed
        if abs(v1 - v0) < 1e-6 or dt <= 0.0:
            return f"({_fmt(out0, 6)}+(T-{_fmt(t0, 6)})/{_fmt(v0, 6)})"
        slope = (v1 - v0) / dt
        # Exact integral: out0 + ln(1 + (slope / v0) * (T - t0)) / slope
        ratio = slope / v0
        return (
            f"({_fmt(out0, 6)}+log(max(0.0001,1+({_fmt(ratio, 6)})*(T-{_fmt(t0, 6)})))"
            f"/({_fmt(slope, 6)}))"
        )

    # Fold segments right-to-left into nested FFmpeg if(lt(T, t_end), expr_i, ...)
    expr = _seg_expr(segments[-1])
    for seg in reversed(segments[:-1]):
        t_end = seg.end_us / 1_000_000.0
        expr = f"if(lt(T,{_fmt(t_end, 6)}),{_seg_expr(seg)},{expr})"

    return f"setpts='({expr})/TB'"


def analyze_speed_ramp(
    spec: SpeedRampSpec,
    source_duration_us: int,
) -> SpeedRampAnalysis:
    """Analyze a SpeedRampSpec and produce exact duration, ``setpts`` and ``atempo`` chains."""
    dur = max(1, int(source_duration_us))
    preset_key = (spec.preset or "custom").strip().lower()
    points = expand_speed_ramp_preset(preset_key, dur, spec.points)
    out_dur_us, segments = calculate_speed_ramp_segments(points, dur)
    avg_speed = _clamp(dur / max(1, out_dur_us), MIN_SPEED, MAX_SPEED)
    setpts_expr = build_speed_ramp_setpts_expr(segments)
    audio_chain = build_atempo_chain(
        avg_speed,
        preserve_pitch=spec.preserve_pitch,
        sample_rate=spec.sample_rate,
    )
    return SpeedRampAnalysis(
        preset=preset_key,
        source_duration_us=dur,
        output_duration_us=out_dur_us,
        average_speed=avg_speed,
        preserve_pitch=spec.preserve_pitch,
        points=points,
        segments=segments,
        video_setpts_expr=setpts_expr,
        audio_filter_chain=audio_chain,
    )


# ---------------------------------------------------------------------------
# Optical Flow, Motion Blur & Restoration Filter Builders
# ---------------------------------------------------------------------------


def build_optical_flow_filter(
    spec: OpticalFlowSpec,
    *,
    rife_available: bool = False,
) -> tuple[str, str, bool, str | None]:
    """Return ``(ffmpeg_filter, effective_mode, rife_hook_active, fallback_note)``."""
    mode = (spec.mode or "none").strip().lower()
    if mode not in OPTICAL_FLOW_MODES:
        raise ValueError(f"Unsupported optical flow mode '{spec.mode}'. Allowed: {OPTICAL_FLOW_MODES}")

    fps = _clamp(float(spec.target_fps), 12.0, 240.0)
    fps_str = _fmt(fps, 3)

    if mode == "none":
        return "", "none", False, None

    if mode == "frame_blending":
        return f"minterpolate=fps={fps_str}:mi_mode=blend", "frame_blending", False, None

    mci_filter = (
        f"minterpolate=fps={fps_str}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1"
    )
    if mode == "optical_flow_mci":
        return mci_filter, "optical_flow_mci", False, None

    # mode == "rife_onnx"
    if rife_available:
        return "", "rife_onnx", True, None

    note = (
        f"RIFE ONNX model '{spec.rife_model_id}' is not installed; "
        "fell back deterministically to FFmpeg minterpolate MCI."
    )
    return mci_filter, "optical_flow_mci", False, note


def build_motion_blur_filter(spec: MotionBlurSpec) -> str:
    """Build synthetic motion blur filter via ``tmix`` proportional to shutterAngle and samples."""
    if not spec.enabled:
        return ""
    angle = _clamp(float(spec.shutter_angle), 0.0, 360.0)
    if angle <= 0.0:
        return ""
    max_samples = max(2, min(16, int(spec.samples)))
    # Scale active frame count proportionally to shutter angle (0..360 deg) within [2..max_samples].
    ratio = angle / 360.0
    frames = max(2, min(16, int(round(2 + (max_samples - 2) * ratio))))

    # Center-weighted triangular/shutter profile: wider shutter angle flattens the weights.
    center = (frames - 1) / 2.0
    decay = max(0.15, 1.0 - 0.7 * ratio)
    weights: list[str] = []
    for i in range(frames):
        dist = abs(i - center) / max(1.0, center) if center > 0 else 0.0
        w = max(0.1, 1.0 - decay * dist)
        weights.append(_fmt(w, 3))

    weights_str = " ".join(weights)
    return f"tmix=frames={frames}:weights='{weights_str}'"


def build_deflicker_filter(spec: DeflickerSpec) -> str:
    """Build FFmpeg ``deflicker`` filter string."""
    if not spec.enabled:
        return ""
    mode = (spec.mode or "am").strip().lower()
    if mode not in DEFLICKER_MODES:
        raise ValueError(f"Unsupported deflicker mode '{spec.mode}'. Allowed: {DEFLICKER_MODES}")
    size = max(2, min(129, int(spec.size)))
    return f"deflicker=size={size}:mode={mode}"


def build_denoise_filter(spec: DenoiseSpec) -> str:
    """Build FFmpeg denoise filter (fast ``hqdn3d`` or high-quality ``nlmeans``)."""
    mode = (spec.mode or "none").strip().lower()
    if mode not in DENOISE_MODES:
        raise ValueError(f"Unsupported denoise mode '{spec.mode}'. Allowed: {DENOISE_MODES}")
    if mode == "none":
        return ""
    if mode == "hqdn3d":
        ls = _clamp(float(spec.luma_spatial), 0.0, 25.0)
        cs = _clamp(float(spec.chroma_spatial), 0.0, 25.0)
        lt = _clamp(float(spec.luma_tmp), 0.0, 25.0)
        ct = _clamp(float(spec.chroma_tmp), 0.0, 25.0)
        return f"hqdn3d={_fmt(ls, 2)}:{_fmt(cs, 2)}:{_fmt(lt, 2)}:{_fmt(ct, 2)}"

    # nlmeans requires odd patch/research window sizes
    strength = _clamp(float(spec.nlmeans_strength), 1.0, 30.0)
    patch = _clamp_odd(int(spec.nlmeans_patch), 3, 15)
    research = _clamp_odd(int(spec.nlmeans_research), 5, 31)
    return f"nlmeans=s={_fmt(strength, 2)}:p={patch}:r={research}"


def build_fast_enhancer_filter(
    spec: EnhancerSpec,
    *,
    include_upscale: bool = False,
) -> str:
    """Build Fast Video Enhancer chain: light ``hqdn3d`` + luma ``unsharp`` + subtle micro-contrast."""
    luma_amount = _clamp(float(spec.luma_amount), 0.0, 3.0)
    luma_radius = _clamp_odd(int(spec.luma_radius), 3, 13)
    denoise_s = _clamp(float(spec.denoise_strength), 0.0, 8.0)
    micro_contrast = _clamp(float(spec.micro_contrast), 0.85, 1.25)

    parts: list[str] = []
    if denoise_s > 0.0:
        chroma_s = denoise_s * 0.75
        parts.append(
            f"hqdn3d={_fmt(denoise_s, 2)}:{_fmt(chroma_s, 2)}:{_fmt(denoise_s * 1.4, 2)}:{_fmt(chroma_s * 1.4, 2)}"
        )
    if include_upscale and int(spec.scale_factor) > 1:
        scale_f = max(2, min(4, int(spec.scale_factor)))
        parts.append(f"scale=iw*{scale_f}:ih*{scale_f}:flags=lanczos")
    if luma_amount > 0.0:
        parts.append(f"unsharp={luma_radius}:{luma_radius}:{_fmt(luma_amount, 2)}:3:3:0.0")
    if abs(micro_contrast - 1.0) >= 0.005:
        parts.append(f"eq=contrast={_fmt(micro_contrast, 3)}:saturation=1.03")
    return ",".join(parts)


# ---------------------------------------------------------------------------
# Unified Config Parser & Master Filter Compiler
# ---------------------------------------------------------------------------


def parse_restoration_speed_config(payload: Mapping[str, Any] | None) -> RestorationSpeedConfig:
    """Parse a camelCase or snake_case JSON dictionary into ``RestorationSpeedConfig``."""
    raw = payload or {}

    sr_raw = raw.get("speedRamp") or raw.get("speed_ramp") or {}
    raw_points = sr_raw.get("points") or ()
    parsed_points = tuple(
        SpeedRampPoint(
            time_us=int(p.get("timeUs", p.get("time_us", 0))),
            speed=float(p.get("speed", 1.0)),
        )
        for p in raw_points
        if isinstance(p, Mapping)
    )
    speed_ramp = SpeedRampSpec(
        enabled=bool(sr_raw.get("enabled", bool(parsed_points) or sr_raw.get("preset", "custom") != "custom")),
        preset=str(sr_raw.get("preset", "custom")),
        points=parsed_points,
        preserve_pitch=bool(sr_raw.get("preservePitch", sr_raw.get("preserve_pitch", True))),
        sample_rate=int(sr_raw.get("sampleRate", sr_raw.get("sample_rate", CANONICAL_SAMPLE_RATE))),
    )

    of_raw = raw.get("opticalFlow") or raw.get("optical_flow") or {}
    optical_flow = OpticalFlowSpec(
        mode=str(of_raw.get("mode", "none")),
        target_fps=float(of_raw.get("targetFps", of_raw.get("target_fps", 60.0))),
        rife_model_id=str(of_raw.get("rifeModelId", of_raw.get("rife_model_id", "rife-v4.15-lite-onnx"))),
    )

    mb_raw = raw.get("motionBlur") or raw.get("motion_blur") or {}
    motion_blur = MotionBlurSpec(
        enabled=bool(mb_raw.get("enabled", False)),
        shutter_angle=float(mb_raw.get("shutterAngle", mb_raw.get("shutter_angle", 180.0))),
        samples=int(mb_raw.get("samples", 4)),
    )

    df_raw = raw.get("deflicker") or {}
    deflicker = DeflickerSpec(
        enabled=bool(df_raw.get("enabled", False)),
        size=int(df_raw.get("size", 5)),
        mode=str(df_raw.get("mode", "am")),
    )

    dn_raw = raw.get("denoise") or {}
    denoise = DenoiseSpec(
        mode=str(dn_raw.get("mode", "none")),
        luma_spatial=float(dn_raw.get("lumaSpatial", dn_raw.get("luma_spatial", 4.0))),
        chroma_spatial=float(dn_raw.get("chromaSpatial", dn_raw.get("chroma_spatial", 3.0))),
        luma_tmp=float(dn_raw.get("lumaTmp", dn_raw.get("luma_tmp", 6.0))),
        chroma_tmp=float(dn_raw.get("chromaTmp", dn_raw.get("chroma_tmp", 4.5))),
        nlmeans_strength=float(dn_raw.get("nlmeansStrength", dn_raw.get("nlmeans_strength", 1.0))),
        nlmeans_patch=int(dn_raw.get("nlmeansPatch", dn_raw.get("nlmeans_patch", 7))),
        nlmeans_research=int(dn_raw.get("nlmeansResearch", dn_raw.get("nlmeans_research", 15))),
    )

    en_raw = raw.get("enhancer") or {}
    enhancer = EnhancerSpec(
        mode=str(en_raw.get("mode", "none")),
        luma_amount=float(en_raw.get("lumaAmount", en_raw.get("luma_amount", 0.85))),
        luma_radius=int(en_raw.get("lumaRadius", en_raw.get("luma_radius", 5))),
        denoise_strength=float(en_raw.get("denoiseStrength", en_raw.get("denoise_strength", 1.5))),
        micro_contrast=float(en_raw.get("microContrast", en_raw.get("micro_contrast", 1.04))),
        scale_factor=int(en_raw.get("scaleFactor", en_raw.get("scale_factor", 2))),
        model_id=str(en_raw.get("modelId", en_raw.get("model_id", "span-x2-fp16"))),
    )

    return RestorationSpeedConfig(
        speed_ramp=speed_ramp,
        optical_flow=optical_flow,
        motion_blur=motion_blur,
        deflicker=deflicker,
        denoise=denoise,
        enhancer=enhancer,
    )


def build_restoration_speed_filters(
    config: RestorationSpeedConfig,
    *,
    source_duration_us: int = 3_000_000,
    rife_available: bool = False,
    ai_upscale_available: bool = False,
) -> RestorationSpeedFilterPlan:
    """Compile the full ordered video/audio FFmpeg filter plan for Sprint 3 WS3.

    Pipeline order:
    1. Restoration (Deflicker -> Denoise -> Enhancer Fast/Fallback)
    2. Retiming (Speed Ramp ``setpts``)
    3. Optical Flow (``minterpolate`` / RIFE hook)
    4. Synthetic Motion Blur (``tmix``)
    """
    v_filters: list[str] = []
    a_filters: list[str] = []
    notes: list[str] = []

    # 1. Restoration
    df = build_deflicker_filter(config.deflicker)
    if df:
        v_filters.append(df)

    dn = build_denoise_filter(config.denoise)
    if dn:
        v_filters.append(dn)

    enh_mode = (config.enhancer.mode or "none").strip().lower()
    if enh_mode not in ENHANCER_MODES:
        raise ValueError(f"Unsupported enhancer mode '{config.enhancer.mode}'. Allowed: {ENHANCER_MODES}")
    if enh_mode == "fast":
        fe = build_fast_enhancer_filter(config.enhancer, include_upscale=False)
        if fe:
            v_filters.append(fe)
    elif enh_mode == "hd_ai" and not ai_upscale_available:
        fe = build_fast_enhancer_filter(config.enhancer, include_upscale=True)
        if fe:
            v_filters.append(fe)
        notes.append(
            f"HD AI Upscale model '{config.enhancer.model_id}' unavailable; "
            "applied Fast Enhancer (unsharp + hqdn3d + lanczos) fallback."
        )

    # 2. Speed Ramp
    speed_analysis: SpeedRampAnalysis | None = None
    output_duration_us: int | None = None
    if config.speed_ramp.enabled:
        speed_analysis = analyze_speed_ramp(config.speed_ramp, source_duration_us)
        output_duration_us = speed_analysis.output_duration_us
        if speed_analysis.video_setpts_expr:
            v_filters.append(speed_analysis.video_setpts_expr)
        if speed_analysis.audio_filter_chain:
            a_filters.append(speed_analysis.audio_filter_chain)

    # 3. Optical Flow
    of_filter, effective_of, rife_active, of_note = build_optical_flow_filter(
        config.optical_flow,
        rife_available=rife_available,
    )
    if of_filter:
        v_filters.append(of_filter)
    if of_note:
        notes.append(of_note)

    # 4. Synthetic Motion Blur
    mb = build_motion_blur_filter(config.motion_blur)
    if mb:
        v_filters.append(mb)

    return RestorationSpeedFilterPlan(
        video_filters=tuple(v_filters),
        audio_filters=tuple(a_filters),
        video_chain=",".join(v_filters),
        audio_chain=",".join(a_filters),
        output_duration_us=output_duration_us,
        speed_analysis=speed_analysis,
        requested_optical_flow_mode=(config.optical_flow.mode or "none").strip().lower(),
        effective_optical_flow_mode=effective_of,
        rife_hook_active=rife_active,
        fallback_notes=tuple(notes),
    )
