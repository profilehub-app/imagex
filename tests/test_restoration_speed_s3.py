"""Comprehensive pytest suite for Sprint 3 WS3 (Optical Flow, Speed Ramp & Restoration)."""
from __future__ import annotations

import math
from pathlib import Path
import re
import subprocess

from fastapi import FastAPI
from fastapi.testclient import TestClient
import numpy as np
from PIL import Image
import pytest

from src.server.studio.auth_allowlist import is_studio_query_auth_allowed
from src.server.studio.filters.restoration_speed_filter import (
    DEFLICKER_MODES,
    SPEED_RAMP_PRESETS,
    DeflickerSpec,
    DenoiseSpec,
    EnhancerSpec,
    MotionBlurSpec,
    OpticalFlowSpec,
    RestorationSpeedConfig,
    SpeedRampPoint,
    SpeedRampSpec,
    analyze_speed_ramp,
    build_atempo_chain,
    build_atempo_stages,
    build_deflicker_filter,
    build_denoise_filter,
    build_fast_enhancer_filter,
    build_motion_blur_filter,
    build_optical_flow_filter,
    build_restoration_speed_filters,
    expand_speed_ramp_preset,
)
from src.server.studio.restoration_service import (
    DEFAULT_TILE_OVERLAP,
    DEFAULT_TILE_SIZE,
    check_model_availability,
    enhance_media,
    generate_preview_sample,
    resolve_optical_flow_backend,
    upscale_image_tiled,
)
from src.server.studio.routes.restoration_speed_routes import restoration_speed_router


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _make_test_video(path: Path, *, duration_sec: float = 2.0, width: int = 160, height: int = 90) -> Path:
    """Create a tiny real MP4 with video + audio via FFmpeg for end-to-end tests."""
    cmd = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        f"testsrc=duration={duration_sec}:size={width}x{height}:rate=24",
        "-f",
        "lavfi",
        "-i",
        f"sine=frequency=440:duration={duration_sec}:sample_rate=48000",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-shortest",
        str(path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=False)
    assert res.returncode == 0, f"FFmpeg failed creating fixture video: {res.stderr}"
    return path


def _build_test_app(base_dir: Path) -> FastAPI:
    app = FastAPI()
    app.state.studio_base_dir = base_dir
    app.include_router(restoration_speed_router, prefix="/api/studio")
    return app


# ---------------------------------------------------------------------------
# 1. Speed Ramp: Presets, Exact Duration, setpts & atempo (0.1x .. 16x)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("preset", list(SPEED_RAMP_PRESETS.keys()))
def test_speed_ramp_all_presets_expand_and_analyze(preset: str) -> None:
    pts = expand_speed_ramp_preset(preset, 4_000_000)
    assert pts[0].time_us == 0
    assert pts[-1].time_us == 4_000_000
    assert all(0.1 <= p.speed <= 16.0 for p in pts)

    analysis = analyze_speed_ramp(SpeedRampSpec(enabled=True, preset=preset), 4_000_000)
    assert analysis.source_duration_us == 4_000_000
    assert analysis.output_duration_us > 0
    assert 0.1 <= analysis.average_speed <= 16.0
    if preset != "custom":
        assert analysis.video_setpts_expr.startswith("setpts=")


def test_speed_ramp_exact_analytical_duration() -> None:
    # Constant 2.0x over 4s -> exactly 2.0s
    const_analysis = analyze_speed_ramp(
        SpeedRampSpec(
            enabled=True,
            preset="custom",
            points=(SpeedRampPoint(0, 2.0), SpeedRampPoint(4_000_000, 2.0)),
        ),
        4_000_000,
    )
    assert const_analysis.output_duration_us == 2_000_000
    assert const_analysis.video_setpts_expr == "setpts=PTS/2"

    # Linear ramp 1.0x -> 4.0x over 3s: integral = 3 * ln(4/1) / (4 - 1) = ln(4) seconds
    expected_us = round(3_000_000 * math.log(4.0) / 3.0)
    ramp_analysis = analyze_speed_ramp(
        SpeedRampSpec(
            enabled=True,
            preset="custom",
            points=(SpeedRampPoint(0, 1.0), SpeedRampPoint(3_000_000, 4.0)),
        ),
        3_000_000,
    )
    assert abs(ramp_analysis.output_duration_us - expected_us) <= 2
    assert "log(" in ramp_analysis.video_setpts_expr
    assert "/TB" in ramp_analysis.video_setpts_expr


