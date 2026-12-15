"""Pure FFmpeg filter plugin for clip stabilization (`vidstabtransform`).

Designed as an isolated plugin under the `src.server.studio.filters` namespace package
(no `__init__.py` in Phase A) for seamless wiring into `ffmpeg_compiler.py` in Phase B.

Guarantees `RT-T04` compliance by staging `.trf` files through `AsciiSafeStaging`
and escaping paths with `escape_ffmpeg_filter_path`.
"""
from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
import os
from pathlib import Path
from typing import Any, Literal

from src.server.studio.fs_utils import safe_resolve_under
from src.server.studio.scene_tracker import (
    get_stabilize_cache_dir,
    validate_stab_id,
)
from src.server.studio.staging_utils import (
    AsciiSafeStaging,
    escape_ffmpeg_filter_path,
    needs_staging,
)

StabilizeCropMode = Literal["keep", "black"]
StabilizeInterpolMode = Literal["no", "linear", "bilinear", "bicubic"]


@dataclass(slots=True)
class StabilizeClipConfig:
    """Per-clip stabilization settings consumed by the FFmpeg filter compiler."""

    stab_id: str | None = None
    trf_path: str | None = None
    smoothing: int = 10
    zoom: float = 0.0
    optzoom: int = 1
    crop: StabilizeCropMode = "keep"
    tripod: bool = False
    interpol: StabilizeInterpolMode = "bilinear"
    unsharp: bool = False
    unsharp_luma_amount: float = 0.8
    enabled: bool = True

    def __post_init__(self) -> None:
        self.smoothing = max(0, min(60, int(self.smoothing)))
        self.zoom = max(-50.0, min(50.0, float(self.zoom)))
        self.optzoom = max(0, min(2, int(self.optzoom)))
        crop_val = str(self.crop).strip().lower()
        if crop_val not in ("keep", "black"):
            raise ValueError(f"crop must be 'keep' or 'black', got {self.crop!r}")
        self.crop = crop_val  # type: ignore[assignment]
        interp_val = str(self.interpol).strip().lower()
        if interp_val not in ("no", "linear", "bilinear", "bicubic"):
            raise ValueError(f"interpol must be no|linear|bilinear|bicubic, got {self.interpol!r}")
        self.interpol = interp_val  # type: ignore[assignment]
        self.tripod = bool(self.tripod)
        self.unsharp = bool(self.unsharp)
        self.unsharp_luma_amount = max(0.0, min(2.0, float(self.unsharp_luma_amount)))
        self.enabled = bool(self.enabled)
        if self.stab_id is not None:
            self.stab_id = validate_stab_id(self.stab_id)

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> StabilizeClipConfig:
        """Accept either snake_case or camelCase clip stabilization dictionaries."""
        stab_id = data.get("stab_id") if "stab_id" in data else data.get("stabId")
        trf_path = data.get("trf_path") if "trf_path" in data else data.get("trfPath")
        optzoom = data.get("optzoom") if "optzoom" in data else data.get("optZoom", 1)
        unsharp_amt = (
            data.get("unsharp_luma_amount")
            if "unsharp_luma_amount" in data
            else data.get("unsharpLumaAmount", 0.8)
        )
        return cls(
            stab_id=str(stab_id) if stab_id else None,
            trf_path=str(trf_path) if trf_path else None,
            smoothing=int(data.get("smoothing", 10)),
            zoom=float(data.get("zoom", 0.0)),
            optzoom=int(optzoom),
            crop=str(data.get("crop", "keep")),  # type: ignore[arg-type]
            tripod=bool(data.get("tripod", False)),
            interpol=str(data.get("interpol", "bilinear")),  # type: ignore[arg-type]
            unsharp=bool(data.get("unsharp", False)),
            unsharp_luma_amount=float(unsharp_amt),
            enabled=bool(data.get("enabled", True)),
        )


def resolve_trf_path(
    config: StabilizeClipConfig,
    *,
    base_dir: str | os.PathLike[str] | None = None,
) -> Path:
    """Resolve the `.trf` path from `config.trf_path` or `config.stab_id`."""
    if config.trf_path:
        return Path(config.trf_path).resolve()
    if config.stab_id:
        valid_id = validate_stab_id(config.stab_id)
        cache_dir = get_stabilize_cache_dir(base_dir=base_dir)
        return safe_resolve_under(cache_dir, f"{valid_id}.trf")
    raise ValueError("StabilizeClipConfig requires either 'trf_path' or 'stab_id'.")


def build_stabilize_filter(
    config: StabilizeClipConfig | Mapping[str, Any],
    *,
    staging: AsciiSafeStaging | None = None,
    base_dir: str | os.PathLike[str] | None = None,
    validate_exists: bool = True,
) -> str:
    """Compile a clip stabilization config into an FFmpeg `vidstabtransform` filter expression.

    When `staging` is provided, the `.trf` file is always staged via `staging.stage_file(..., force=True)`
    before calling `escape_ffmpeg_filter_path`. If `staging` is omitted and the `.trf` path contains
    hostile characters (`needs_staging`), an `AsciiSafeStaging(auto_cleanup=False)` stages it safely.
    """
    cfg = config if isinstance(config, StabilizeClipConfig) else StabilizeClipConfig.from_dict(config)
    if not cfg.enabled:
        return ""

    trf_path = resolve_trf_path(cfg, base_dir=base_dir)
    if validate_exists and (not trf_path.exists() or not trf_path.is_file()):
        raise FileNotFoundError(f"Stabilization .trf file not found: {trf_path}")

    effective_trf = trf_path
    if staging is not None and trf_path.exists():
        effective_trf = staging.stage_file(trf_path, force=True)
    elif trf_path.exists() and needs_staging(trf_path):
        ephemeral_staging = AsciiSafeStaging(base_dir=base_dir, auto_cleanup=False)
        effective_trf = ephemeral_staging.stage_file(trf_path, force=True)

    escaped_trf = escape_ffmpeg_filter_path(effective_trf)
    tripod_int = 1 if cfg.tripod else 0

    parts = [
        f"vidstabtransform=input={escaped_trf}"
        f":smoothing={cfg.smoothing}"
        f":zoom={cfg.zoom:g}"
        f":optzoom={cfg.optzoom}"
        f":crop={cfg.crop}"
        f":interpol={cfg.interpol}"
        f":tripod={tripod_int}"
    ]

    if cfg.unsharp and cfg.unsharp_luma_amount > 0.0:
        luma = cfg.unsharp_luma_amount
        chroma = round(luma * 0.5, 2)
        parts.append(f"unsharp=5:5:{luma:.2f}:3:3:{chroma:.2f}")

    return ",".join(parts)


class StabilizeFilterPlugin:
    """Stateless plugin wrapper for Phase B `ffmpeg_compiler.py` integration."""

    name: str = "stabilize"

    def compile(
        self,
        config: StabilizeClipConfig | Mapping[str, Any],
        *,
        staging: AsciiSafeStaging | None = None,
        base_dir: str | os.PathLike[str] | None = None,
        validate_exists: bool = True,
    ) -> str:
        return build_stabilize_filter(
            config,
            staging=staging,
            base_dir=base_dir,
            validate_exists=validate_exists,
        )


__all__ = [
    "StabilizeClipConfig",
    "StabilizeCropMode",
    "StabilizeFilterPlugin",
    "StabilizeInterpolMode",
    "build_stabilize_filter",
    "resolve_trf_path",
]
