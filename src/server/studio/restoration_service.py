"""Restoration, Preview Sample Cache (3s), Tiled HD AI Upscale & RIFE Hook for IMAGEX Studio.

Implements Sprint 3 WS3 (F3):
- 3-second MP4 preview sample cache keyed by SHA-256 ``sample_hash`` under
  ``data/studio/cache/restoration/<sample_hash>.mp4`` using ``AsciiSafeStaging``
  and ``atomic_replace_win32``.
- HD AI Upscale / Enhancer (``Real-ESRGAN`` / ``2x-SPAN`` ONNX) with ``256x256``
  tiling, ``16px`` overlap, and linear border feathering in pure NumPy + optional
  ``onnxruntime`` session.
- Strict model verification via ``src/server/studio/model_registry.py`` with
  explicit graceful fallback (``fallbackUsed: true`` + ``reason``) to Fast Enhancer
  (``unsharp`` + ``hqdn3d`` + ``lanczos``) when the ONNX model is not installed.
- RIFE ONNX optical flow hook with deterministic fallback to FFmpeg ``minterpolate`` MCI.

Zero ``torch``, ``scipy``, or ``numba`` dependencies.
"""
from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
from typing import Any
import uuid

import numpy as np

from src.server.studio.filters.restoration_speed_filter import (
    EnhancerSpec,
    OpticalFlowSpec,
    RestorationSpeedConfig,
    build_fast_enhancer_filter,
    build_optical_flow_filter,
    build_restoration_speed_filters,
    parse_restoration_speed_config,
)
from src.server.studio.fs_utils import (
    atomic_replace_win32,
    build_isolated_subprocess_env,
    get_studio_root,
    safe_resolve_under,
)
from src.server.studio.model_registry import (
    MODEL_REGISTRY,
    ModelIntegrityError,
    ModelSpec,
    get_model_spec,
    verify_model_file,
)
from src.server.studio.staging_utils import AsciiSafeStaging

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

SAMPLE_HASH_RE = re.compile(r"^[a-f0-9]{16,64}$")
MAX_PREVIEW_DURATION_SEC: float = 3.0
DEFAULT_TILE_SIZE: int = 256
DEFAULT_TILE_OVERLAP: int = 16

DEFAULT_AI_UPSCALE_MODEL_ID = "span-x2-fp16"
DEFAULT_RIFE_MODEL_ID = "rife-v4.15-lite-onnx"

SUPPORTED_UPSCALE_MODEL_IDS: tuple[str, ...] = (
    "span-x2-fp16",
    "realesrgan-compact-x2-int8",
    "swinir-tiny-x2-fp16",
    "realesrgan-x4plus-onnx",
)

SUPPORTED_IMAGE_EXTENSIONS: frozenset[str] = frozenset(
    {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".tif", ".tiff"}
)


class RestorationServiceError(RuntimeError):
    """Raised when preview sample generation or restoration processing fails."""

    def __init__(self, message: str, *, code: str = "RESTORATION_FAILED", stderr: str = "") -> None:
        super().__init__(message)
        self.code = code
        self.stderr = stderr


# ---------------------------------------------------------------------------
# Dataclasses
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ModelAvailability:
    model_id: str
    installed: bool
    verified: bool
    runtime_available: bool
    file_path: Path | None
    reason: str
    code: str

    @property
    def ready(self) -> bool:
        return self.installed and self.verified and self.runtime_available

    def to_dict(self) -> dict[str, Any]:
        return {
            "modelId": self.model_id,
            "installed": self.installed,
            "verified": self.verified,
            "runtimeAvailable": self.runtime_available,
            "ready": self.ready,
            "code": self.code,
            "reason": self.reason,
        }


@dataclass(frozen=True)
class OpticalFlowResolution:
    requested_mode: str
    effective_mode: str
    filter_expr: str
    rife_hook_active: bool
    fallback_used: bool
    reason: str | None
    model_status: ModelAvailability | None

    def to_dict(self) -> dict[str, Any]:
        return {
            "requestedMode": self.requested_mode,
            "effectiveMode": self.effective_mode,
            "filterExpr": self.filter_expr,
            "rifeHookActive": self.rife_hook_active,
            "fallbackUsed": self.fallback_used,
            "reason": self.reason,
            "modelStatus": self.model_status.to_dict() if self.model_status else None,
        }


