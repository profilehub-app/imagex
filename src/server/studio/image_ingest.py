"""Universal image ingestion and normalization for IMAGEX Studio.

Implements Section 44.1.4 of Master Plan v12.0:
- Supports HEIC/HEIF, AVIF, WebP, PNG, JPEG, TIFF, BMP, GIF, and ProRAW (.dng / RAW).
- Applies ``ImageOps.exif_transpose()`` to fix smartphone EXIF orientation.
- Converts wide-gamut ICC profiles (e.g. Display P3, AdobeRGB) to sRGB via ``ImageCms``
  while strictly preserving alpha channels.
- Saves normalized derived images into ``data/studio/cache/images/`` atomically
  without ever modifying the original file.
- Returns structured ``error_code`` (e.g. ``CODEC_HEIF_UNAVAILABLE``,
  ``RAW_CONVERTER_REQUIRED``) when no decoder is available for a format.
"""
from __future__ import annotations

from dataclasses import asdict, dataclass
import hashlib
import io
import logging
import os
from pathlib import Path
import subprocess
import sys
from typing import Any

from PIL import Image, ImageCms, ImageOps

from src.server.studio.codec_probe import resolve_ffmpeg_binaries
from src.server.studio.fs_utils import (
    atomic_replace_win32,
    build_isolated_subprocess_env,
    get_studio_root,
)
from src.server.studio.job_runner import CREATE_NO_WINDOW

logger = logging.getLogger(__name__)

_HEIF_EXTS: frozenset[str] = frozenset({".heic", ".heif", ".hif"})
_AVIF_EXTS: frozenset[str] = frozenset({".avif"})
_RAW_EXTS: frozenset[str] = frozenset({".dng", ".cr3", ".nef", ".arw"})

_PILLOW_HEIF_AVAILABLE = False
try:
    import pillow_heif  # type: ignore[import-not-found]

    pillow_heif.register_heif_opener()
    if hasattr(pillow_heif, "register_avif_opener"):
        pillow_heif.register_avif_opener()
    _PILLOW_HEIF_AVAILABLE = True
except Exception:
    _PILLOW_HEIF_AVAILABLE = False

try:
    _SRGB_PROFILE: Any = ImageCms.createProfile("sRGB")
except Exception:
    _SRGB_PROFILE = None


@dataclass(frozen=True)
class ImageIngestResult:
    """Normalized image ingestion metadata and structured error outcome."""

    width: int
    height: int
    has_alpha: bool
    color_space: str
    derived_image_path: str | None
    original_path: str
    is_animated: bool = False
    decoder_used: str | None = None
    icc_converted_to_srgb: bool = False
    exif_transposed: bool = False
    error_code: str | None = None
    error_message: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def get_image_cache_dir(base_dir: str | os.PathLike[str] | None = None) -> Path:
    """Return ``<BASE_DIR>/data/studio/cache/images`` creating it if needed."""
    cache_dir = get_studio_root(base_dir) / "cache" / "images"
    cache_dir.mkdir(parents=True, exist_ok=True)
    return cache_dir


def _convert_icc_to_srgb_preserving_alpha(img: Image.Image) -> tuple[Image.Image, bool, str]:
    """Convert embedded ICC profile (e.g. Display P3) to sRGB while preserving Alpha."""
    icc_bytes = img.info.get("icc_profile")
    if not icc_bytes:
        if img.mode == "P":
            converted = img.convert("RGBA" if "transparency" in img.info else "RGB")
            return converted, False, "srgb"
        if img.mode in ("CMYK", "YCbCr", "LAB"):
            return img.convert("RGB"), True, "srgb"
        if img.mode == "LA":
            return img.convert("RGBA"), False, "srgb"
        if img.mode not in ("RGB", "RGBA"):
            target_mode = "RGBA" if "A" in img.getbands() else "RGB"
            return img.convert(target_mode), False, "srgb"
        return img, False, "srgb"

    if _SRGB_PROFILE is None:
        fallback_mode = "RGBA" if "A" in img.getbands() else "RGB"
        return img.convert(fallback_mode), False, "icc_unconverted"

    try:
        src_profile = ImageCms.ImageCmsProfile(io.BytesIO(icc_bytes))
        if img.mode in ("RGBA", "LA", "PA"):
            rgba = img.convert("RGBA")
            r, g, b, alpha = rgba.split()
            rgb_only = Image.merge("RGB", (r, g, b))
            rgb_srgb = ImageCms.profileToProfile(
                rgb_only,
                src_profile,
                _SRGB_PROFILE,
                renderingIntent=ImageCms.Intent.PERCEPTUAL,
                outputMode="RGB",
            )
            sr, sg, sb = rgb_srgb.split()
            return Image.merge("RGBA", (sr, sg, sb, alpha)), True, "srgb"

        rgb_src = img.convert("RGB")
        rgb_srgb = ImageCms.profileToProfile(
            rgb_src,
            src_profile,
            _SRGB_PROFILE,
            renderingIntent=ImageCms.Intent.PERCEPTUAL,
            outputMode="RGB",
        )
        return rgb_srgb, True, "srgb"
    except Exception as exc:
        logger.warning("ICC->sRGB conversion failed; falling back without ICC transform: %s", exc)
        fallback_mode = "RGBA" if "A" in img.getbands() else "RGB"
        return img.convert(fallback_mode), False, "srgb"