@pytest.mark.parametrize("speed", [0.1, 0.25, 0.5, 0.75, 1.5, 2.0, 3.5, 8.0, 16.0])
def test_atempo_chaining_covers_0_1x_to_16x(speed: float) -> None:
    stages = build_atempo_stages(speed)
    assert len(stages) >= 1
    assert all(0.5 - 1e-6 <= s <= 2.0 + 1e-6 for s in stages)
    product = math.prod(stages)
    assert product == pytest.approx(speed, rel=1e-3)

    chain = build_atempo_chain(speed, preserve_pitch=True)
    assert chain.count("atempo=") == len(stages)

    no_pitch = build_atempo_chain(speed, preserve_pitch=False, sample_rate=48_000)
    assert no_pitch.startswith("asetrate=")
    assert "aresample=48000" in no_pitch


def test_atempo_1x_is_noop() -> None:
    assert build_atempo_stages(1.0) == ()
    assert build_atempo_chain(1.0) == ""


# ---------------------------------------------------------------------------
# 2. Optical Flow, Motion Blur, Deflicker, Denoise & Fast Enhancer
# ---------------------------------------------------------------------------


def test_optical_flow_modes_and_rife_fallback(tmp_path: Path) -> None:
    f_none, eff_none, rife_none, note_none = build_optical_flow_filter(OpticalFlowSpec(mode="none"))
    assert f_none == "" and eff_none == "none" and not rife_none and note_none is None

    f_blend, eff_blend, _, _ = build_optical_flow_filter(
        OpticalFlowSpec(mode="frame_blending", target_fps=60.0)
    )
    assert f_blend == "minterpolate=fps=60:mi_mode=blend"
    assert eff_blend == "frame_blending"

    f_mci, eff_mci, _, _ = build_optical_flow_filter(
        OpticalFlowSpec(mode="optical_flow_mci", target_fps=60.0)
    )
    assert f_mci == "minterpolate=fps=60:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1"
    assert eff_mci == "optical_flow_mci"

    # RIFE ONNX requested when model is NOT installed -> deterministic MCI fallback
    res = resolve_optical_flow_backend(
        OpticalFlowSpec(mode="rife_onnx", target_fps=60.0),
        base_dir=tmp_path,
    )
    assert res.requested_mode == "rife_onnx"
    assert res.effective_mode == "optical_flow_mci"
    assert res.fallback_used is True
    assert not res.rife_hook_active
    assert "mi_mode=mci" in res.filter_expr
    assert res.reason is not None and len(res.reason) > 0


def test_motion_blur_proportional_to_shutter_angle_and_samples() -> None:
    assert build_motion_blur_filter(MotionBlurSpec(enabled=False)) == ""
    assert build_motion_blur_filter(MotionBlurSpec(enabled=True, shutter_angle=0.0, samples=8)) == ""

    low = build_motion_blur_filter(MotionBlurSpec(enabled=True, shutter_angle=90.0, samples=12))
    high = build_motion_blur_filter(MotionBlurSpec(enabled=True, shutter_angle=360.0, samples=12))
    assert low.startswith("tmix=frames=")
    assert high.startswith("tmix=frames=12:weights=")

    low_frames = int(re.search(r"frames=(\d+)", low).group(1))
    high_frames = int(re.search(r"frames=(\d+)", high).group(1))
    assert 2 <= low_frames < high_frames <= 16


@pytest.mark.parametrize("mode", DEFLICKER_MODES)
def test_deflicker_all_modes(mode: str) -> None:
    expr = build_deflicker_filter(DeflickerSpec(enabled=True, size=9, mode=mode))
    assert expr == f"deflicker=size=9:mode={mode}"


