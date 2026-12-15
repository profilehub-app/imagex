"""FFmpeg Color Grading Filter Builder, .cube 3D LUT Parser, and Lab Color Match (I-04).

Sprint 3 — Workstream 1 (IMAGEX Studio):
- Pure Python + NumPy implementation (ZERO ``torch``, ``scipy``, or ``numba`` dependencies).
- Builds FFmpeg libavfilter chains (`eq`, `colorbalance`, `curves`, `hue`, `lut3d`).
- Closes ``RT-T04`` hostile path resilience for ``lut3d`` using ``AsciiSafeStaging`` +
  ``escape_ffmpeg_filter_path`` from ``src.server.studio.staging_utils``.
- Parses and validates 3D ``.cube`` LUTs up to 65^3 (``TITLE``, ``LUT_3D_SIZE``,
  ``DOMAIN_MIN``, ``DOMAIN_MAX``).
- Implements Cross-Camera Color Match (``I-04``) in CIE Lab space (Reinhard mean/std
  transfer and quantile/moment histogram matching) with optional 3D ``.cube`` LUT baking.
"""
from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
import math
import os
from pathlib import Path
import re
from typing import Any

import numpy as np

from src.server.studio.fs_utils import safe_resolve_under
from src.server.studio.staging_utils import (
    AsciiSafeStaging,
    escape_ffmpeg_filter_path,
)

MAX_CUBE_LUT_SIZE = 65
MIN_CUBE_LUT_SIZE = 2

HSL_CHANNELS: tuple[str, ...] = (
    "red",
    "orange",
    "yellow",
    "green",
    "aqua",
    "blue",
    "purple",
    "magenta",
)

_TITLE_RE = re.compile(r'^TITLE\s+"?([^"]*)"?$', re.IGNORECASE)


class CubeLutValidationError(ValueError):
    """Raised when a .cube LUT file fails syntax, domain, or size validation."""


@dataclass(frozen=True)
class ParsedCubeLut:
    """Validated 3D .cube LUT structure."""

    title: str
    size: int
    domain_min: tuple[float, float, float]
    domain_max: tuple[float, float, float]
    table: np.ndarray  # shape (size, size, size, 3), dtype float32 (B, G, R, RGB)
    warnings: tuple[str, ...] = ()

    def to_metadata_dict(self) -> dict[str, Any]:
        return {
            "title": self.title,
            "size": self.size,
            "domainMin": list(self.domain_min),
            "domainMax": list(self.domain_max),
            "entries": int(self.size ** 3),
            "warnings": list(self.warnings),
        }


@dataclass(frozen=True)
class ColorMatchResult:
    """Result of CIE Lab Cross-Camera Color Match (I-04)."""

    method: str
    strength: float
    source_mean: tuple[float, float, float]
    source_std: tuple[float, float, float]
    target_mean: tuple[float, float, float]
    target_std: tuple[float, float, float]
    matched_rgb: np.ndarray | None = None
    lut_3d: np.ndarray | None = None

    def to_api_dict(self) -> dict[str, Any]:
        return {
            "method": self.method,
            "strength": round(float(self.strength), 4),
            "sourceStats": {
                "mean": [round(float(v), 4) for v in self.source_mean],
                "std": [round(float(v), 4) for v in self.source_std],
            },
            "targetStats": {
                "mean": [round(float(v), 4) for v in self.target_mean],
                "std": [round(float(v), 4) for v in self.target_std],
            },
        }


@dataclass
class ColorGradeFilterResult:
    """Compiled FFmpeg filter chain for a clip's ColorGradeSpec."""

    filters: list[str] = field(default_factory=list)
    staged_files: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)

    @property
    def filter_chain(self) -> str:
        return ",".join(self.filters)


# ---------------------------------------------------------------------------
# .cube 3D LUT Parser & Serializer
# ---------------------------------------------------------------------------