@dataclass(frozen=True)
class PreviewSampleResult:
    sample_hash: str
    preview_url: str
    file_path: Path
    cached: bool
    duration_sec: float
    filter_chain: str
    audio_filter_chain: str
    fallback_notes: tuple[str, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "sampleHash": self.sample_hash,
            "previewUrl": self.preview_url,
            "cached": self.cached,
            "durationSec": round(self.duration_sec, 3),
            "filterChain": self.filter_chain,
            "audioFilterChain": self.audio_filter_chain,
            "fallbackNotes": list(self.fallback_notes),
        }


@dataclass(frozen=True)
class EnhanceResult:
    ok: bool
    mode_requested: str
    mode_used: str
    fallback_used: bool
    reason: str | None
    output_path: Path
    filter_chain: str
    tiling: dict[str, Any] | None
    model_status: ModelAvailability | None

    def to_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "modeRequested": self.mode_requested,
            "modeUsed": self.mode_used,
            "fallbackUsed": self.fallback_used,
            "reason": self.reason,
            "outputPath": str(self.output_path),
            "filterChain": self.filter_chain,
            "tiling": self.tiling,
            "modelStatus": self.model_status.to_dict() if self.model_status else None,
        }


# ---------------------------------------------------------------------------
# Path & Binary Helpers
# ---------------------------------------------------------------------------


def get_restoration_cache_dir(base_dir: str | os.PathLike[str] | None = None) -> Path:
    """Return ``data/studio/cache/restoration`` and ensure it exists."""
    cache_dir = get_studio_root(base_dir) / "cache" / "restoration"
    cache_dir.mkdir(parents=True, exist_ok=True)
    return cache_dir


def resolve_preview_sample_path(
    sample_hash: str,
    *,
    base_dir: str | os.PathLike[str] | None = None,
) -> Path:
    """Strictly validate ``sample_hash`` and resolve ``<cache>/restoration/<sample_hash>.mp4``."""
    if not isinstance(sample_hash, str) or not SAMPLE_HASH_RE.fullmatch(sample_hash):
        raise ValueError("Invalid sample_hash: expected 16 to 64 lowercase hexadecimal characters.")
    cache_dir = get_restoration_cache_dir(base_dir)
    return safe_resolve_under(cache_dir, f"{sample_hash}.mp4")


def _resolve_ffmpeg_bin(base_dir: str | os.PathLike[str] | None = None) -> str:
    try:
        from src.server.studio import codec_probe

        resolved = codec_probe.resolve_ffmpeg_binaries(base_dir=base_dir)
        if resolved.ffmpeg_path:
            return str(resolved.ffmpeg_path)
    except Exception:
        pass
    ffmpeg_bin = shutil.which("ffmpeg")
    if not ffmpeg_bin:
        raise RestorationServiceError("FFmpeg binary not found on system.", code="FFMPEG_NOT_FOUND")
    return ffmpeg_bin


def _has_onnxruntime() -> bool:
    try:
        import onnxruntime  # noqa: F401

        return True
    except Exception:
        return False


# ---------------------------------------------------------------------------
# Model Registry & RIFE Hook
# ---------------------------------------------------------------------------