def _decode_via_ffmpeg_fallback(
    src_path: Path,
    ffmpeg_bin: Path,
    tmp_png_path: Path,
    *,
    base_dir: str | os.PathLike[str] | None = None,
    timeout_sec: float = 20.0,
) -> Image.Image:
    """Fallback image decode via FFmpeg when native Python decoders are unavailable."""
    cmd = [
        str(ffmpeg_bin),
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-nostdin",
        "-i",
        str(src_path),
        "-frames:v",
        "1",
        "-pix_fmt",
        "rgba",
        "-f",
        "image2",
        str(tmp_png_path),
    ]
    kwargs: dict[str, Any] = {
        "capture_output": True,
        "timeout": timeout_sec,
        "stdin": subprocess.DEVNULL,
        "env": build_isolated_subprocess_env(base_dir=base_dir, job_id="img_ingest"),
    }
    if sys.platform == "win32":
        kwargs["creationflags"] = CREATE_NO_WINDOW

    res = subprocess.run(cmd, **kwargs)
    if res.returncode != 0 or not tmp_png_path.is_file():
        stderr_tail = res.stderr.decode("utf-8", errors="replace")[-300:]
        raise RuntimeError(f"FFmpeg image fallback failed for {src_path.name}: {stderr_tail}")
    with Image.open(tmp_png_path) as decoded:
        decoded.load()
        return decoded.copy()


def _default_asset_key(src_path: Path) -> str:
    digest = hashlib.sha256()
    with src_path.open("rb") as fh:
        while True:
            chunk = fh.read(256 * 1024)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()[:16]


