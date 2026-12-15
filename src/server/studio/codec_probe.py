"""Runtime capability probe & deterministic FFmpeg/FFprobe resolution for IMAGEX Studio.

Implements:
- Section 44.2.1 (StudioCapabilityProbe) + IND-02 (single SQLite cache in
  ``studio_runtime_capabilities``, unified payload with ``probeMs`` and QC filters).
- Section 46 RT-07 (real 1-frame ``testsrc2`` hardware encoder smoke-probe with
  deterministic fallback to ``libx264`` and failure reason classification).
- Section 47 IND-05 (canonical bundled binary folder ``media-tools/``).
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime, timezone
import hashlib
import json
import logging
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
from typing import Any, Callable

from src.core.runtime_paths import get_app_base_dir
from src.server.studio.fs_utils import (
    build_isolated_subprocess_env,
    get_studio_root,
    get_studio_temp_dir,
)
from src.server.studio.job_runner import CREATE_NO_WINDOW
from src.server.studio.studio_db import (
    get_studio_db_path,
    init_studio_db,
    open_studio_connection,
)

logger = logging.getLogger(__name__)

# Valid ffmpeg_profile values constrained by studio_runtime_capabilities CHECK clause
VALID_FFMPEG_PROFILES: frozenset[str] = frozenset(
    {"bundled_essentials", "ffmpeg_full", "env", "system_path", "imageio_ffmpeg"}
)

HW_ENCODERS_ORDERED: tuple[str, ...] = (
    "h264_amf",
    "hevc_amf",
    "h264_nvenc",
    "hevc_nvenc",
    "h264_qsv",
    "hevc_qsv",
    "h264_vaapi",
)

HW_10BIT_CANDIDATES: frozenset[str] = frozenset({"hevc_amf", "hevc_nvenc", "hevc_qsv"})

SW_ENCODERS_TRACKED: tuple[str, ...] = (
    "libx264",
    "libx265",
    "libsvtav1",
    "libvpx-vp9",
    "prores_ks",
    "aac",
    "libopus",
)

DECODERS_TRACKED: dict[str, tuple[str, ...]] = {
    "h264": ("h264",),
    "hevc": ("hevc",),
    "vp9": ("vp9", "libvpx-vp9"),
    "av1": ("av1", "libdav1d", "libaom-av1"),
    "prores": ("prores",),
    "opus": ("opus", "libopus"),
    "aac": ("aac",),
}

ENCODERS_TRACKED: dict[str, tuple[str, ...]] = {
    "h264": ("libx264", "h264_amf", "h264_nvenc", "h264_qsv", "h264_vaapi"),
    "hevc": ("libx265", "hevc_amf", "hevc_nvenc", "hevc_qsv"),
    "vp9": ("libvpx-vp9",),
    "av1": ("libsvtav1", "libaom-av1", "av1_amf", "av1_nvenc", "av1_qsv"),
    "prores": ("prores_ks", "prores"),
    "opus": ("libopus", "opus"),
    "aac": ("aac",),
}

FILTERS_TRACKED: dict[str, tuple[str, ...]] = {
    "librubberband": ("rubberband",),
    "zscale": ("zscale",),
    "tonemap": ("tonemap",),
    "libplacebo": ("libplacebo",),
    "vidstabdetect": ("vidstabdetect",),
    "vidstabtransform": ("vidstabtransform",),
    "ass": ("ass", "subtitles"),
    "xfade": ("xfade",),
    "acrossfade": ("acrossfade",),
    "sidechaincompress": ("sidechaincompress",),
    "despill": ("despill",),
    "chromakey": ("chromakey",),
    "arnndn": ("arnndn",),
    "afftdn": ("afftdn",),
    "ebur128": ("ebur128",),
    "loudnorm": ("loudnorm",),
    "minterpolate": ("minterpolate",),
    "lut3d": ("lut3d",),
    "blackdetect": ("blackdetect",),
    "freezedetect": ("freezedetect",),
    "silencedetect": ("silencedetect",),
}

SubprocessRunner = Callable[..., subprocess.CompletedProcess[str]]


@dataclass(frozen=True)
class ResolvedFFmpegBinaries:
    """Resolved paths and provenance for FFmpeg and FFprobe binaries."""

    ffmpeg_path: Path | None
    ffprobe_path: Path | None
    profile: str
    source: str
    active_config: dict[str, Any] | None = None


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _exe_names(base_name: str) -> tuple[str, ...]:
    if sys.platform == "win32" or os.name == "nt":
        return (f"{base_name}.exe", base_name)
    return (base_name, f"{base_name}.exe")


def _find_binary_in_dir(directory: Path, base_name: str) -> Path | None:
    if not directory.is_dir():
        return None
    for candidate_name in _exe_names(base_name):
        candidate = directory / candidate_name
        if candidate.is_file():
            return candidate.resolve()
    return None


def get_active_ffmpeg_config_path(base_dir: str | os.PathLike[str] | None = None) -> Path:
    """Return ``<BASE_DIR>/data/studio/runtime/active_ffmpeg.json``."""
    return get_studio_root(base_dir) / "runtime" / "active_ffmpeg.json"


def _read_active_ffmpeg_json(base_dir: str | os.PathLike[str] | None = None) -> dict[str, Any] | None:
    cfg_path = get_active_ffmpeg_config_path(base_dir)
    if not cfg_path.is_file():
        return None
    try:
        data = json.loads(cfg_path.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else None
    except Exception as exc:
        logger.warning("Failed to parse %s: %s", cfg_path, exc)
        return None


def resolve_ffmpeg_binaries(
    base_dir: str | os.PathLike[str] | None = None,
) -> ResolvedFFmpegBinaries:
    """Resolve ``ffmpeg`` and ``ffprobe`` deterministically.

    Order:
    1. ``data/studio/runtime/active_ffmpeg.json`` (when pointing to an active installed binary)
    2. ``<BASE_DIR>/media-tools/`` (canonical bundled directory per IND-05)
    3. ``shutil.which("ffmpeg")`` / ``shutil.which("ffprobe")``
    4. Optional ``imageio_ffmpeg`` fallback if installed.
    """
    app_base = Path(base_dir).resolve() if base_dir is not None else get_app_base_dir()
    active_cfg = _read_active_ffmpeg_json(app_base)

    # 1. Active runtime pointer (e.g. ffmpeg_full installed via Codec Center)
    if active_cfg is not None:
        raw_profile = str(active_cfg.get("profile") or "").strip()
        if raw_profile and raw_profile != "bundled_essentials":
            ffmpeg_candidate: Path | None = None
            ffprobe_candidate: Path | None = None

            raw_ffmpeg = active_cfg.get("ffmpegPath") or active_cfg.get("ffmpeg_path")
            raw_ffprobe = active_cfg.get("ffprobePath") or active_cfg.get("ffprobe_path")
            raw_bin_dir = active_cfg.get("binDir") or active_cfg.get("bin_dir")

            if isinstance(raw_ffmpeg, str) and raw_ffmpeg.strip():
                p = Path(raw_ffmpeg)
                if p.is_file():
                    ffmpeg_candidate = p.resolve()
            if isinstance(raw_ffprobe, str) and raw_ffprobe.strip():
                p = Path(raw_ffprobe)
                if p.is_file():
                    ffprobe_candidate = p.resolve()

            if isinstance(raw_bin_dir, str) and raw_bin_dir.strip():
                bin_dir = Path(raw_bin_dir)
                if ffmpeg_candidate is None:
                    ffmpeg_candidate = _find_binary_in_dir(bin_dir, "ffmpeg")
                if ffprobe_candidate is None:
                    ffprobe_candidate = _find_binary_in_dir(bin_dir, "ffprobe")

            if ffmpeg_candidate is not None:
                profile = raw_profile if raw_profile in VALID_FFMPEG_PROFILES else "ffmpeg_full"
                if ffprobe_candidate is None:
                    ffprobe_candidate = _find_binary_in_dir(ffmpeg_candidate.parent, "ffprobe")
                return ResolvedFFmpegBinaries(
                    ffmpeg_path=ffmpeg_candidate,
                    ffprobe_path=ffprobe_candidate,
                    profile=profile,
                    source="active_ffmpeg_json",
                    active_config=active_cfg,
                )

    # 2. Bundled media-tools/ directory (IND-05: hyphenated)
    media_tools_dir = app_base / "media-tools"
    bundled_ffmpeg = _find_binary_in_dir(media_tools_dir, "ffmpeg")
    bundled_ffprobe = _find_binary_in_dir(media_tools_dir, "ffprobe")
    if bundled_ffmpeg is not None:
        return ResolvedFFmpegBinaries(
            ffmpeg_path=bundled_ffmpeg,
            ffprobe_path=bundled_ffprobe,
            profile="bundled_essentials",
            source="bundled_media_tools",
            active_config=active_cfg,
        )

    # 3. System PATH via shutil.which()
    which_ffmpeg = shutil.which("ffmpeg")
    which_ffprobe = shutil.which("ffprobe")
    if which_ffmpeg:
        return ResolvedFFmpegBinaries(
            ffmpeg_path=Path(which_ffmpeg).resolve(),
            ffprobe_path=Path(which_ffprobe).resolve() if which_ffprobe else bundled_ffprobe,
            profile="system_path",
            source="system_path",
            active_config=active_cfg,
        )

    # 4. Fallback to imageio-ffmpeg if available
    try:
        import imageio_ffmpeg  # type: ignore[import-not-found]

        img_ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
        if img_ffmpeg and Path(img_ffmpeg).is_file():
            return ResolvedFFmpegBinaries(
                ffmpeg_path=Path(img_ffmpeg).resolve(),
                ffprobe_path=bundled_ffprobe,
                profile="imageio_ffmpeg",
                source="imageio_ffmpeg",
                active_config=active_cfg,
            )
    except Exception:
        pass

    return ResolvedFFmpegBinaries(
        ffmpeg_path=None,
        ffprobe_path=bundled_ffprobe,
        profile="system_path",
        source="missing",
        active_config=active_cfg,
    )


def _hash_binary_file(path: Path | None) -> str:
    if path is None or not path.is_file():
        return "missing"
    digest = hashlib.sha256()
    try:
        with path.open("rb") as fh:
            while True:
                chunk = fh.read(1024 * 1024)
                if not chunk:
                    break
                digest.update(chunk)
        return digest.hexdigest()
    except OSError:
        return "unreadable"


def _normalize_gpu_vendor(text: str) -> str:
    lowered = text.lower()
    if "amd" in lowered or "radeon" in lowered or "advanced micro" in lowered:
        return "amd"
    if "nvidia" in lowered or "geforce" in lowered or "rtx" in lowered or "quadro" in lowered:
        return "nvidia"
    if "intel" in lowered or "uhd" in lowered or "iris" in lowered or "arc" in lowered:
        return "intel"
    return "unknown"


def detect_gpu_adapters_win32() -> list[dict[str, str]]:
    """Collect GPU adapter names and driver versions on Windows via PowerShell CIM."""
    if os.name != "nt":
        return []
    try:
        res = subprocess.run(
            [
                "powershell",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Get-CimInstance Win32_VideoController | "
                "Select-Object Name,DriverVersion,AdapterCompatibility | ConvertTo-Json -Compress",
            ],
            capture_output=True,
            text=True,
            timeout=2.5,
            stdin=subprocess.DEVNULL,
            creationflags=CREATE_NO_WINDOW,
        )
        if res.returncode == 0 and res.stdout.strip():
            parsed = json.loads(res.stdout)
            items = parsed if isinstance(parsed, list) else [parsed]
            return [
                {
                    "name": str(item.get("Name") or ""),
                    "driverVersion": str(item.get("DriverVersion") or ""),
                    "vendor": _normalize_gpu_vendor(
                        str(item.get("AdapterCompatibility") or item.get("Name") or "")
                    ),
                }
                for item in items
                if isinstance(item, dict) and item.get("Name")
            ]
    except Exception:
        pass
    return []


def _default_subprocess_runner(
    cmd: list[str],
    *,
    timeout: float = 3.0,
    cwd: str | None = None,
    env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    kwargs: dict[str, Any] = {
        "capture_output": True,
        "text": True,
        "timeout": timeout,
        "stdin": subprocess.DEVNULL,
        "cwd": cwd,
        "env": env,
    }
    if sys.platform == "win32":
        kwargs["creationflags"] = CREATE_NO_WINDOW
    return subprocess.run(cmd, **kwargs)


def _parse_ffmpeg_version(stdout: str) -> str:
    first_line = (stdout.splitlines() or [""])[0].strip()
    match = re.search(r"ffmpeg version\s+([^\s]+)", first_line, re.IGNORECASE)
    if match:
        return match.group(1)
    return first_line[:64] if first_line else "unknown"


def _parse_codec_list(stdout: str) -> set[str]:
    """Parse ``ffmpeg -decoders`` or ``ffmpeg -encoders`` output into a set of codec names."""
    found: set[str] = set()
    in_table = False
    for line in stdout.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.startswith("------"):
            in_table = True
            continue
        if not in_table:
            continue
        parts = stripped.split()
        if len(parts) >= 2:
            found.add(parts[1].strip().lower())
    return found


def _parse_filter_list(stdout: str) -> set[str]:
    """Parse ``ffmpeg -filters`` output into a set of filter names."""
    found: set[str] = set()
    in_table = False
    for line in stdout.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.startswith("---"):
            in_table = True
            continue
        if not in_table:
            continue
        parts = stripped.split()
        if len(parts) >= 2:
            found.add(parts[1].strip().lower())
    return found


def _classify_hw_failure(stderr: str, timed_out: bool = False) -> str:
    if timed_out:
        return "timeout"
    lowered = (stderr or "").lower()
    if any(
        token in lowered
        for token in (
            "amf_not_supported",
            "minimum required nvidia driver",
            "driver does not support",
            "cannot load",
            "libcuda",
            "amfrt64",
            "mfx",
        )
    ):
        return "driver_outdated_or_missing"
    if any(
        token in lowered
        for token in (
            "no capable devices",
            "no device",
            "cannot open",
            "device creation failed",
            "failed to create",
            "vaapi",
            "no nvidia",
        )
    ):
        return "no_compatible_gpu"
    if "unknown encoder" in lowered or "encoder not found" in lowered:
        return "encoder_not_compiled"
    return "smoke_test_failed"


def _smoke_test_hw_encoder(
    ffmpeg_bin: Path,
    encoder: str,
    *,
    available_encoders: set[str],
    probe_dir: Path,
    env: dict[str, str],
    runner: SubprocessRunner,
) -> dict[str, Any]:
    """RT-07: Real 1-frame ``testsrc2`` smoke-probe for a hardware video encoder."""
    fallback_enc = "libx265" if encoder.startswith("hevc_") else "libx264"

    vendor = "amd" if encoder.endswith("_amf") else ("nvidia" if encoder.endswith("_nvenc") else ("intel" if encoder.endswith("_qsv") else "cpu"))
    codec_family = "hevc" if encoder.startswith("hevc_") else "h264"
    base_meta = {"encoder": encoder, "vendor": vendor, "codec": codec_family}

    if encoder not in available_encoders:
        return {
            **base_meta,
            "available": False,
            "supports10Bit": False,
            "probeMs": 0,
            "failureReason": "encoder_not_compiled",
            "failureDetail": f"{encoder} not present in ffmpeg -encoders",
            "fallbackEncoder": fallback_enc,
        }

    cmd = [
        str(ffmpeg_bin),
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=256x256:rate=25:duration=0.04",
        "-frames:v",
        "1",
        "-pix_fmt",
        "nv12",
        "-c:v",
        encoder,
        "-f",
        "null",
        "-",
    ]
    t0 = time.perf_counter()
    try:
        res = runner(cmd, timeout=3.0, cwd=str(probe_dir), env=env)
        elapsed_ms = int(round((time.perf_counter() - t0) * 1000))
    except subprocess.TimeoutExpired:
        elapsed_ms = int(round((time.perf_counter() - t0) * 1000))
        return {
            **base_meta,
            "available": False,
            "supports10Bit": False,
            "probeMs": elapsed_ms,
            "failureReason": "timeout",
            "failureDetail": f"Smoke test for {encoder} timed out after 3.0s",
            "fallbackEncoder": fallback_enc,
        }
    except OSError as exc:
        elapsed_ms = int(round((time.perf_counter() - t0) * 1000))
        return {
            **base_meta,
            "available": False,
            "supports10Bit": False,
            "probeMs": elapsed_ms,
            "failureReason": "smoke_test_failed",
            "failureDetail": str(exc)[:240],
            "fallbackEncoder": fallback_enc,
        }

    if res.returncode != 0:
        stderr_tail = (res.stderr or "").strip()[-240:]
        return {
            **base_meta,
            "available": False,
            "supports10Bit": False,
            "probeMs": elapsed_ms,
            "failureReason": _classify_hw_failure(stderr_tail),
            "failureDetail": stderr_tail or f"exit_code={res.returncode}",
            "fallbackEncoder": fallback_enc,
        }

    supports_10bit = False
    if encoder in HW_10BIT_CANDIDATES:
        cmd_10bit = [
            str(ffmpeg_bin),
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=256x256:rate=25:duration=0.04",
            "-frames:v",
            "1",
            "-pix_fmt",
            "p010le",
            "-c:v",
            encoder,
            "-profile:v",
            "main10",
            "-f",
            "null",
            "-",
        ]
        try:
            res_10 = runner(cmd_10bit, timeout=3.0, cwd=str(probe_dir), env=env)
            supports_10bit = res_10.returncode == 0
        except Exception:
            supports_10bit = False

    return {
        **base_meta,
        "available": True,
        "supports10Bit": supports_10bit,
        "probeMs": elapsed_ms,
        "failureReason": None,
        "failureDetail": None,
        "fallbackEncoder": None,
    }


def _probe_image_capabilities(available_decoders: set[str]) -> dict[str, Any]:
    """Detect Pillow, pillow_heif, AVIF, WebP, ImageCms, and rawpy support."""
    pillow_available = False
    pillow_version = ""
    webp_supported = False
    image_cms_supported = False
    pillow_heif_available = False
    pillow_heif_version = ""
    avif_supported = False
    rawpy_available = False
    rawpy_version = ""

    try:
        import PIL
        from PIL import features as pil_features

        pillow_available = True
        pillow_version = str(getattr(PIL, "__version__", "unknown"))
        webp_supported = bool(pil_features.check("webp"))
        try:
            from PIL import ImageCms

            ImageCms.createProfile("sRGB")
            image_cms_supported = True
        except Exception:
            image_cms_supported = False
    except Exception:
        pillow_available = False

    try:
        import pillow_heif  # type: ignore[import-not-found]

        pillow_heif_available = True
        pillow_heif_version = str(getattr(pillow_heif, "__version__", "unknown"))
        avif_supported = True
    except Exception:
        pillow_heif_available = False

    if not avif_supported and ("av1" in available_decoders or "libdav1d" in available_decoders):
        avif_supported = True

    try:
        import rawpy  # type: ignore[import-not-found]

        rawpy_available = True
        rawpy_version = str(getattr(rawpy, "__version__", "unknown"))
    except Exception:
        rawpy_available = False

    ffmpeg_heic_fallback = "hevc" in available_decoders
    ffmpeg_dng_fallback = "tiff" in available_decoders or "mjpeg" in available_decoders

    return {
        "pillow": pillow_available,
        "pillowVersion": pillow_version,
        "pillowHeif": pillow_heif_available,
        "pillowHeifVersion": pillow_heif_version,
        "avif": avif_supported,
        "webp": webp_supported,
        "pillowIcc": image_cms_supported,
        "rawpy": rawpy_available,
        "rawpyVersion": rawpy_version,
        "ffmpegHeicFallback": ffmpeg_heic_fallback,
        "ffmpegDngFallback": ffmpeg_dng_fallback,
    }


def _build_missing_recommendations(
    *,
    ffmpeg_available: bool,
    filters: dict[str, bool],
    decoders: dict[str, bool],
    hw_encoders: dict[str, dict[str, Any]],
    image_decoders: dict[str, Any],
) -> list[dict[str, Any]]:
    """Build actionable recommendations for the in-app Codec Center."""
    recommendations: list[dict[str, Any]] = []

    if not ffmpeg_available:
        recommendations.append(
            {
                "componentId": "ffmpeg_full",
                "severity": "critical",
                "reasonCode": "FFMPEG_MISSING",
                "title": "Motor FFmpeg ausente",
                "recommendation": "Instale o pacote FFmpeg Completo pela Central de Codecs para habilitar preview e exportação.",
                "actionType": "in_app_download",
                "fallbackActive": None,
            }
        )
        return recommendations

    if not filters.get("librubberband", False):
        recommendations.append(
            {
                "componentId": "ffmpeg_full",
                "severity": "optional",
                "reasonCode": "FILTER_LIBRUBBERBAND_MISSING",
                "title": "FFmpeg Completo (Rubber Band)",
                "recommendation": (
                    "Instale o pacote FFmpeg Completo para desbloquear mudança de pitch/voz "
                    "profissional com librubberband."
                ),
                "actionType": "in_app_download",
                "fallbackActive": "asetrate+aresample+atempo",
            }
        )

    if not image_decoders.get("pillowHeif", False):
        recommendations.append(
            {
                "componentId": "image_heif_pack",
                "severity": "optional",
                "reasonCode": "CODEC_HEIF_UNAVAILABLE",
                "title": "Suporte nativo HEIC / AVIF (pillow-heif)",
                "recommendation": (
                    "Pacote pillow-heif não detectado; fotos HEIC/AVIF usarão fallback via FFmpeg "
                    "quando disponível."
                ),
                "actionType": "bundled_status",
                "fallbackActive": "ffmpeg_fallback" if image_decoders.get("ffmpegHeicFallback") else None,
            }
        )

    if not decoders.get("hevc", False):
        recommendations.append(
            {
                "componentId": "win_hevc_extension",
                "severity": "optional",
                "reasonCode": "DECODER_HEVC_MISSING",
                "title": "Decodificador HEVC (H.265)",
                "recommendation": "Instale a Extensão HEVC ou use o Proxy Automático H.264.",
                "actionType": "os_store_optional",
                "fallbackActive": "mandatory_proxy_h264",
            }
        )

    if not decoders.get("av1", False):
        recommendations.append(
            {
                "componentId": "win_av1_extension",
                "severity": "optional",
                "reasonCode": "DECODER_AV1_MISSING",
                "title": "Decodificador AV1",
                "recommendation": "Instale a Extensão AV1 do Windows ou use o Proxy Automático H.264.",
                "actionType": "os_store_optional",
                "fallbackActive": "mandatory_proxy_h264",
            }
        )

    vendor_map = {
        "amf": ("hw_accel_amd_amf", "AMD Radeon (AMF)"),
        "nvenc": ("hw_accel_nvidia_nvenc", "NVIDIA GeForce (NVENC)"),
        "qsv": ("hw_accel_intel_qsv", "Intel Quick Sync (QSV)"),
    }
    added_vendors: set[str] = set()
    for enc_name, info in hw_encoders.items():
        if info.get("available"):
            continue
        reason = info.get("failureReason")
        if reason in ("driver_outdated_or_missing", "smoke_test_failed", "timeout"):
            for suffix, (comp_id, label) in vendor_map.items():
                if enc_name.endswith(f"_{suffix}") and comp_id not in added_vendors:
                    added_vendors.add(comp_id)
                    recommendations.append(
                        {
                            "componentId": comp_id,
                            "severity": "warning",
                            "reasonCode": f"HW_ENCODER_{reason.upper()}",
                            "title": f"Aceleração GPU {label}",
                            "recommendation": (
                                f"O encoder {enc_name} falhou no smoke-test ({reason}). "
                                "Atualize o driver da GPU ou continue exportando via CPU (libx264)."
                            ),
                            "actionType": "driver_assistant",
                            "fallbackActive": "libx264",
                        }
                    )

    return recommendations


def _compute_probe_fingerprint(
    ffmpeg_path: Path | None,
    ffmpeg_bin_sha256: str,
    gpu_signature: str,
    image_decoders: dict[str, Any],
) -> str:
    raw = "|".join(
        [
            str(ffmpeg_path) if ffmpeg_path else "missing",
            ffmpeg_bin_sha256,
            gpu_signature,
            str(image_decoders.get("pillowVersion", "")),
            str(image_decoders.get("pillowHeifVersion", "")),
            str(image_decoders.get("rawpyVersion", "")),
        ]
    )
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _load_cached_capabilities(
    db_file: Path,
    probe_fingerprint: str,
) -> dict[str, Any] | None:
    conn = open_studio_connection(db_file)
    try:
        row = conn.execute(
            """
            SELECT
                probe_fingerprint,
                ffmpeg_profile,
                ffmpeg_version,
                ffmpeg_bin_sha256,
                gpu_signature,
                capabilities_json,
                probe_duration_ms,
                probed_at
            FROM studio_runtime_capabilities
            WHERE probe_fingerprint = ?;
            """,
            (probe_fingerprint,),
        ).fetchone()
        if row is None:
            return None
        payload = json.loads(row["capabilities_json"])
        if isinstance(payload, dict):
            hw = payload.get("hwEncoders")
            if isinstance(hw, dict):
                for enc_name, enc_info in hw.items():
                    if isinstance(enc_info, dict):
                        enc_info.setdefault("encoder", enc_name)
                        enc_info.setdefault(
                            "vendor",
                            "amd" if enc_name.endswith("_amf") else ("nvidia" if enc_name.endswith("_nvenc") else ("intel" if enc_name.endswith("_qsv") else "cpu")),
                        )
                        enc_info.setdefault("codec", "hevc" if enc_name.startswith("hevc_") else "h264")
            payload["probeCached"] = True
            payload["probeFingerprint"] = row["probe_fingerprint"]
            payload["probedAt"] = row["probed_at"]
            payload["probeDurationMs"] = int(row["probe_duration_ms"])
            return payload
        return None
    finally:
        conn.close()


def _save_cached_capabilities(
    db_file: Path,
    *,
    probe_fingerprint: str,
    ffmpeg_profile: str,
    ffmpeg_version: str,
    ffmpeg_bin_sha256: str,
    gpu_signature: str,
    capabilities: dict[str, Any],
    probe_duration_ms: int,
    probed_at: str,
) -> None:
    profile = ffmpeg_profile if ffmpeg_profile in VALID_FFMPEG_PROFILES else "system_path"
    serialized = json.dumps(capabilities, ensure_ascii=False, separators=(",", ":"))
    conn = open_studio_connection(db_file)
    try:
        conn.execute(
            """
            INSERT OR REPLACE INTO studio_runtime_capabilities (
                probe_fingerprint,
                ffmpeg_profile,
                ffmpeg_version,
                ffmpeg_bin_sha256,
                gpu_signature,
                capabilities_json,
                probe_duration_ms,
                probed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?);
            """,
            (
                probe_fingerprint,
                profile,
                ffmpeg_version,
                ffmpeg_bin_sha256,
                gpu_signature,
                serialized,
                int(probe_duration_ms),
                probed_at,
            ),
        )
        conn.commit()
    finally:
        conn.close()


def probe_runtime_capabilities(
    force_refresh: bool = False,
    db_path: str | os.PathLike[str] | None = None,
    *,
    base_dir: str | os.PathLike[str] | None = None,
    runner: SubprocessRunner | None = None,
    gpu_adapters: list[dict[str, str]] | None = None,
) -> dict[str, Any]:
    """Probe FFmpeg, hardware encoders (RT-07), filters, and image decoders with SQLite caching.

    Results are persisted in ``studio_runtime_capabilities`` (schema v9, explicit column lists only).
    """
    t_start = time.perf_counter()
    db_file = Path(db_path) if db_path is not None else get_studio_db_path(base_dir)
    init_studio_db(db_file)

    resolved = resolve_ffmpeg_binaries(base_dir=base_dir)
    ffmpeg_bin_sha256 = _hash_binary_file(resolved.ffmpeg_path)
    adapters = detect_gpu_adapters_win32() if gpu_adapters is None else list(gpu_adapters)
    gpu_signature = ";".join(
        f"{a.get('vendor', '')}:{a.get('name', '')}:{a.get('driverVersion', '')}"
        for a in adapters
    )

    # Light image package metadata for fingerprint before full probe
    prelim_img = _probe_image_capabilities(set())
    fingerprint = _compute_probe_fingerprint(
        resolved.ffmpeg_path,
        ffmpeg_bin_sha256,
        gpu_signature,
        prelim_img,
    )

    if not force_refresh:
        cached = _load_cached_capabilities(db_file, fingerprint)
        if cached is not None:
            return cached

    exec_runner = _default_subprocess_runner if runner is None else runner
    probe_dir = get_studio_temp_dir(base_dir=base_dir, job_id="probe")
    isolated_env = build_isolated_subprocess_env(base_dir=base_dir, job_id="probe")

    ffmpeg_version = "missing"
    raw_decoders: set[str] = set()
    raw_encoders: set[str] = set()
    raw_filters: set[str] = set()

    if resolved.ffmpeg_path is not None:
        ff = str(resolved.ffmpeg_path)
        try:
            ver_res = exec_runner([ff, "-version"], timeout=3.0, cwd=str(probe_dir), env=isolated_env)
            if ver_res.returncode == 0:
                ffmpeg_version = _parse_ffmpeg_version(ver_res.stdout)
        except Exception as exc:
            logger.warning("ffmpeg -version probe failed: %s", exc)

        try:
            dec_res = exec_runner(
                [ff, "-hide_banner", "-decoders"], timeout=4.0, cwd=str(probe_dir), env=isolated_env
            )
            if dec_res.returncode == 0:
                raw_decoders = _parse_codec_list(dec_res.stdout)
        except Exception as exc:
            logger.warning("ffmpeg -decoders probe failed: %s", exc)

        try:
            enc_res = exec_runner(
                [ff, "-hide_banner", "-encoders"], timeout=4.0, cwd=str(probe_dir), env=isolated_env
            )
            if enc_res.returncode == 0:
                raw_encoders = _parse_codec_list(enc_res.stdout)
        except Exception as exc:
            logger.warning("ffmpeg -encoders probe failed: %s", exc)

        try:
            flt_res = exec_runner(
                [ff, "-hide_banner", "-filters"], timeout=4.0, cwd=str(probe_dir), env=isolated_env
            )
            if flt_res.returncode == 0:
                raw_filters = _parse_filter_list(flt_res.stdout)
        except Exception as exc:
            logger.warning("ffmpeg -filters probe failed: %s", exc)

    decoders_map = {
        key: any(alias in raw_decoders for alias in aliases)
        for key, aliases in DECODERS_TRACKED.items()
    }
    encoders_map = {
        key: any(alias in raw_encoders for alias in aliases)
        for key, aliases in ENCODERS_TRACKED.items()
    }
    sw_encoders_map = {enc: (enc in raw_encoders) for enc in SW_ENCODERS_TRACKED}
    filters_map = {
        key: any(alias in raw_filters for alias in aliases)
        for key, aliases in FILTERS_TRACKED.items()
    }
    filters_map["zscaleTonemap"] = bool(filters_map["zscale"] and filters_map["tonemap"])
    filters_map["libass"] = bool(filters_map["ass"])
    filters_map["vidstab"] = bool(filters_map["vidstabdetect"] and filters_map["vidstabtransform"])

    # RT-07: Real smoke-probe for detected hardware encoders in parallel
    hw_encoders_map: dict[str, dict[str, Any]] = {}
    if resolved.ffmpeg_path is not None:
        with ThreadPoolExecutor(max_workers=4) as pool:
            futures = {
                enc: pool.submit(
                    _smoke_test_hw_encoder,
                    resolved.ffmpeg_path,
                    enc,
                    available_encoders=raw_encoders,
                    probe_dir=probe_dir,
                    env=isolated_env,
                    runner=exec_runner,
                )
                for enc in HW_ENCODERS_ORDERED
            }
            for enc, fut in futures.items():
                hw_encoders_map[enc] = fut.result()
    else:
        for enc in HW_ENCODERS_ORDERED:
            hw_encoders_map[enc] = {
                "available": False,
                "supports10Bit": False,
                "probeMs": 0,
                "failureReason": "ffmpeg_missing",
                "failureDetail": "FFmpeg binary not found",
                "fallbackEncoder": "libx265" if enc.startswith("hevc_") else "libx264",
            }

    # Determine preferred H.264 encoder with deterministic fallback to libx264 (RT-07)
    preferred_video_encoder = "libx264"
    hw_fallback_reason: str | None = None
    h264_hw_candidates = ("h264_amf", "h264_nvenc", "h264_qsv", "h264_vaapi")
    for cand in h264_hw_candidates:
        if hw_encoders_map.get(cand, {}).get("available"):
            preferred_video_encoder = cand
            break
    else:
        failed_compiled = [
            f"{cand}:{hw_encoders_map[cand]['failureReason']}"
            for cand in h264_hw_candidates
            if cand in raw_encoders and not hw_encoders_map[cand]["available"]
        ]
        if failed_compiled:
            hw_fallback_reason = (
                f"Hardware encoder smoke-test failed ({', '.join(failed_compiled)}); "
                "falling back to libx264"
            )
        else:
            hw_fallback_reason = "No hardware H.264 encoder available; using libx264"

    image_decoders = _probe_image_capabilities(raw_decoders)
    missing_recommendations = _build_missing_recommendations(
        ffmpeg_available=resolved.ffmpeg_path is not None,
        filters=filters_map,
        decoders=decoders_map,
        hw_encoders=hw_encoders_map,
        image_decoders=image_decoders,
    )

    probe_duration_ms = int(round((time.perf_counter() - t_start) * 1000))
    probed_at = _utc_now_iso()

    capabilities: dict[str, Any] = {
        "probeFingerprint": fingerprint,
        "probeCached": False,
        "probeDurationMs": probe_duration_ms,
        "probedAt": probed_at,
        "ffmpeg": {
            "available": resolved.ffmpeg_path is not None,
            "version": ffmpeg_version,
            "activeProfile": resolved.profile,
            "source": resolved.source,
            "binPathSanitized": resolved.ffmpeg_path.name if resolved.ffmpeg_path else None,
            "ffprobeAvailable": resolved.ffprobe_path is not None,
            "binSha256": ffmpeg_bin_sha256,
        },
        "gpuAdapters": adapters,
        "decoders": decoders_map,
        "encoders": encoders_map,
        "hwEncoders": hw_encoders_map,
        "swEncoders": sw_encoders_map,
        "preferredVideoEncoder": preferred_video_encoder,
        "hwFallbackReason": hw_fallback_reason,
        "filters": filters_map,
        "imageDecoders": image_decoders,
        "missingRecommendations": missing_recommendations,
    }

    _save_cached_capabilities(
        db_file,
        probe_fingerprint=fingerprint,
        ffmpeg_profile=resolved.profile,
        ffmpeg_version=ffmpeg_version,
        ffmpeg_bin_sha256=ffmpeg_bin_sha256,
        gpu_signature=gpu_signature,
        capabilities=capabilities,
        probe_duration_ms=probe_duration_ms,
        probed_at=probed_at,
    )
    return capabilities