def parse_cube_lut(
    source: str | os.PathLike[str] | bytes,
    *,
    from_text: bool = False,
) -> ParsedCubeLut:
    """Parse and validate an Adobe/Resolve ``.cube`` 3D LUT (up to 65^3).

    Args:
        source: Path to a ``.cube`` file, raw UTF-8 text (when ``from_text=True``),
            or raw bytes.
        from_text: When ``True`` and ``source`` is ``str``, parse directly as file text.
    """
    if isinstance(source, bytes):
        raw_text = source.decode("utf-8", errors="replace")
    elif from_text and isinstance(source, str):
        raw_text = source
    else:
        path = Path(source)
        if not path.is_file():
            raise CubeLutValidationError(f"LUT file not found: {path}")
        raw_text = path.read_text(encoding="utf-8", errors="replace")

    title = "Untitled LUT"
    size = 0
    domain_min: tuple[float, float, float] = (0.0, 0.0, 0.0)
    domain_max: tuple[float, float, float] = (1.0, 1.0, 1.0)
    warnings: list[str] = []
    triplets: list[tuple[float, float, float]] = []

    for line_no, raw_line in enumerate(raw_text.splitlines(), start=1):
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        upper = line.upper()

        if upper.startswith("TITLE"):
            m = _TITLE_RE.match(line)
            if m and m.group(1).strip():
                title = m.group(1).strip()
            continue

        if upper.startswith("LUT_1D_SIZE"):
            raise CubeLutValidationError(
                "1D .cube LUTs are not supported; expected a 3D LUT (LUT_3D_SIZE)."
            )

        if upper.startswith("LUT_3D_SIZE"):
            parts = line.split()
            if len(parts) < 2:
                raise CubeLutValidationError(f"Missing size value in LUT_3D_SIZE at line {line_no}.")
            try:
                parsed_size = int(parts[1])
            except ValueError as exc:
                raise CubeLutValidationError(
                    f"Invalid LUT_3D_SIZE '{parts[1]}' at line {line_no}."
                ) from exc
            if parsed_size < MIN_CUBE_LUT_SIZE or parsed_size > MAX_CUBE_LUT_SIZE:
                raise CubeLutValidationError(
                    f"LUT_3D_SIZE {parsed_size} out of range ({MIN_CUBE_LUT_SIZE}..{MAX_CUBE_LUT_SIZE})."
                )
            size = parsed_size
            continue

        if upper.startswith("DOMAIN_MIN"):
            parts = line.split()[1:]
            if len(parts) != 3:
                raise CubeLutValidationError(f"DOMAIN_MIN requires 3 floats at line {line_no}.")
            try:
                vals = tuple(float(v) for v in parts)
            except ValueError as exc:
                raise CubeLutValidationError(f"Invalid float in DOMAIN_MIN at line {line_no}.") from exc
            if not all(math.isfinite(v) for v in vals):
                raise CubeLutValidationError(f"Non-finite value in DOMAIN_MIN at line {line_no}.")
            domain_min = (vals[0], vals[1], vals[2])
            continue

        if upper.startswith("DOMAIN_MAX"):
            parts = line.split()[1:]
            if len(parts) != 3:
                raise CubeLutValidationError(f"DOMAIN_MAX requires 3 floats at line {line_no}.")
            try:
                vals = tuple(float(v) for v in parts)
            except ValueError as exc:
                raise CubeLutValidationError(f"Invalid float in DOMAIN_MAX at line {line_no}.") from exc
            if not all(math.isfinite(v) for v in vals):
                raise CubeLutValidationError(f"Non-finite value in DOMAIN_MAX at line {line_no}.")
            domain_max = (vals[0], vals[1], vals[2])
            continue

        if upper.startswith(("LUT_3D_INPUT_RANGE", "LUT_1D_INPUT_RANGE")):
            warnings.append(f"Ignored optional directive at line {line_no}.")
            continue

        parts = line.split()
        if len(parts) >= 3:
            try:
                r, g, b = float(parts[0]), float(parts[1]), float(parts[2])
            except ValueError as exc:
                raise CubeLutValidationError(
                    f"Non-numeric RGB triplet at line {line_no}: {line!r}"
                ) from exc
            if not (math.isfinite(r) and math.isfinite(g) and math.isfinite(b)):
                raise CubeLutValidationError(f"Non-finite RGB value at line {line_no}.")
            triplets.append((r, g, b))
        else:
            raise CubeLutValidationError(f"Unrecognized line {line_no} in .cube LUT: {line!r}")

    if size < MIN_CUBE_LUT_SIZE:
        raise CubeLutValidationError("Missing LUT_3D_SIZE header in .cube file.")

    for d_min, d_max in zip(domain_min, domain_max):
        if d_max <= d_min:
            raise CubeLutValidationError("DOMAIN_MAX must be strictly greater than DOMAIN_MIN.")

    expected_count = size ** 3
    if len(triplets) != expected_count:
        raise CubeLutValidationError(
            f"Expected {expected_count} RGB triplets for {size}^3 LUT, found {len(triplets)}."
        )

    table = np.asarray(triplets, dtype=np.float32).reshape((size, size, size, 3))
    return ParsedCubeLut(
        title=title,
        size=size,
        domain_min=domain_min,
        domain_max=domain_max,
        table=table,
        warnings=tuple(warnings),
    )