def ingest_image(
    src_path: str | os.PathLike[str],
    *,
    asset_id: str | None = None,
    output_dir: str | os.PathLike[str] | None = None,
    base_dir: str | os.PathLike[str] | None = None,
    ffmpeg_bin: str | os.PathLike[str] | None = None,
    allow_ffmpeg_fallback: bool = True,
) -> ImageIngestResult:
    """Ingest and normalize any supported image into ``data/studio/cache/images/``.

    Never modifies ``src_path``. Returns structured ``error_code`` on unavailable decoders.
    """
    source = Path(src_path)
    if not source.is_file():
        return ImageIngestResult(
            width=0,
            height=0,
            has_alpha=False,
            color_space="unknown",
            derived_image_path=None,
            original_path=str(source),
            error_code="IMAGE_NOT_FOUND",
            error_message=f"Image file not found: {source}",
        )

    ext = source.suffix.lower()
    out_dir = Path(output_dir) if output_dir is not None else get_image_cache_dir(base_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    safe_id = (
        "".join(ch for ch in (asset_id or _default_asset_key(source)) if ch.isalnum() or ch in ("_", "-"))
        or "img"
    )
    tmp_fallback = out_dir / f".{safe_id}_fftmp.png"

    resolved_ffmpeg: Path | None = None
    if allow_ffmpeg_fallback:
        if ffmpeg_bin is not None:
            candidate = Path(ffmpeg_bin)
            if candidate.is_file():
                resolved_ffmpeg = candidate
        else:
            resolved_ffmpeg = resolve_ffmpeg_binaries(base_dir=base_dir).ffmpeg_path

    img: Image.Image | None = None
    decoder_used: str | None = None

    try:
        if ext in _RAW_EXTS:
            rawpy_exc: Exception | None = None
            try:
                import rawpy  # type: ignore[import-not-found]

                with rawpy.imread(str(source)) as raw:
                    rgb = raw.postprocess(use_camera_wb=True, no_auto_bright=False, output_bps=8)
                img = Image.fromarray(rgb, mode="RGB")
                decoder_used = "rawpy"
            except Exception as exc:
                rawpy_exc = exc

            if img is None and resolved_ffmpeg is not None:
                try:
                    img = _decode_via_ffmpeg_fallback(
                        source, resolved_ffmpeg, tmp_fallback, base_dir=base_dir
                    )
                    decoder_used = "ffmpeg_fallback"
                except Exception as ff_exc:
                    logger.warning("RAW fallback via FFmpeg failed for %s: %s", source.name, ff_exc)

            if img is None:
                return ImageIngestResult(
                    width=0,
                    height=0,
                    has_alpha=False,
                    color_space="unknown",
                    derived_image_path=None,
                    original_path=str(source),
                    error_code="RAW_CONVERTER_REQUIRED",
                    error_message=(
                        f"RAW/ProRAW decoder unavailable for {source.name} "
                        f"({rawpy_exc or 'rawpy not installed'})."
                    ),
                )

        elif ext in (_HEIF_EXTS | _AVIF_EXTS):
            if _PILLOW_HEIF_AVAILABLE:
                try:
                    with Image.open(source) as opened:
                        opened.load()
                        img = opened.copy()
                    decoder_used = "pillow_heif"
                except Exception as exc:
                    logger.warning("pillow_heif failed for %s: %s", source.name, exc)

            if img is None and resolved_ffmpeg is not None:
                try:
                    img = _decode_via_ffmpeg_fallback(
                        source, resolved_ffmpeg, tmp_fallback, base_dir=base_dir
                    )
                    decoder_used = "ffmpeg_fallback"
                except Exception as ff_exc:
                    logger.warning("HEIF/AVIF FFmpeg fallback failed for %s: %s", source.name, ff_exc)

            if img is None:
                err_code = "CODEC_HEIF_UNAVAILABLE" if ext in _HEIF_EXTS else "CODEC_AVIF_UNAVAILABLE"
                return ImageIngestResult(
                    width=0,
                    height=0,
                    has_alpha=False,
                    color_space="unknown",
                    derived_image_path=None,
                    original_path=str(source),
                    error_code=err_code,
                    error_message=(
                        f"Decoder unavailable for {ext} image {source.name}. "
                        "Install pillow-heif or FFmpeg with HEVC/AV1 support."
                    ),
                )

        else:
            try:
                with Image.open(source) as opened:
                    is_anim = bool(
                        getattr(opened, "is_animated", False) and getattr(opened, "n_frames", 1) > 1
                    )
                    if is_anim:
                        has_alpha_anim = "A" in opened.getbands() or "transparency" in opened.info
                        return ImageIngestResult(
                            width=opened.width,
                            height=opened.height,
                            has_alpha=has_alpha_anim,
                            color_space="srgb",
                            derived_image_path=str(source.resolve()),
                            original_path=str(source.resolve()),
                            is_animated=True,
                            decoder_used="pillow",
                            icc_converted_to_srgb=False,
                            exif_transposed=False,
                        )
                    opened.load()
                    img = opened.copy()
                decoder_used = "pillow"
            except Exception as exc:
                return ImageIngestResult(
                    width=0,
                    height=0,
                    has_alpha=False,
                    color_space="unknown",
                    derived_image_path=None,
                    original_path=str(source),
                    error_code="IMAGE_DECODE_FAILED",
                    error_message=f"Failed to decode image {source.name}: {exc}",
                )

        # 1. Apply EXIF orientation transpose (e.g. iPhone Orientation 6 -> 90 deg)
        exif_before = 1
        try:
            exif_before = int(img.getexif().get(274, 1))
        except Exception:
            exif_before = 1
        img = ImageOps.exif_transpose(img)
        exif_transposed = exif_before != 1

        # 2. Convert wide-gamut ICC profiles (Display P3 / AdobeRGB) -> sRGB preserving Alpha
        img, icc_converted, color_space = _convert_icc_to_srgb_preserving_alpha(img)

        # 3. Detect real alpha transparency (any pixel with alpha < 255)
        has_alpha = False
        if "A" in img.getbands():
            extrema = img.getchannel("A").getextrema()
            has_alpha = bool(extrema and extrema[0] < 255)
            if not has_alpha:
                img = img.convert("RGB")
            else:
                img = img.convert("RGBA")

        # 4. Save derived image atomically in data/studio/cache/images/ (original untouched)
        out_ext = ".png" if has_alpha else ".webp"
        final_path = out_dir / f"{safe_id}_srgb{out_ext}"
        tmp_out = out_dir / f".{safe_id}_srgb.tmp{out_ext}"
        if has_alpha:
            img.save(tmp_out, format="PNG", compress_level=4)
        else:
            try:
                img.save(tmp_out, format="WEBP", quality=95, method=4)
            except Exception:
                out_ext = ".png"
                final_path = out_dir / f"{safe_id}_srgb.png"
                tmp_out = out_dir / f".{safe_id}_srgb.tmp.png"
                img.save(tmp_out, format="PNG", compress_level=4)

        atomic_replace_win32(tmp_out, final_path)

        return ImageIngestResult(
            width=img.width,
            height=img.height,
            has_alpha=has_alpha,
            color_space=color_space,
            derived_image_path=str(final_path.resolve()),
            original_path=str(source.resolve()),
            is_animated=False,
            decoder_used=decoder_used,
            icc_converted_to_srgb=icc_converted,
            exif_transposed=exif_transposed,
        )
    finally:
        tmp_fallback.unlink(missing_ok=True)


def ingest_and_normalize_image(
    src_path: Path,
    output_dir: Path,
    asset_id: str,
    ffmpeg_bin: Path | None = None,
) -> ImageIngestResult:
    """Compatibility wrapper matching Section 44.1.4 signature."""
    return ingest_image(
        src_path,
        asset_id=asset_id,
        output_dir=output_dir,
        ffmpeg_bin=ffmpeg_bin,
    )