def test_denoise_hqdn3d_and_nlmeans_odd_windows() -> None:
    assert build_denoise_filter(DenoiseSpec(mode="none")) == ""

    fast = build_denoise_filter(
        DenoiseSpec(mode="hqdn3d", luma_spatial=4.0, chroma_spatial=3.0, luma_tmp=6.0, chroma_tmp=4.5)
    )
    assert fast == "hqdn3d=4:3:6:4.5"

    # Even patch/research values must be coerced to odd integers for FFmpeg nlmeans
    hq = build_denoise_filter(
        DenoiseSpec(mode="nlmeans", nlmeans_strength=2.5, nlmeans_patch=6, nlmeans_research=14)
    )
    assert hq == "nlmeans=s=2.5:p=7:r=15"


def test_fast_enhancer_and_full_filter_plan() -> None:
    fast = build_fast_enhancer_filter(EnhancerSpec(mode="fast"))
    assert "hqdn3d=" in fast
    assert "unsharp=" in fast
    assert "eq=contrast=" in fast

    plan = build_restoration_speed_filters(
        RestorationSpeedConfig(
            speed_ramp=SpeedRampSpec(enabled=True, preset="bullet"),
            optical_flow=OpticalFlowSpec(mode="rife_onnx", target_fps=60),
            motion_blur=MotionBlurSpec(enabled=True, shutter_angle=180, samples=6),
            deflicker=DeflickerSpec(enabled=True, size=5, mode="am"),
            denoise=DenoiseSpec(mode="hqdn3d"),
            enhancer=EnhancerSpec(mode="fast"),
        ),
        source_duration_us=3_000_000,
        rife_available=False,
    )
    assert "deflicker=" in plan.video_chain
    assert "hqdn3d=" in plan.video_chain
    assert "unsharp=" in plan.video_chain
    assert "setpts=" in plan.video_chain
    assert "minterpolate=" in plan.video_chain
    assert "tmix=" in plan.video_chain
    assert "atempo=" in plan.audio_chain
    assert len(plan.fallback_notes) == 1


# ---------------------------------------------------------------------------
# 3. Tiled HD AI Upscale (256x256, 16px overlap) Seam-Free Reconstruction
# ---------------------------------------------------------------------------


def test_tiled_upscale_256x256_overlap_16px_seam_free_reconstruction() -> None:
    """Verify 256x256 tiling with 16px overlap reconstructs a smooth multi-tile gradient seamlessly."""
    in_h, in_w = 560, 540  # Forces 3x3 = 9 tiles at 256x256 with 16px overlap (stride 240)
    yy = np.linspace(0.0, 1.0, in_h, dtype=np.float32)[:, None]
    xx = np.linspace(0.0, 1.0, in_w, dtype=np.float32)[None, :]
    img = np.stack(
        [
            xx * np.ones((in_h, 1), dtype=np.float32),
            yy * np.ones((1, in_w), dtype=np.float32),
            0.5 * (xx + yy),
        ],
        axis=-1,
    )

    seen_shapes: list[tuple[int, int]] = []

    def _deterministic_2x_tile(tile: np.ndarray) -> np.ndarray:
        seen_shapes.append((tile.shape[0], tile.shape[1]))
        # Exact 2x nearest-repeat upscale (tile-local, deterministic)
        return np.repeat(np.repeat(tile, 2, axis=0), 2, axis=1)

    out, meta = upscale_image_tiled(
        img,
        _deterministic_2x_tile,
        scale=2,
        tile_size=DEFAULT_TILE_SIZE,
        overlap=DEFAULT_TILE_OVERLAP,
    )

    assert meta["tileSize"] == 256
    assert meta["overlap"] == 16
    assert meta["scale"] == 2
    assert meta["tileCount"] == 9
    assert all(h <= 256 and w <= 256 for h, w in seen_shapes)
    assert out.shape == (in_h * 2, in_w * 2, 3)

    expected = np.repeat(np.repeat(img, 2, axis=0), 2, axis=1)
    max_error = float(np.max(np.abs(out - expected)))
    assert max_error < 1e-5, f"Seam detected in overlap zone! max_error={max_error}"