def serialize_cube_lut(
    table: np.ndarray,
    *,
    title: str = "IMAGEX Studio LUT",
    domain_min: tuple[float, float, float] = (0.0, 0.0, 0.0),
    domain_max: tuple[float, float, float] = (1.0, 1.0, 1.0),
) -> str:
    """Serialize a `(size, size, size, 3)` float array into standard `.cube` format."""
    arr = np.asarray(table, dtype=np.float32)
    if arr.ndim != 4 or arr.shape[3] != 3 or arr.shape[0] != arr.shape[1] or arr.shape[1] != arr.shape[2]:
        raise CubeLutValidationError(f"Expected 3D LUT shape (N, N, N, 3), got {arr.shape}.")
    size = int(arr.shape[0])
    if size < MIN_CUBE_LUT_SIZE or size > MAX_CUBE_LUT_SIZE:
        raise CubeLutValidationError(f"LUT size {size} out of bounds ({MIN_CUBE_LUT_SIZE}..{MAX_CUBE_LUT_SIZE}).")

    clean_title = title.replace('"', "").replace("\n", " ").strip() or "IMAGEX Studio LUT"
    lines = [
        f'TITLE "{clean_title}"',
        f"LUT_3D_SIZE {size}",
        f"DOMAIN_MIN {domain_min[0]:.6f} {domain_min[1]:.6f} {domain_min[2]:.6f}",
        f"DOMAIN_MAX {domain_max[0]:.6f} {domain_max[1]:.6f} {domain_max[2]:.6f}",
    ]
    flat = np.clip(arr, 0.0, 1.0).reshape((-1, 3))
    lines.extend(f"{r:.6f} {g:.6f} {b:.6f}" for r, g, b in flat)
    return "\n".join(lines) + "\n"


# ---------------------------------------------------------------------------
# CIE Lab Color Space & Cross-Camera Color Match (I-04) — Pure NumPy
# ---------------------------------------------------------------------------

_SRGB_TO_XYZ = np.array(
    [
        [0.4124564, 0.3575761, 0.1804375],
        [0.2126729, 0.7151522, 0.0721750],
        [0.0193339, 0.1191920, 0.9503041],
    ],
    dtype=np.float64,
)

_XYZ_TO_SRGB = np.array(
    [
        [3.2404542, -1.5371385, -0.4985314],
        [-0.9692660, 1.8760108, 0.0415560],
        [0.0556434, -0.2040259, 1.0572252],
    ],
    dtype=np.float64,
)

_D65_WHITE = np.array([0.95047, 1.00000, 1.08883], dtype=np.float64)