def check_model_availability(
    model_id: str,
    *,
    base_dir: str | os.PathLike[str] | None = None,
    registry: Mapping[str, ModelSpec] | None = None,
) -> ModelAvailability:
    """Check whether an ONNX model is installed in ``data/studio/models/`` and passes SHA-256 verification."""
    spec = get_model_spec(model_id, registry=registry if registry is not None else MODEL_REGISTRY)
    runtime_ok = _has_onnxruntime()
    if spec is None:
        return ModelAvailability(
            model_id=model_id,
            installed=False,
            verified=False,
            runtime_available=runtime_ok,
            file_path=None,
            code="MODEL_NOT_FOUND",
            reason=f"Model '{model_id}' is not registered in models_manifest.json.",
        )

    models_dir = get_studio_root(base_dir) / "models"
    if not spec.files:
        return ModelAvailability(
            model_id=model_id,
            installed=False,
            verified=False,
            runtime_available=runtime_ok,
            file_path=None,
            code="MODEL_NO_FILES",
            reason=f"Model '{model_id}' has no registered files.",
        )

    primary_filename = spec.files[0].filename
    candidates = (
        models_dir / model_id / primary_filename,
        models_dir / primary_filename,
    )
    found_path: Path | None = None
    for cand in candidates:
        if cand.is_file():
            found_path = cand
            break

    if found_path is None:
        return ModelAvailability(
            model_id=model_id,
            installed=False,
            verified=False,
            runtime_available=runtime_ok,
            file_path=None,
            code="MODEL_NOT_INSTALLED",
            reason=f"ONNX model '{model_id}' ({primary_filename}) is not installed in data/studio/models/.",
        )

    try:
        verify_model_file(
            model_id,
            found_path,
            filename=primary_filename,
            registry=registry if registry is not None else MODEL_REGISTRY,
        )
    except ModelIntegrityError as exc:
        return ModelAvailability(
            model_id=model_id,
            installed=True,
            verified=False,
            runtime_available=runtime_ok,
            file_path=found_path,
            code=exc.code,
            reason=str(exc),
        )

    if not runtime_ok:
        return ModelAvailability(
            model_id=model_id,
            installed=True,
            verified=True,
            runtime_available=False,
            file_path=found_path,
            code="ONNXRUNTIME_UNAVAILABLE",
            reason="onnxruntime is not installed in this Python environment.",
        )

    return ModelAvailability(
        model_id=model_id,
        installed=True,
        verified=True,
        runtime_available=True,
        file_path=found_path,
        code="MODEL_READY",
        reason="Model installed and SHA-256 verified.",
    )


def resolve_optical_flow_backend(
    spec: OpticalFlowSpec,
    *,
    base_dir: str | os.PathLike[str] | None = None,
    registry: Mapping[str, ModelSpec] | None = None,
) -> OpticalFlowResolution:
    """Resolve optical flow backend, checking RIFE ONNX availability and falling back to MCI."""
    mode = (spec.mode or "none").strip().lower()
    model_status: ModelAvailability | None = None
    rife_ready = False

    if mode == "rife_onnx":
        model_status = check_model_availability(
            spec.rife_model_id,
            base_dir=base_dir,
            registry=registry,
        )
        rife_ready = model_status.ready

    filter_expr, effective_mode, rife_active, note = build_optical_flow_filter(
        spec,
        rife_available=rife_ready,
    )
    fallback_used = mode == "rife_onnx" and not rife_active
    reason = None
    if fallback_used:
        reason = (
            model_status.reason
            if model_status is not None and model_status.reason
            else (note or "RIFE ONNX unavailable; using minterpolate MCI fallback.")
        )

    return OpticalFlowResolution(
        requested_mode=mode,
        effective_mode=effective_mode,
        filter_expr=filter_expr,
        rife_hook_active=rife_active,
        fallback_used=fallback_used,
        reason=reason,
        model_status=model_status,
    )


# ---------------------------------------------------------------------------
# Pure-NumPy 256x256 Tiling with 16px Overlap & Linear Feathering
# ---------------------------------------------------------------------------