def test_hd_ai_upscale_fallback_when_model_not_installed(tmp_path: Path) -> None:
    availability = check_model_availability("span-x2-fp16", base_dir=tmp_path)
    assert not availability.installed
    assert not availability.ready
    assert availability.code == "MODEL_NOT_INSTALLED"

    # Create a small test PNG image
    src_img = tmp_path / "sample photo (1).png"
    arr = np.full((64, 96, 3), 120, dtype=np.uint8)
    Image.fromarray(arr).save(src_img)

    result = enhance_media(
        src_img,
        spec=EnhancerSpec(mode="hd_ai", model_id="span-x2-fp16", scale_factor=2),
        base_dir=tmp_path,
    )
    assert result.ok is True
    assert result.mode_requested == "hd_ai"
    assert result.mode_used == "fast_fallback"
    assert result.fallback_used is True
    assert result.reason is not None and "not installed" in result.reason.lower()
    assert "lanczos" in result.filter_chain
    assert result.output_path.is_file()
    with Image.open(result.output_path) as out_im:
        assert out_im.size == (192, 128)


# ---------------------------------------------------------------------------
# 4. Preview Sample 3s Cache, Strict sample_hash Validation & HTTP Range 206
# ---------------------------------------------------------------------------


def test_preview_sample_cache_and_range_206_routes(tmp_path: Path) -> None:
    # Hostile filename to exercise AsciiSafeStaging as well
    src_video = _make_test_video(tmp_path / "vídeo ação [teste] '01'.mp4", duration_sec=2.0)
    app = _build_test_app(tmp_path)
    client = TestClient(app)

    payload = {
        "sourcePath": str(src_video),
        "startSec": 0.0,
        "durationSec": 2.0,
        "speedRamp": {
            "enabled": True,
            "preset": "flash_in",
            "preservePitch": True,
        },
        "deflicker": {"enabled": True, "size": 5, "mode": "am"},
        "denoise": {"mode": "hqdn3d"},
        "motionBlur": {"enabled": True, "shutterAngle": 180, "samples": 4},
        "enhancer": {"mode": "fast"},
    }

    # 1st call -> renders & caches MP4
    r1 = client.post("/api/studio/restoration/preview-sample", json=payload)
    assert r1.status_code == 200, r1.text
    d1 = r1.json()
    assert d1["cached"] is False
    sample_hash = d1["sampleHash"]
    assert re.fullmatch(r"^[a-f0-9]{16,64}$", sample_hash)
    assert d1["previewUrl"] == f"/api/studio/restoration/preview-sample/{sample_hash}"
    # Must match auth_allowlist.py #05!
    assert is_studio_query_auth_allowed("GET", d1["previewUrl"]) is True

    # 2nd call with identical payload -> cache hit
    r2 = client.post("/api/studio/restoration/preview-sample", json=payload)
    assert r2.status_code == 200
    d2 = r2.json()
    assert d2["cached"] is True
    assert d2["sampleHash"] == sample_hash

    # GET full 200
    g_full = client.get(d1["previewUrl"])
    assert g_full.status_code == 200
    assert g_full.headers["content-type"] == "video/mp4"
    assert g_full.headers["accept-ranges"] == "bytes"
    total_bytes = len(g_full.content)
    assert total_bytes > 1000

    # GET partial Range 206
    g_part = client.get(d1["previewUrl"], headers={"Range": "bytes=0-1023"})
    assert g_part.status_code == 206
    assert g_part.headers["content-type"] == "video/mp4"
    assert g_part.headers["accept-ranges"] == "bytes"
    assert g_part.headers["content-range"] == f"bytes 0-1023/{total_bytes}"
    assert len(g_part.content) == 1024
    assert g_part.content == g_full.content[:1024]

    # GET out-of-range -> 416
    g_oob = client.get(d1["previewUrl"], headers={"Range": f"bytes={total_bytes + 500}-"})
    assert g_oob.status_code == 416

    # Strict sample_hash validation
    for bad_hash in [
        "short123",
        "ABCDEF0123456789",  # uppercase rejected
        "0123456789abcdef.mp4",  # extension rejected
        "0123456789abcdef_extra",  # underscore rejected
        "z" * 32,  # non-hex rejected
    ]:
        bad_res = client.get(f"/api/studio/restoration/preview-sample/{bad_hash}")
        assert bad_res.status_code == 400, f"Expected 400 for {bad_hash}, got {bad_res.status_code}"

    # Valid hex hash that does not exist -> 404
    missing_res = client.get("/api/studio/restoration/preview-sample/" + "a" * 32)
    assert missing_res.status_code == 404