def _normalize_rgb_array(rgb: np.ndarray) -> np.ndarray:
    """Accept uint8 (0..255) or float (0..1) RGB arrays of shape (..., 3) and return float64 in [0, 1]."""
    arr = np.asarray(rgb)
    if arr.ndim < 2 or arr.shape[-1] < 3:
        raise ValueError(f"Expected RGB array with last dimension >= 3, got shape {arr.shape}.")
    arr = arr[..., :3]
    if np.issubdtype(arr.dtype, np.integer) or float(np.nanmax(arr)) > 1.5:
        out = arr.astype(np.float64) / 255.0
    else:
        out = arr.astype(np.float64)
    return np.clip(np.nan_to_num(out, nan=0.0, posinf=1.0, neginf=0.0), 0.0, 1.0)


def srgb_to_lab(rgb: np.ndarray) -> np.ndarray:
    """Convert sRGB array in [0, 1] (or uint8 [0, 255]) to CIE L*a*b* (D65) in pure NumPy."""
    srgb = _normalize_rgb_array(rgb)
    linear = np.where(
        srgb <= 0.04045,
        srgb / 12.92,
        np.power((srgb + 0.055) / 1.055, 2.4),
    )
    xyz = linear @ _SRGB_TO_XYZ.T
    xyz_norm = xyz / _D65_WHITE

    delta = 6.0 / 29.0
    delta3 = delta ** 3
    f = np.where(
        xyz_norm > delta3,
        np.cbrt(np.maximum(xyz_norm, 1e-12)),
        xyz_norm / (3.0 * delta * delta) + (4.0 / 29.0),
    )

    L = 116.0 * f[..., 1] - 16.0
    a = 500.0 * (f[..., 0] - f[..., 1])
    b = 200.0 * (f[..., 1] - f[..., 2])
    return np.stack([L, a, b], axis=-1)


def lab_to_srgb(lab: np.ndarray) -> np.ndarray:
    """Convert CIE L*a*b* (D65) array to sRGB float64 in [0, 1] in pure NumPy."""
    lab_arr = np.asarray(lab, dtype=np.float64)
    fy = (lab_arr[..., 0] + 16.0) / 116.0
    fx = lab_arr[..., 1] / 500.0 + fy
    fz = fy - lab_arr[..., 2] / 200.0

    delta = 6.0 / 29.0
    f_stack = np.stack([fx, fy, fz], axis=-1)
    xyz_norm = np.where(
        f_stack > delta,
        f_stack ** 3,
        3.0 * (delta ** 2) * (f_stack - 4.0 / 29.0),
    )
    xyz = xyz_norm * _D65_WHITE
    linear = np.maximum(xyz @ _XYZ_TO_SRGB.T, 0.0)
    srgb = np.where(
        linear <= 0.0031308,
        linear * 12.92,
        1.055 * np.power(np.maximum(linear, 1e-12), 1.0 / 2.4) - 0.055,
    )
    return np.clip(srgb, 0.0, 1.0)


def _match_channel_histogram_1d(src: np.ndarray, dst: np.ndarray, bins: int = 256) -> np.ndarray:
    """Piecewise quantile/CDF matching for a single Lab channel in pure NumPy."""
    quantiles = np.linspace(0.0, 1.0, bins)
    src_q = np.quantile(src, quantiles)
    dst_q = np.quantile(dst, quantiles)
    # Guard flat source quantiles
    if float(src_q[-1] - src_q[0]) < 1e-6:
        return np.full_like(src, float(np.mean(dst)))
    return np.interp(src, src_q, dst_q)