def build_tile_weight_mask(
    tile_h: int,
    tile_w: int,
    overlap: int,
    *,
    touch_top: bool,
    touch_bottom: bool,
    touch_left: bool,
    touch_right: bool,
) -> np.ndarray:
    """Build a 2D linear feathering weight mask ``(tile_h, tile_w, 1)`` in ``float32``.

    Interior borders that overlap neighbor tiles ramp linearly across ``overlap`` pixels
    so adjacent tiles blend seamlessly without seams; outer image edges retain weight 1.0.
    """
    wy = np.ones((tile_h,), dtype=np.float32)
    wx = np.ones((tile_w,), dtype=np.float32)

    ov_y = max(0, min(overlap, tile_h // 2))
    ov_x = max(0, min(overlap, tile_w // 2))

    if ov_y > 0:
        ramp_y = np.linspace(1.0 / (ov_y + 1), 1.0, ov_y, dtype=np.float32)
        if not touch_top:
            wy[:ov_y] = np.minimum(wy[:ov_y], ramp_y)
        if not touch_bottom:
            wy[-ov_y:] = np.minimum(wy[-ov_y:], ramp_y[::-1])

    if ov_x > 0:
        ramp_x = np.linspace(1.0 / (ov_x + 1), 1.0, ov_x, dtype=np.float32)
        if not touch_left:
            wx[:ov_x] = np.minimum(wx[:ov_x], ramp_x)
        if not touch_right:
            wx[-ov_x:] = np.minimum(wx[-ov_x:], ramp_x[::-1])

    return (wy[:, None] * wx[None, :])[:, :, None]


def compute_tile_grid(length: int, tile_size: int, overlap: int) -> list[tuple[int, int]]:
    """Compute covering 1D tile intervals ``[(start, end), ...]`` with exact overlap stride."""
    if length <= 0:
        return []
    if length <= tile_size:
        return [(0, length)]

    stride = max(1, tile_size - overlap)
    intervals: list[tuple[int, int]] = []
    pos = 0
    while pos < length:
        end = min(length, pos + tile_size)
        start = max(0, end - tile_size)
        intervals.append((start, end))
        if end >= length:
            break
        pos += stride
    return intervals


def upscale_image_tiled(
    image_rgb: np.ndarray,
    tile_fn: Callable[[np.ndarray], np.ndarray],
    *,
    scale: int = 2,
    tile_size: int = DEFAULT_TILE_SIZE,
    overlap: int = DEFAULT_TILE_OVERLAP,
) -> tuple[np.ndarray, dict[str, Any]]:
    """Upscale an ``(H, W, C)`` RGB image in ``tile_size x tile_size`` tiles with ``overlap`` feathering.

    Accepts ``uint8`` (0..255) or ``float32`` (0..1) arrays and returns the same dtype.
    """
    if image_rgb.ndim != 3 or image_rgb.shape[2] not in (3, 4):
        raise ValueError(f"Expected HxWx3 or HxWx4 image array, got shape {image_rgb.shape}")
    if tile_size < 16:
        raise ValueError("tile_size must be >= 16")
    if overlap < 0 or overlap >= tile_size:
        raise ValueError("overlap must satisfy 0 <= overlap < tile_size")

    input_is_uint8 = image_rgb.dtype == np.uint8
    img_f = (
        image_rgb.astype(np.float32) / 255.0
        if input_is_uint8
        else image_rgb.astype(np.float32, copy=False)
    )
    in_h, in_w, channels = img_f.shape
    out_h = in_h * scale
    out_w = in_w * scale

    acc_num = np.zeros((out_h, out_w, channels), dtype=np.float32)
    acc_den = np.zeros((out_h, out_w, 1), dtype=np.float32)

    y_tiles = compute_tile_grid(in_h, tile_size, overlap)
    x_tiles = compute_tile_grid(in_w, tile_size, overlap)

    tile_count = 0
    for y0, y1 in y_tiles:
        for x0, x1 in x_tiles:
            tile_in = img_f[y0:y1, x0:x1, :]
            tile_out = tile_fn(tile_in)
            if tile_out.dtype == np.uint8:
                tile_out_f = tile_out.astype(np.float32) / 255.0
            else:
                tile_out_f = tile_out.astype(np.float32, copy=False)

            oy0, oy1 = y0 * scale, y1 * scale
            ox0, ox1 = x0 * scale, x1 * scale
            expected_shape = (oy1 - oy0, ox1 - ox0, channels)
            if tile_out_f.shape != expected_shape:
                raise ValueError(
                    f"Tile inference returned shape {tile_out_f.shape}, expected {expected_shape}"
                )

            weight = build_tile_weight_mask(
                expected_shape[0],
                expected_shape[1],
                overlap * scale,
                touch_top=(y0 == 0),
                touch_bottom=(y1 == in_h),
                touch_left=(x0 == 0),
                touch_right=(x1 == in_w),
            )
            acc_num[oy0:oy1, ox0:ox1, :] += tile_out_f * weight
            acc_den[oy0:oy1, ox0:ox1, :] += weight
            tile_count += 1

    reconstructed = acc_num / np.maximum(acc_den, 1e-6)
    reconstructed = np.clip(reconstructed, 0.0, 1.0)
    if input_is_uint8:
        output = np.rint(reconstructed * 255.0).astype(np.uint8)
    else:
        output = reconstructed

    meta = {
        "tileSize": tile_size,
        "overlap": overlap,
        "scale": scale,
        "tileCount": tile_count,
        "inputShape": [in_h, in_w, channels],
        "outputShape": [out_h, out_w, channels],
    }
    return output, meta


class OnnxTiledUpscaler:
    """Lazy ONNX Runtime wrapper executing ``256x256`` tiled super-resolution in NCHW float32."""

    def __init__(self, model_path: Path | str, *, scale: int = 2) -> None:
        import onnxruntime as ort

        self.model_path = Path(model_path)
        self.scale = scale
        self._session = ort.InferenceSession(
            str(self.model_path),
            providers=["CPUExecutionProvider"],
        )
        self._input_name = self._session.get_inputs()[0].name
        self._output_name = self._session.get_outputs()[0].name

    def infer_tile(self, tile_hwc: np.ndarray) -> np.ndarray:
        # Convert HWC float32 [0,1] -> NCHW float32
        rgb = tile_hwc[:, :, :3]
        nchw = np.transpose(rgb, (2, 0, 1))[None, :, :, :].astype(np.float32, copy=False)
        out = self._session.run([self._output_name], {self._input_name: nchw})[0]
        hwc = np.transpose(np.squeeze(out, axis=0), (1, 2, 0))
        return np.clip(hwc, 0.0, 1.0).astype(np.float32, copy=False)


# ---------------------------------------------------------------------------
# 3-Second Preview Sample Cache
# ---------------------------------------------------------------------------


def compute_sample_hash(
    source_path: str | os.PathLike[str],
    *,
    start_sec: float,
    duration_sec: float,
    config_payload: Mapping[str, Any],
) -> str:
    """Compute a deterministic 64-char lowercase hex SHA-256 hash for a 3s preview sample."""
    src = Path(source_path).resolve()
    try:
        st = src.stat()
        file_sig = f"{src}|{st.st_size}|{st.st_mtime_ns}"
    except OSError:
        file_sig = str(src)

    canonical = json.dumps(
        {
            "v": 1,
            "file": file_sig,
            "startSec": round(float(start_sec), 3),
            "durationSec": round(float(duration_sec), 3),
            "config": config_payload,
        },
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=True,
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest().lower()


def generate_preview_sample(
    source_path: str | os.PathLike[str],
    config_payload: Mapping[str, Any],
    *,
    start_sec: float = 0.0,
    duration_sec: float = MAX_PREVIEW_DURATION_SEC,
    base_dir: str | os.PathLike[str] | None = None,
    registry: Mapping[str, ModelSpec] | None = None,
    timeout_sec: float = 120.0,
) -> PreviewSampleResult:
    """Generate or reuse a cached <=3s MP4 preview sample under ``data/studio/cache/restoration/``."""
    src = Path(source_path)
    if not src.exists() or not src.is_file():
        raise FileNotFoundError(f"Source media not found: {src}")

    clamped_start = max(0.0, float(start_sec))
    clamped_duration = max(0.25, min(MAX_PREVIEW_DURATION_SEC, float(duration_sec)))
    config: RestorationSpeedConfig = parse_restoration_speed_config(config_payload)

    rife_res = resolve_optical_flow_backend(
        config.optical_flow,
        base_dir=base_dir,
        registry=registry,
    )
    ai_upscale_ready = False
    if config.enhancer.mode == "hd_ai":
        ai_upscale_ready = check_model_availability(
            config.enhancer.model_id,
            base_dir=base_dir,
            registry=registry,
        ).ready

    plan = build_restoration_speed_filters(
        config,
        source_duration_us=int(round(clamped_duration * 1_000_000)),
        rife_available=rife_res.rife_hook_active,
        ai_upscale_available=ai_upscale_ready,
    )

    sample_hash = compute_sample_hash(
        src,
        start_sec=clamped_start,
        duration_sec=clamped_duration,
        config_payload=config_payload,
    )
    cache_dir = get_restoration_cache_dir(base_dir)
    final_path = safe_resolve_under(cache_dir, f"{sample_hash}.mp4")
    preview_url = f"/api/studio/restoration/preview-sample/{sample_hash}"

    if final_path.is_file() and final_path.stat().st_size > 0:
        return PreviewSampleResult(
            sample_hash=sample_hash,
            preview_url=preview_url,
            file_path=final_path,
            cached=True,
            duration_sec=clamped_duration,
            filter_chain=plan.video_chain,
            audio_filter_chain=plan.audio_chain,
            fallback_notes=plan.fallback_notes,
        )

    ffmpeg_bin = _resolve_ffmpeg_bin(base_dir=base_dir)
    env = build_isolated_subprocess_env(base_dir=base_dir, job_id=sample_hash[:12])
    tmp_path = cache_dir / f".preview_{sample_hash[:12]}_{uuid.uuid4().hex[:6]}.mp4"

    with AsciiSafeStaging(base_dir=base_dir) as staging:
        staged_in = staging.stage_file(src, force=True)
        cmd: list[str] = [
            ffmpeg_bin,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-ss",
            f"{clamped_start:.3f}",
            "-t",
            f"{clamped_duration:.3f}",
            "-i",
            str(staged_in),
        ]
        if plan.video_chain:
            cmd.extend(["-vf", plan.video_chain])
        if plan.audio_chain:
            cmd.extend(["-af", plan.audio_chain])

        cmd.extend(
            [
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-crf",
                "23",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-b:a",
                "128k",
                "-movflags",
                "+faststart",
                "-t",
                f"{MAX_PREVIEW_DURATION_SEC:.3f}",
                str(tmp_path),
            ]
        )

        try:
            proc = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                env=env,
                timeout=timeout_sec,
                check=False,
            )
        except subprocess.TimeoutExpired as exc:
            tmp_path.unlink(missing_ok=True)
            raise RestorationServiceError(
                "FFmpeg preview sample timed out.",
                code="PREVIEW_TIMEOUT",
            ) from exc

        if proc.returncode != 0 or not tmp_path.is_file():
            tmp_path.unlink(missing_ok=True)
            raise RestorationServiceError(
                f"FFmpeg preview sample failed (exit {proc.returncode}).",
                code="PREVIEW_RENDER_FAILED",
                stderr=proc.stderr,
            )

        atomic_replace_win32(tmp_path, final_path)

    return PreviewSampleResult(
        sample_hash=sample_hash,
        preview_url=preview_url,
        file_path=final_path,
        cached=False,
        duration_sec=clamped_duration,
        filter_chain=plan.video_chain,
        audio_filter_chain=plan.audio_chain,
        fallback_notes=plan.fallback_notes,
    )


# ---------------------------------------------------------------------------
# Media Enhancement (Fast Mode & HD AI Upscale with Graceful Fallback)
# ---------------------------------------------------------------------------


def enhance_media(
    source_path: str | os.PathLike[str],
    *,
    output_path: str | os.PathLike[str] | None = None,
    spec: EnhancerSpec | None = None,
    tile_size: int = DEFAULT_TILE_SIZE,
    tile_overlap: int = DEFAULT_TILE_OVERLAP,
    base_dir: str | os.PathLike[str] | None = None,
    registry: Mapping[str, ModelSpec] | None = None,
    timeout_sec: float = 180.0,
) -> EnhanceResult:
    """Enhance an image or video via Fast Mode or HD AI ONNX upscale (with graceful fallback)."""
    src = Path(source_path)
    if not src.exists() or not src.is_file():
        raise FileNotFoundError(f"Source media not found: {src}")

    enh = spec or EnhancerSpec(mode="fast")
    requested_mode = (enh.mode or "fast").strip().lower()
    if requested_mode not in ("fast", "hd_ai"):
        raise ValueError("Enhancer mode for enhance_media must be 'fast' or 'hd_ai'.")

    out_dir = get_restoration_cache_dir(base_dir)
    if output_path is not None:
        dst = Path(output_path)
        dst.parent.mkdir(parents=True, exist_ok=True)
    else:
        ext = src.suffix.lower() if src.suffix else ".mp4"
        dst = out_dir / f"enhanced_{uuid.uuid4().hex[:12]}{ext}"

    model_status: ModelAvailability | None = None
    fallback_used = False
    fallback_reason: str | None = None

    if requested_mode == "hd_ai":
        model_status = check_model_availability(
            enh.model_id,
            base_dir=base_dir,
            registry=registry,
        )
        if model_status.ready and model_status.file_path is not None and src.suffix.lower() in SUPPORTED_IMAGE_EXTENSIONS:
            from PIL import Image

            upscaler = OnnxTiledUpscaler(model_status.file_path, scale=enh.scale_factor)
            with Image.open(src) as im:
                rgb_arr = np.asarray(im.convert("RGB"), dtype=np.uint8)
            out_arr, tile_meta = upscale_image_tiled(
                rgb_arr,
                upscaler.infer_tile,
                scale=enh.scale_factor,
                tile_size=tile_size,
                overlap=tile_overlap,
            )
            tmp_img = dst.with_name(f".tmp_{uuid.uuid4().hex[:8]}{dst.suffix or '.png'}")
            Image.fromarray(out_arr).save(tmp_img)
            atomic_replace_win32(tmp_img, dst)
            return EnhanceResult(
                ok=True,
                mode_requested="hd_ai",
                mode_used="hd_ai",
                fallback_used=False,
                reason=None,
                output_path=dst,
                filter_chain="",
                tiling=tile_meta,
                model_status=model_status,
            )

        # Graceful fallback when ONNX model is missing/unverified/unsupported runtime
        fallback_used = True
        if not model_status.ready:
            fallback_reason = model_status.reason
        else:
            fallback_reason = (
                "HD AI tiled ONNX video stream path fell back to Fast Enhancer "
                "(unsharp + hqdn3d + lanczos)."
            )

    include_upscale = requested_mode == "hd_ai"
    filter_chain = build_fast_enhancer_filter(enh, include_upscale=include_upscale)
    ffmpeg_bin = _resolve_ffmpeg_bin(base_dir=base_dir)
    env = build_isolated_subprocess_env(base_dir=base_dir, job_id="enhance")
    tmp_out = dst.with_name(f".enh_{uuid.uuid4().hex[:8]}{dst.suffix or '.mp4'}")

    is_image = src.suffix.lower() in SUPPORTED_IMAGE_EXTENSIONS
    with AsciiSafeStaging(base_dir=base_dir) as staging:
        staged_in = staging.stage_file(src, force=True)
        cmd: list[str] = [
            ffmpeg_bin,
            "-y",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            str(staged_in),
        ]
        if filter_chain:
            cmd.extend(["-vf", filter_chain])
        if is_image:
            cmd.extend(["-frames:v", "1", str(tmp_out)])
        else:
            cmd.extend(
                [
                    "-c:v",
                    "libx264",
                    "-preset",
                    "veryfast",
                    "-crf",
                    "21",
                    "-pix_fmt",
                    "yuv420p",
                    "-c:a",
                    "aac",
                    "-b:a",
                    "128k",
                    "-movflags",
                    "+faststart",
                    str(tmp_out),
                ]
            )

        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            env=env,
            timeout=timeout_sec,
            check=False,
        )
        if proc.returncode != 0 or not tmp_out.is_file():
            tmp_out.unlink(missing_ok=True)
            raise RestorationServiceError(
                f"FFmpeg enhancement failed (exit {proc.returncode}).",
                code="ENHANCE_FAILED",
                stderr=proc.stderr,
            )
        atomic_replace_win32(tmp_out, dst)

    return EnhanceResult(
        ok=True,
        mode_requested=requested_mode,
        mode_used="fast_fallback" if fallback_used else "fast",
        fallback_used=fallback_used,
        reason=fallback_reason,
        output_path=dst,
        filter_chain=filter_chain,
        tiling=None,
        model_status=model_status,
    )