def test_speed_ramp_analyze_and_enhance_routes(tmp_path: Path) -> None:
    app = _build_test_app(tmp_path)
    client = TestClient(app)

    r_analyze = client.post(
        "/api/studio/speed/ramp/analyze",
        json={
            "sourceDurationUs": 3_000_000,
            "preset": "hero",
            "preservePitch": True,
            "opticalFlowMode": "rife_onnx",
            "targetFps": 60,
            "motionBlurEnabled": True,
            "shutterAngle": 180,
            "motionBlurSamples": 6,
        },
    )
    assert r_analyze.status_code == 200, r_analyze.text
    body = r_analyze.json()
    assert body["preset"] == "hero"
    assert body["outputDurationUs"] > 0
    assert "setpts=" in body["videoSetptsExpr"]
    assert "atempo=" in body["audioFilterChain"]
    assert body["opticalFlow"]["fallbackUsed"] is True
    assert body["opticalFlow"]["effectiveMode"] == "optical_flow_mci"
    assert "tmix=" in body["motionBlurFilter"]
    assert "montage" in body["presets"] and "bullet" in body["presets"]

    # Enhance route with missing model -> explicit fallback
    src_img = tmp_path / "frame.png"
    Image.fromarray(np.full((48, 64, 3), 90, dtype=np.uint8)).save(src_img)
    r_enh = client.post(
        "/api/studio/restoration/enhance",
        json={
            "sourcePath": str(src_img),
            "mode": "hd_ai",
            "modelId": "span-x2-fp16",
            "scaleFactor": 2,
        },
    )
    assert r_enh.status_code == 200, r_enh.text
    enh_data = r_enh.json()
    assert enh_data["ok"] is True
    assert enh_data["fallbackUsed"] is True
    assert enh_data["modeUsed"] == "fast_fallback"
    assert enh_data["reason"]


# ---------------------------------------------------------------------------
# 5. i18n Fragment Parity (pt-BR == en-US, single-brace {var}, zero {{var}})
# ---------------------------------------------------------------------------


def test_s3_i18n_fragment_parity_and_interpolation() -> None:
    frag_path = (
        Path(__file__).resolve().parents[1]
        / "frontend-mobile-preview"
        / "src"
        / "i18n"
        / "studio_fragments"
        / "s3_restoration_speed.ts"
    )
    content = frag_path.read_text(encoding="utf-8")
    assert "{{" not in content and "}}" not in content

    pt_block = content.split("export const S3_RESTORATION_SPEED_TRANSLATIONS_PT_BR = {")[1].split(
        "} as const;"
    )[0]
    en_block = content.split("export const S3_RESTORATION_SPEED_TRANSLATIONS_EN_US:")[1].split(
        "\n};"
    )[0]

    key_re = re.compile(r"'(studio\.s3\.[^']+)'\s*:")
    pt_keys = key_re.findall(pt_block)
    en_keys = key_re.findall(en_block)

    assert len(pt_keys) > 30
    assert set(pt_keys) == set(en_keys)
    assert len(pt_keys) == len(set(pt_keys))