def compute_color_match_lab(
    source_rgb: np.ndarray,
    target_rgb: np.ndarray,
    *,
    strength: float = 1.0,
    method: str = "reinhard_lab",
    return_matched_image: bool = False,
    export_lut_size: int | None = None,
) -> ColorMatchResult:
    """Cross-Camera Color Match (I-04) in CIE Lab space using pure NumPy.

    Args:
        source_rgb: Source image/sample RGB array `(..., 3)` (uint8 0..255 or float 0..1).
        target_rgb: Target/reference RGB array `(..., 3)` (uint8 0..255 or float 0..1).
        strength: Transfer strength clamped to `[0.0, 1.0]`.
        method: ``"reinhard_lab"`` (mean/std transfer) or ``"moment_lab"`` (quantile/CDF
            histogram + moment matching).
        return_matched_image: When ``True``, populates ``matched_rgb`` (float32 in `[0, 1]`).
        export_lut_size: Optional 3D LUT grid size (e.g. 17 or 33) to bake the transform.
    """
    if method not in ("reinhard_lab", "moment_lab"):
        raise ValueError(f"Unsupported color match method: {method!r}. Use 'reinhard_lab' or 'moment_lab'.")

    clamped_strength = float(np.clip(strength, 0.0, 1.0))
    src_norm = _normalize_rgb_array(source_rgb)
    dst_norm = _normalize_rgb_array(target_rgb)

    src_lab = srgb_to_lab(src_norm)
    dst_lab = srgb_to_lab(dst_norm)

    src_flat = src_lab.reshape((-1, 3))
    dst_flat = dst_lab.reshape((-1, 3))

    src_mean = np.mean(src_flat, axis=0)
    src_std = np.std(src_flat, axis=0)
    dst_mean = np.mean(dst_flat, axis=0)
    dst_std = np.std(dst_flat, axis=0)

    safe_src_std = np.where(src_std < 1e-4, 1.0, src_std)
    scale_ratio = np.where(src_std < 1e-4, 1.0, dst_std / safe_src_std)

    matched_rgb_out: np.ndarray | None = None
    if return_matched_image:
        if method == "reinhard_lab":
            transferred = (src_lab - src_mean) * scale_ratio + dst_mean
        else:
            # Hybrid moment + quantile CDF matching per Lab channel
            reinhard = (src_lab - src_mean) * scale_ratio + dst_mean
            cdf_matched = np.empty_like(src_lab)
            for ch in range(3):
                mapped = _match_channel_histogram_1d(src_flat[:, ch], dst_flat[:, ch])
                cdf_matched[..., ch] = mapped.reshape(src_lab.shape[:-1])
            transferred = 0.5 * reinhard + 0.5 * cdf_matched

        transferred[..., 0] = np.clip(transferred[..., 0], 0.0, 100.0)
        transferred_rgb = lab_to_srgb(transferred)
        blended = (1.0 - clamped_strength) * src_norm + clamped_strength * transferred_rgb
        matched_rgb_out = np.clip(blended, 0.0, 1.0).astype(np.float32)

    lut_3d_out: np.ndarray | None = None
    if export_lut_size is not None:
        size = int(export_lut_size)
        if size < MIN_CUBE_LUT_SIZE or size > MAX_CUBE_LUT_SIZE:
            raise ValueError(f"export_lut_size {size} must be in {MIN_CUBE_LUT_SIZE}..{MAX_CUBE_LUT_SIZE}.")
        axis = np.linspace(0.0, 1.0, size, dtype=np.float64)
        # Standard .cube layout: R varies fastest, then G, then B -> indexing (b, g, r, 3)
        bb, gg, rr = np.meshgrid(axis, axis, axis, indexing="ij")
        grid_rgb = np.stack([rr, gg, bb], axis=-1)
        grid_lab = srgb_to_lab(grid_rgb)
        if method == "reinhard_lab":
            grid_transferred = (grid_lab - src_mean) * scale_ratio + dst_mean
        else:
            reinhard_grid = (grid_lab - src_mean) * scale_ratio + dst_mean
            cdf_grid = np.empty_like(grid_lab)
            for ch in range(3):
                q = np.linspace(0.0, 1.0, 128)
                sq = np.quantile(src_flat[:, ch], q)
                dq = np.quantile(dst_flat[:, ch], q)
                if float(sq[-1] - sq[0]) < 1e-6:
                    cdf_grid[..., ch] = reinhard_grid[..., ch]
                else:
                    cdf_grid[..., ch] = np.interp(grid_lab[..., ch], sq, dq)
            grid_transferred = 0.5 * reinhard_grid + 0.5 * cdf_grid
        grid_transferred[..., 0] = np.clip(grid_transferred[..., 0], 0.0, 100.0)
        grid_matched_rgb = lab_to_srgb(grid_transferred)
        lut_3d_out = np.clip(
            (1.0 - clamped_strength) * grid_rgb + clamped_strength * grid_matched_rgb,
            0.0,
            1.0,
        ).astype(np.float32)

    return ColorMatchResult(
        method=method,
        strength=clamped_strength,
        source_mean=(float(src_mean[0]), float(src_mean[1]), float(src_mean[2])),
        source_std=(float(src_std[0]), float(src_std[1]), float(src_std[2])),
        target_mean=(float(dst_mean[0]), float(dst_mean[1]), float(dst_mean[2])),
        target_std=(float(dst_std[0]), float(dst_std[1]), float(dst_std[2])),
        matched_rgb=matched_rgb_out,
        lut_3d=lut_3d_out,
    )


# ---------------------------------------------------------------------------
# FFmpeg Filter Builder (`eq`, `colorbalance`, `curves`, `hue`, `lut3d`)
# ---------------------------------------------------------------------------


def _clamp(value: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, float(value)))


def _format_curve_points_ffmpeg(points: Sequence[Mapping[str, Any]] | None) -> str | None:
    """Format curve control points for FFmpeg `curves` filter (`x0/y0 x1/y1 ...`)."""
    if not points:
        return None
    cleaned: list[tuple[float, float]] = []
    for pt in points:
        try:
            x = _clamp(float(pt.get("x", 0.0)), 0.0, 1.0)
            y = _clamp(float(pt.get("y", 0.0)), 0.0, 1.0)
            cleaned.append((x, y))
        except (TypeError, ValueError):
            continue
    if len(cleaned) < 2:
        return None
    cleaned.sort(key=lambda item: item[0])
    # Deduplicate near-identical x values to avoid FFmpeg curves rejection
    deduped: list[tuple[float, float]] = []
    for x, y in cleaned:
        if deduped and abs(x - deduped[-1][0]) < 1e-4:
            deduped[-1] = (x, y)
        else:
            deduped.append((x, y))
    if len(deduped) < 2:
        return None
    # Skip identity curve [(0,0), (1,1)]
    if (
        len(deduped) == 2
        and abs(deduped[0][0]) < 1e-4
        and abs(deduped[0][1]) < 1e-4
        and abs(deduped[1][0] - 1.0) < 1e-4
        and abs(deduped[1][1] - 1.0) < 1e-4
    ):
        return None
    return " ".join(f"{x:.4f}/{y:.4f}" for x, y in deduped)


def build_color_grade_filters(
    grade: Mapping[str, Any] | None,
    *,
    staging: AsciiSafeStaging | None = None,
    luts_root: str | os.PathLike[str] | None = None,
    pad_prefix: str = "cg",
) -> ColorGradeFilterResult:
    """Compile a `ColorGradeSpec` dict into a deterministic FFmpeg video filter list.

    Order of filters:
      1. `eq` (exposure/brightness, contrast, saturation)
      2. `colorbalance` (Lift/Gamma/Gain wheels + temperature/tint)
      3. `curves` (Master Luma, Red, Green, Blue)
      4. `hue` (aggregate HSL hue shift & saturation bias)
      5. `lut3d` (staged via `AsciiSafeStaging` + `escape_ffmpeg_filter_path` for RT-T04)
    """
    result = ColorGradeFilterResult()
    if not grade or not grade.get("enabled", True):
        return result

    primary = grade.get("primary") or {}
    wheels = grade.get("wheels") or {}
    hsl = grade.get("hsl") or {}
    curves = grade.get("curves") or {}
    lut_spec = grade.get("lut") or None

    # 1. `eq` filter (brightness, contrast, saturation, gamma from offset)
    exposure = _clamp(float(primary.get("exposure", 0.0)), -3.0, 3.0)
    contrast_pct = _clamp(float(primary.get("contrast", 0.0)), -100.0, 100.0)
    sat_pct = _clamp(float(primary.get("saturation", 0.0)), -100.0, 100.0)
    vibrance_pct = _clamp(float(primary.get("vibrance", 0.0)), -100.0, 100.0)
    offset_wheel = wheels.get("offset") or {}
    offset_luma = _clamp(float(offset_wheel.get("luma", 0.0)), -1.0, 1.0)

    eq_brightness = _clamp((exposure / 3.0) * 0.45 + offset_luma * 0.25, -1.0, 1.0)
    eq_contrast = _clamp(1.0 + (contrast_pct / 100.0) * 0.75, 0.1, 2.5)
    eq_saturation = _clamp(1.0 + (sat_pct / 100.0) + (vibrance_pct / 100.0) * 0.35, 0.0, 3.0)

    if (
        abs(eq_brightness) > 1e-4
        or abs(eq_contrast - 1.0) > 1e-4
        or abs(eq_saturation - 1.0) > 1e-4
    ):
        result.filters.append(
            f"eq=brightness={eq_brightness:.4f}:contrast={eq_contrast:.4f}:saturation={eq_saturation:.4f}"
        )

    # 2. `colorbalance` filter (Lift -> shadows, Gamma -> midtones, Gain -> highlights + Temp/Tint)
    lift = wheels.get("lift") or {}
    gamma = wheels.get("gamma") or {}
    gain = wheels.get("gain") or {}
    temp = _clamp(float(primary.get("temperature", 0.0)), -100.0, 100.0) / 100.0
    tint = _clamp(float(primary.get("tint", 0.0)), -100.0, 100.0) / 100.0

    rs = _clamp(float(lift.get("r", 0.0)) * 0.5 + float(lift.get("luma", 0.0)) * 0.25, -1.0, 1.0)
    gs = _clamp(float(lift.get("g", 0.0)) * 0.5 + float(lift.get("luma", 0.0)) * 0.25, -1.0, 1.0)
    bs = _clamp(float(lift.get("b", 0.0)) * 0.5 + float(lift.get("luma", 0.0)) * 0.25, -1.0, 1.0)

    rm = _clamp(float(gamma.get("r", 0.0)) * 0.5 + temp * 0.25 - tint * 0.1, -1.0, 1.0)
    gm = _clamp(float(gamma.get("g", 0.0)) * 0.5 + tint * 0.22, -1.0, 1.0)
    bm = _clamp(float(gamma.get("b", 0.0)) * 0.5 - temp * 0.25 - tint * 0.1, -1.0, 1.0)

    rh = _clamp(float(gain.get("r", 0.0)) * 0.5 + float(gain.get("luma", 0.0)) * 0.25, -1.0, 1.0)
    gh = _clamp(float(gain.get("g", 0.0)) * 0.5 + float(gain.get("luma", 0.0)) * 0.25, -1.0, 1.0)
    bh = _clamp(float(gain.get("b", 0.0)) * 0.5 + float(gain.get("luma", 0.0)) * 0.25, -1.0, 1.0)

    cb_values = (rs, gs, bs, rm, gm, bm, rh, gh, bh)
    if any(abs(v) > 1e-4 for v in cb_values):
        result.filters.append(
            f"colorbalance=rs={rs:.4f}:gs={gs:.4f}:bs={bs:.4f}:"
            f"rm={rm:.4f}:gm={gm:.4f}:bm={bm:.4f}:"
            f"rh={rh:.4f}:gh={gh:.4f}:bh={bh:.4f}"
        )

    # 3. `curves` filter (master, r, g, b)
    curve_parts: list[str] = []
    for spec_key, ff_key in (("luma", "master"), ("r", "r"), ("g", "g"), ("b", "b")):
        formatted = _format_curve_points_ffmpeg(curves.get(spec_key))
        if formatted:
            curve_parts.append(f"{ff_key}='{formatted}'")
    if curve_parts:
        result.filters.append("curves=" + ":".join(curve_parts))

    # 4. `hue` filter (aggregate shift from 8-channel HSL adjustments)
    if isinstance(hsl, Mapping) and hsl:
        hue_shifts: list[float] = []
        sat_shifts: list[float] = []
        lum_shifts: list[float] = []
        for ch in HSL_CHANNELS:
            ch_adj = hsl.get(ch)
            if not isinstance(ch_adj, Mapping):
                continue
            h_val = float(ch_adj.get("hue", 0.0))
            s_val = float(ch_adj.get("saturation", 0.0))
            l_val = float(ch_adj.get("luminance", 0.0))
            if abs(h_val) > 1e-4:
                hue_shifts.append(h_val)
            if abs(s_val) > 1e-4:
                sat_shifts.append(s_val)
            if abs(l_val) > 1e-4:
                lum_shifts.append(l_val)

        if hue_shifts or sat_shifts or lum_shifts:
            avg_hue = _clamp(sum(hue_shifts) / max(1, len(hue_shifts)), -180.0, 180.0) if hue_shifts else 0.0
            avg_sat = _clamp(1.0 + (sum(sat_shifts) / max(1, len(sat_shifts))) / 100.0, 0.0, 3.0) if sat_shifts else 1.0
            avg_lum = _clamp((sum(lum_shifts) / max(1, len(lum_shifts))) / 100.0 * 0.5, -1.0, 1.0) if lum_shifts else 0.0
            result.filters.append(f"hue=h={avg_hue:.3f}:s={avg_sat:.4f}:b={avg_lum:.4f}")

    # 5. `lut3d` filter with RT-T04 AsciiSafeStaging + escape_ffmpeg_filter_path
    if isinstance(lut_spec, Mapping) and lut_spec.get("enabled", True):
        intensity = _clamp(float(lut_spec.get("intensity", 1.0)), 0.0, 1.0)
        raw_lut_path = lut_spec.get("path") or lut_spec.get("filename")
        if raw_lut_path and intensity > 1e-4:
            candidate_path: Path | None = None
            raw_str = str(raw_lut_path)
            if luts_root is not None and not Path(raw_str).is_absolute():
                candidate_path = safe_resolve_under(luts_root, raw_str)
            else:
                candidate_path = Path(raw_str)

            if not candidate_path.is_file():
                raise FileNotFoundError(f"LUT .cube file not found: {candidate_path}")

            # Validate LUT syntax before invoking FFmpeg
            parse_cube_lut(candidate_path)

            if staging is not None:
                staged_lut = staging.stage_file(candidate_path, force=True)
            else:
                # Always stage through AsciiSafeStaging when hostile characters or non-ASCII exist
                temp_staging = AsciiSafeStaging(auto_cleanup=False)
                staged_lut = temp_staging.stage_file(candidate_path, force=True)

            result.staged_files.append(str(staged_lut))
            escaped_lut = escape_ffmpeg_filter_path(staged_lut)
            lut_filter = f"lut3d=file='{escaped_lut}':interp=tetrahedral"

            if intensity >= 0.999:
                result.filters.append(lut_filter)
            else:
                # Linear intensity blend in FFmpeg using split + blend
                w = intensity
                inv = 1.0 - w
                safe_pfx = re.sub(r"[^a-zA-Z0-9_]", "_", pad_prefix or "cg")
                result.filters.append(
                    f"split[{safe_pfx}_orig][{safe_pfx}_lut];"
                    f"[{safe_pfx}_lut]{lut_filter}[{safe_pfx}_graded];"
                    f"[{safe_pfx}_orig][{safe_pfx}_graded]blend=all_expr='A*{inv:.4f}+B*{w:.4f}'"
                )

    return result
