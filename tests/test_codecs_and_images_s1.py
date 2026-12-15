"""Sprint 1 Workstream 1 tests: Codecs, Capability Probe (RT-07), Installer Security & Image Ingest.

Covers:
- RT-T07: HW encoder smoke-probe failure -> deterministic fallback to libx264 + SQLite cache persistence.
- T-41: Format/filter/image capability detection + actionable missingRecommendations + binary resolution order.
- RT-T13 / RT-T14: Anti-zip-slip (../../evil.exe, absolute paths, symlinks), SHA-256 tamper rejection,
  HTTPS host allowlist, atomic active_ffmpeg.json update, and clean rollback to bundled_essentials.
- image_ingest.py: EXIF Orientation 6 rotation, RGBA transparency preservation, ICC->sRGB conversion,
  untouched original file, and structured error_code (CODEC_HEIF_UNAVAILABLE / RAW_CONVERTER_REQUIRED).
- FastAPI codecs_router contract tests & static zero-SELECT-* audit.
"""
from __future__ import annotations

import hashlib
import io
import json
from pathlib import Path
import re
import stat
import subprocess
from typing import Any
import zipfile

from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image, ImageCms
import pytest

from src.server.studio import codec_installer, codec_probe, image_ingest
from src.server.studio.routes.codecs_routes import codecs_router
from src.server.studio.studio_db import open_studio_connection


# ---------------------------------------------------------------------------
# Helpers & Fixtures
# ---------------------------------------------------------------------------

_FAKE_VERSION_OUT = (
    "ffmpeg version 9.0.2-essentials_build-www.gyan.dev Copyright (c) 2000-2026\n"
    "built with gcc 14.2.0\n"
)

_FAKE_DECODERS_OUT = """\
Decoders:
 V..... = Video
 ------
 V....D h264                 H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10
 V....D hevc                 HEVC (High Efficiency Video Coding)
 V....D vp9                  Google VP9
 V....D libdav1d             dav1d AV1 decoder
 V....D prores               Apple ProRes
 A....D opus                 Opus
 A....D aac                  AAC (Advanced Audio Coding)
"""

_FAKE_ENCODERS_OUT = """\
Encoders:
 V..... = Video
 ------
 V....D libx264              libx264 H.264 / AVC
 V....D libx265              libx265 H.265 / HEVC
 V....D h264_amf             AMD AMF H.264 Encoder
 V....D hevc_amf             AMD AMF HEVC Encoder
 V....D h264_nvenc           NVIDIA NVENC H.264 encoder
 V....D libvpx-vp9           libvpx VP9
 V....D libsvtav1            SVT-AV1
 V....D prores_ks            Apple ProRes
 A....D aac                  AAC
 A....D libopus              libopus Opus
"""

_FAKE_FILTERS_OUT = """\
Filters:
 ...
 ---
 ... zscale            V->V       Apply resizing, colorspace and bit depths conversion.
 ... tonemap           V->V       Conversion to/from different dynamic ranges.
 ... vidstabdetect     V->V       Extract relative transformations.
 ... vidstabtransform  V->V       Transform the frames.
 ... ass               V->V       Render ASS subtitles onto input video.
 ... xfade             VV->V      Cross fade one video with another video.
 ... acrossfade        AA->A      Cross fade two input audio streams.
 ... sidechaincompress AA->A      Sidechain compressor.
 ... despill           V->V       Despill video.
 ... chromakey         V->V       Turns a certain color into transparency.
 ... afftdn            A->A       Denoise audio samples using FFT.
 ... ebur128           A->N       EBU R128 scanner.
 ... loudnorm          A->A       EBU R128 loudness normalization.
 ... lut3d             V->V       Adjust colors using a 3D LUT.
 ... blackdetect       V->V       Detect video intervals that are (almost) black.
 ... freezedetect      V->V       Detects frozen video input.
 ... silencedetect     A->A       Detect silence.
"""


def _make_fake_bundled_ffmpeg(base_dir: Path) -> tuple[Path, Path]:
    media_tools = base_dir / "media-tools"
    media_tools.mkdir(parents=True, exist_ok=True)
    ffmpeg_bin = media_tools / "ffmpeg"
    ffprobe_bin = media_tools / "ffprobe"
    ffmpeg_bin.write_bytes(b"#!/bin/sh\necho fake-ffmpeg\n")
    ffprobe_bin.write_bytes(b"#!/bin/sh\necho fake-ffprobe\n")
    ffmpeg_bin.chmod(0o755)
    ffprobe_bin.chmod(0o755)
    return ffmpeg_bin, ffprobe_bin


def _build_mock_ffmpeg_runner(
    *,
    fail_hw_encoders: set[str] | None = None,
    filters_out: str = _FAKE_FILTERS_OUT,
    decoders_out: str = _FAKE_DECODERS_OUT,
    encoders_out: str = _FAKE_ENCODERS_OUT,
) -> tuple[Any, list[list[str]]]:
    calls: list[list[str]] = []
    failing = fail_hw_encoders or set()

    def _runner(
        cmd: list[str],
        *,
        timeout: float = 3.0,
        cwd: str | None = None,
        env: dict[str, str] | None = None,
    ) -> subprocess.CompletedProcess[str]:
        calls.append(list(cmd))
        if "-version" in cmd:
            return subprocess.CompletedProcess(cmd, 0, stdout=_FAKE_VERSION_OUT, stderr="")
        if "-decoders" in cmd:
            return subprocess.CompletedProcess(cmd, 0, stdout=decoders_out, stderr="")
        if "-encoders" in cmd:
            return subprocess.CompletedProcess(cmd, 0, stdout=encoders_out, stderr="")
        if "-filters" in cmd:
            return subprocess.CompletedProcess(cmd, 0, stdout=filters_out, stderr="")
        if "-c:v" in cmd:
            enc_idx = cmd.index("-c:v") + 1
            enc_name = cmd[enc_idx]
            if enc_name in failing:
                err_msg = (
                    "AMF_NOT_SUPPORTED: failed to initialize AMF context"
                    if "amf" in enc_name
                    else "Cannot load libcuda.so.1 / minimum required Nvidia driver"
                )
                return subprocess.CompletedProcess(cmd, 1, stdout="", stderr=err_msg)
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

    return _runner, calls


def _create_valid_codec_zip(zip_path: Path) -> str:
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("ffmpeg-9.0.2-full_build/bin/ffmpeg", b"#!/bin/sh\necho full-ffmpeg\n")
        zf.writestr("ffmpeg-9.0.2-full_build/bin/ffprobe", b"#!/bin/sh\necho full-ffprobe\n")
        zf.writestr("ffmpeg-9.0.2-full_build/LICENSE", b"GPLv3\n")
    return codec_installer.compute_file_sha256(zip_path)


# ---------------------------------------------------------------------------
# RT-T07: HW Encoder Smoke Probe Failure -> libx264 Fallback + SQLite Cache
# ---------------------------------------------------------------------------

def test_rt_t07_hw_encoder_smoke_failure_falls_back_to_libx264_and_persists(tmp_path: Path) -> None:
    _make_fake_bundled_ffmpeg(tmp_path)
    db_file = tmp_path / "data" / "studio" / "studio.db"
    runner, calls = _build_mock_ffmpeg_runner(
        fail_hw_encoders={"h264_amf", "hevc_amf", "h264_nvenc"}
    )

    caps = codec_probe.probe_runtime_capabilities(
        force_refresh=False,
        db_path=db_file,
        base_dir=tmp_path,
        runner=runner,
        gpu_adapters=[{"name": "AMD Radeon Vega 8", "driverVersion": "31.0.1", "vendor": "amd"}],
    )

    # Verify real testsrc2 1-frame smoke probe commands were executed for compiled HW encoders
    smoke_cmds = [c for c in calls if any("testsrc2" in arg for arg in c)]
    assert len(smoke_cmds) >= 3
    assert any("h264_amf" in c for c in smoke_cmds)
    assert any("h264_nvenc" in c for c in smoke_cmds)

    # RT-07: Failed HW encoders must fall back deterministically to libx264 with reason recorded
    assert caps["preferredVideoEncoder"] == "libx264"
    assert caps["hwFallbackReason"] is not None
    assert "h264_amf" in caps["hwFallbackReason"]
    assert caps["hwEncoders"]["h264_amf"]["available"] is False
    assert caps["hwEncoders"]["h264_amf"]["failureReason"] == "driver_outdated_or_missing"
    assert caps["hwEncoders"]["h264_amf"]["fallbackEncoder"] == "libx264"
    assert caps["hwEncoders"]["hevc_amf"]["fallbackEncoder"] == "libx265"
    assert caps["probeCached"] is False

    # Persisted in studio_runtime_capabilities table
    conn = open_studio_connection(db_file)
    try:
        row = conn.execute(
            "SELECT probe_fingerprint, ffmpeg_profile, ffmpeg_version, capabilities_json "
            "FROM studio_runtime_capabilities WHERE probe_fingerprint = ?;",
            (caps["probeFingerprint"],),
        ).fetchone()
        assert row is not None
        assert row["ffmpeg_profile"] == "bundled_essentials"
        assert row["ffmpeg_version"] == "9.0.2-essentials_build-www.gyan.dev"
        stored = json.loads(row["capabilities_json"])
        assert stored["preferredVideoEncoder"] == "libx264"
    finally:
        conn.close()

    # Second call without force_refresh hits SQLite cache with 0 subprocess calls
    calls_before = len(calls)
    cached_caps = codec_probe.probe_runtime_capabilities(
        force_refresh=False,
        db_path=db_file,
        base_dir=tmp_path,
        runner=runner,
        gpu_adapters=[{"name": "AMD Radeon Vega 8", "driverVersion": "31.0.1", "vendor": "amd"}],
    )
    assert cached_caps["probeCached"] is True
    assert len(calls) == calls_before

    # force_refresh=True re-runs probes
    refreshed = codec_probe.probe_runtime_capabilities(
        force_refresh=True,
        db_path=db_file,
        base_dir=tmp_path,
        runner=runner,
        gpu_adapters=[{"name": "AMD Radeon Vega 8", "driverVersion": "31.0.1", "vendor": "amd"}],
    )
    assert refreshed["probeCached"] is False
    assert len(calls) > calls_before


# ---------------------------------------------------------------------------
# T-41: Capability & Format Detection + Missing Recommendations + Resolution
# ---------------------------------------------------------------------------

def test_t41_format_and_filter_detection_with_missing_recommendations(tmp_path: Path) -> None:
    _make_fake_bundled_ffmpeg(tmp_path)
    db_file = tmp_path / "data" / "studio" / "studio.db"
    runner, _ = _build_mock_ffmpeg_runner(fail_hw_encoders={"h264_amf"})

    caps = codec_probe.probe_runtime_capabilities(
        force_refresh=True,
        db_path=db_file,
        base_dir=tmp_path,
        runner=runner,
        gpu_adapters=[],
    )

    # Decoders
    for fmt in ("h264", "hevc", "vp9", "av1", "prores", "opus", "aac"):
        assert caps["decoders"][fmt] is True

    # Filters (essentials build: zscale/ass/xfade/vidstab/QC present, librubberband & libplacebo absent)
    assert caps["filters"]["zscale"] is True
    assert caps["filters"]["zscaleTonemap"] is True
    assert caps["filters"]["ass"] is True
    assert caps["filters"]["xfade"] is True
    assert caps["filters"]["vidstabdetect"] is True
    assert caps["filters"]["lut3d"] is True
    assert caps["filters"]["blackdetect"] is True
    assert caps["filters"]["freezedetect"] is True
    assert caps["filters"]["silencedetect"] is True
    assert caps["filters"]["librubberband"] is False
    assert caps["filters"]["libplacebo"] is False

    # Image support
    assert caps["imageDecoders"]["pillow"] is True
    assert caps["imageDecoders"]["webp"] is True
    assert caps["imageDecoders"]["pillowIcc"] is True

    # Actionable missingRecommendations
    recs = caps["missingRecommendations"]
    rec_ids = {r["componentId"] for r in recs}
    assert "ffmpeg_full" in rec_ids
    assert "hw_accel_amd_amf" in rec_ids


def test_deterministic_binary_resolution_priority(tmp_path: Path) -> None:
    bundled_ff, _ = _make_fake_bundled_ffmpeg(tmp_path)

    # 1. Resolves media-tools/ when active_ffmpeg.json is absent
    res1 = codec_probe.resolve_ffmpeg_binaries(base_dir=tmp_path)
    assert res1.ffmpeg_path == bundled_ff.resolve()
    assert res1.profile == "bundled_essentials"
    assert res1.source == "bundled_media_tools"

    # 2. Resolves active_ffmpeg.json when present and pointing to valid ffmpeg_full binary
    custom_dir = tmp_path / "data" / "studio" / "runtime" / "ffmpeg-full" / "v9.0.2"
    custom_dir.mkdir(parents=True, exist_ok=True)
    custom_ff = custom_dir / "ffmpeg"
    custom_ff.write_bytes(b"#!/bin/sh\necho full\n")
    codec_installer.write_active_ffmpeg_config(
        {
            "profile": "ffmpeg_full",
            "version": "9.0.2",
            "binDir": str(custom_dir),
            "ffmpegPath": str(custom_ff),
        },
        base_dir=tmp_path,
    )
    res2 = codec_probe.resolve_ffmpeg_binaries(base_dir=tmp_path)
    assert res2.ffmpeg_path == custom_ff.resolve()
    assert res2.profile == "ffmpeg_full"
    assert res2.source == "active_ffmpeg_json"


# ---------------------------------------------------------------------------
# RT-T13 / RT-T14: Anti-Zip-Slip, SHA-256 Tamper Rejection & Clean Rollback
# ---------------------------------------------------------------------------

def test_rt_t13_anti_zip_slip_blocks_traversal_absolute_and_symlinks(tmp_path: Path) -> None:
    dest_dir = tmp_path / "extract_out"

    # 1. Parent traversal ../../evil.exe
    traversal_zip = tmp_path / "traversal.zip"
    with zipfile.ZipFile(traversal_zip, "w") as zf:
        zf.writestr("../../evil.exe", b"MZ-bad")
    with pytest.raises(codec_installer.CodecInstallError) as exc_info:
        codec_installer.safe_extract_zip(traversal_zip, dest_dir)
    assert exc_info.value.error_code == "CODEC_ZIP_SLIP_BLOCKED"
    assert not (tmp_path.parent / "evil.exe").exists()

    # 2. Absolute POSIX & Windows paths
    abs_zip = tmp_path / "abs.zip"
    with zipfile.ZipFile(abs_zip, "w") as zf:
        zf.writestr("/etc/evil.bin", b"bad")
    with pytest.raises(codec_installer.CodecInstallError) as exc_abs:
        codec_installer.safe_extract_zip(abs_zip, dest_dir)
    assert exc_abs.value.error_code == "CODEC_ZIP_SLIP_BLOCKED"

    win_abs_zip = tmp_path / "win_abs.zip"
    with zipfile.ZipFile(win_abs_zip, "w") as zf:
        zf.writestr("C:\\Windows\\evil.exe", b"bad")
    with pytest.raises(codec_installer.CodecInstallError) as exc_win:
        codec_installer.safe_extract_zip(win_abs_zip, dest_dir)
    assert exc_win.value.error_code == "CODEC_ZIP_SLIP_BLOCKED"

    # 3. Symlink entry inside zip
    symlink_zip = tmp_path / "symlink.zip"
    with zipfile.ZipFile(symlink_zip, "w") as zf:
        zinfo = zipfile.ZipInfo("bin/ffmpeg_link")
        zinfo.create_system = 3  # Unix
        zinfo.external_attr = (stat.S_IFLNK | 0o777) << 16
        zf.writestr(zinfo, "/etc/passwd")
    with pytest.raises(codec_installer.CodecInstallError) as exc_sym:
        codec_installer.safe_extract_zip(symlink_zip, dest_dir)
    assert exc_sym.value.error_code == "CODEC_ZIP_SLIP_BLOCKED"


def test_rt_t14_sha256_rejection_host_allowlist_and_clean_rollback(tmp_path: Path) -> None:
    bundled_ff, _ = _make_fake_bundled_ffmpeg(tmp_path)
    db_file = tmp_path / "data" / "studio" / "studio.db"
    good_zip = tmp_path / "ffmpeg_full.zip"
    valid_sha = _create_valid_codec_zip(good_zip)

    # 1. Host allowlist rejects untrusted domain and plain HTTP
    with pytest.raises(codec_installer.CodecInstallError) as exc_host:
        codec_installer.validate_download_url("https://evil.example/ffmpeg.zip")
    assert exc_host.value.error_code == "CODEC_HOST_NOT_ALLOWED"

    with pytest.raises(codec_installer.CodecInstallError) as exc_http:
        codec_installer.validate_download_url(
            "http://github.com/GyanD/codexffmpeg/releases/download/9.0.2/ffmpeg-9.0.2-full_build.zip"
        )
    assert exc_http.value.error_code == "CODEC_HOST_NOT_ALLOWED"

    # 2. Tampered archive rejected by SHA-256 verification
    tampered_zip = tmp_path / "tampered.zip"
    tampered_bytes = bytearray(good_zip.read_bytes())
    tampered_bytes[-1] ^= 0xFF
    tampered_zip.write_bytes(bytes(tampered_bytes))

    with pytest.raises(codec_installer.CodecInstallError) as exc_sha:
        codec_installer.install_codec_component(
            "ffmpeg_full",
            archive_path=tampered_zip,
            expected_sha256=valid_sha,
            db_path=db_file,
            base_dir=tmp_path,
        )
    assert exc_sha.value.error_code == "CODEC_CHECKSUM_MISMATCH"
    assert not codec_probe.get_active_ffmpeg_config_path(tmp_path).exists()

    # 3. Valid archive installs, activates active_ffmpeg.json atomically, persists in SQLite
    install_res = codec_installer.install_codec_component(
        "ffmpeg_full",
        archive_path=good_zip,
        expected_sha256=valid_sha,
        db_path=db_file,
        base_dir=tmp_path,
        verify_binary_fn=lambda p: p.is_file(),
    )
    assert install_res["status"] == "active"
    assert install_res["activeProfile"] == "ffmpeg_full"

    cfg_path = codec_probe.get_active_ffmpeg_config_path(tmp_path)
    assert cfg_path.is_file()
    cfg_data = json.loads(cfg_path.read_text(encoding="utf-8"))
    assert cfg_data["profile"] == "ffmpeg_full"
    assert Path(cfg_data["ffmpegPath"]).is_file()

    resolved_active = codec_probe.resolve_ffmpeg_binaries(base_dir=tmp_path)
    assert resolved_active.profile == "ffmpeg_full"

    # 4. Clean rollback restores bundled_essentials in active_ffmpeg.json & resolves media-tools/
    rb_res = codec_installer.rollback_codec_runtime(
        "ffmpeg_full", db_path=db_file, base_dir=tmp_path
    )
    assert rb_res["status"] == "rolled_back"
    assert rb_res["activeProfile"] == "bundled_essentials"

    cfg_after_rb = json.loads(cfg_path.read_text(encoding="utf-8"))
    assert cfg_after_rb["profile"] == "bundled_essentials"
    assert cfg_after_rb["ffmpegPath"] is None

    resolved_after_rb = codec_probe.resolve_ffmpeg_binaries(base_dir=tmp_path)
    assert resolved_after_rb.profile == "bundled_essentials"
    assert resolved_after_rb.ffmpeg_path == bundled_ff.resolve()

    # 5. Failed post-install verification automatically rolls back to bundled_essentials
    with pytest.raises(codec_installer.CodecInstallError) as exc_verify:
        codec_installer.install_codec_component(
            "ffmpeg_full",
            archive_path=good_zip,
            expected_sha256=valid_sha,
            db_path=db_file,
            base_dir=tmp_path,
            verify_binary_fn=lambda _p: False,
        )
    assert exc_verify.value.error_code == "CODEC_POST_INSTALL_PROBE_FAILED"
    cfg_after_fail = json.loads(cfg_path.read_text(encoding="utf-8"))
    assert cfg_after_fail["profile"] == "bundled_essentials"


# ---------------------------------------------------------------------------
# image_ingest.py: EXIF Orientation 6, RGBA Alpha, ICC->sRGB & Error Codes
# ---------------------------------------------------------------------------

def test_image_ingest_exif_orientation_6_and_original_untouched(tmp_path: Path) -> None:
    # Create a 40x20 JPEG with EXIF Orientation=6 (90 deg CW -> should become 20x40)
    src = tmp_path / "iphone_portrait.jpg"
    raw_img = Image.new("RGB", (40, 20), color=(200, 60, 40))
    exif = raw_img.getexif()
    exif[274] = 6
    raw_img.save(src, format="JPEG", exif=exif.tobytes(), quality=95)
    orig_sha = hashlib.sha256(src.read_bytes()).hexdigest()

    result = image_ingest.ingest_image(src, asset_id="exif6_photo", base_dir=tmp_path)

    assert result.error_code is None
    assert result.exif_transposed is True
    assert result.width == 20
    assert result.height == 40
    assert result.has_alpha is False
    assert result.color_space == "srgb"
    assert result.derived_image_path is not None
    derived = Path(result.derived_image_path)
    assert derived.is_file()
    assert "cache" in derived.parts and "images" in derived.parts

    # Original file must be 100% untouched
    assert hashlib.sha256(src.read_bytes()).hexdigest() == orig_sha


def test_image_ingest_preserves_rgba_transparency_and_icc_srgb(tmp_path: Path) -> None:
    src = tmp_path / "sticker_alpha.png"
    rgba_img = Image.new("RGBA", (32, 32), color=(10, 120, 240, 128))
    srgb_bytes = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()
    rgba_img.save(src, format="PNG", icc_profile=srgb_bytes)
    orig_sha = hashlib.sha256(src.read_bytes()).hexdigest()

    result = image_ingest.ingest_image(src, asset_id="alpha_overlay", base_dir=tmp_path)

    assert result.error_code is None
    assert result.has_alpha is True
    assert result.icc_converted_to_srgb is True
    assert result.color_space == "srgb"
    assert result.derived_image_path is not None
    derived = Path(result.derived_image_path)
    assert derived.suffix == ".png"

    with Image.open(derived) as out_img:
        assert out_img.mode == "RGBA"
        assert out_img.getpixel((0, 0))[3] == 128

    assert hashlib.sha256(src.read_bytes()).hexdigest() == orig_sha


def test_image_ingest_structured_error_codes_when_decoders_unavailable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 1. HEIC without pillow_heif and without ffmpeg fallback -> CODEC_HEIF_UNAVAILABLE
    fake_heic = tmp_path / "photo.heic"
    fake_heic.write_bytes(b"not-a-real-heic")
    monkeypatch.setattr(image_ingest, "_PILLOW_HEIF_AVAILABLE", False)

    heic_res = image_ingest.ingest_image(
        fake_heic, asset_id="heic_fail", base_dir=tmp_path, allow_ffmpeg_fallback=False
    )
    assert heic_res.error_code == "CODEC_HEIF_UNAVAILABLE"
    assert heic_res.derived_image_path is None

    # 2. ProRAW .dng without rawpy / ffmpeg fallback -> RAW_CONVERTER_REQUIRED
    fake_dng = tmp_path / "capture.dng"
    fake_dng.write_bytes(b"not-a-real-dng")

    dng_res = image_ingest.ingest_image(
        fake_dng, asset_id="dng_fail", base_dir=tmp_path, allow_ffmpeg_fallback=False
    )
    assert dng_res.error_code == "RAW_CONVERTER_REQUIRED"
    assert dng_res.derived_image_path is None


# ---------------------------------------------------------------------------
# FastAPI codecs_router Contract & Zero SELECT * Audit
# ---------------------------------------------------------------------------

def test_codecs_router_endpoints_end_to_end(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("IMAGEX_DATA_DIR", str(tmp_path))
    _make_fake_bundled_ffmpeg(tmp_path)
    runner, _ = _build_mock_ffmpeg_runner(fail_hw_encoders={"h264_amf", "h264_nvenc"})
    monkeypatch.setattr(codec_probe, "_default_subprocess_runner", runner)

    app = FastAPI()
    app.include_router(codecs_router, prefix="/api/studio")
    client = TestClient(app)

    # GET /capabilities
    r_caps = client.get("/api/studio/capabilities")
    assert r_caps.status_code == 200
    body_caps = r_caps.json()
    assert body_caps["preferredVideoEncoder"] == "libx264"
    assert "missingRecommendations" in body_caps

    # POST /capabilities/refresh
    r_ref = client.post("/api/studio/capabilities/refresh")
    assert r_ref.status_code == 200
    assert r_ref.json()["probeCached"] is False

    # GET /codecs/catalog
    r_cat = client.get("/api/studio/codecs/catalog")
    assert r_cat.status_code == 200
    cat_ids = {c["componentId"] for c in r_cat.json()["components"]}
    assert {"ffmpeg_full", "win_hevc_extension", "win_av1_extension", "hw_accel_amd_amf"} <= cat_ids

    # POST /codecs/install (valid local zip) + POST /codecs/rollback
    good_zip = tmp_path / "api_ffmpeg.zip"
    valid_sha = _create_valid_codec_zip(good_zip)

    r_inst = client.post(
        "/api/studio/codecs/install",
        json={
            "componentId": "ffmpeg_full",
            "archivePath": str(good_zip),
            "expectedSha256": valid_sha,
        },
    )
    assert r_inst.status_code == 200
    assert r_inst.json()["status"] == "active"

    r_rb = client.post("/api/studio/codecs/rollback", json={"componentId": "ffmpeg_full"})
    assert r_rb.status_code == 200
    assert r_rb.json()["activeProfile"] == "bundled_essentials"


def test_zero_select_star_in_ws1_modules() -> None:
    repo_root = Path(__file__).resolve().parents[1]
    ws1_files = [
        repo_root / "src/server/studio/codec_probe.py",
        repo_root / "src/server/studio/codec_installer.py",
        repo_root / "src/server/studio/image_ingest.py",
        repo_root / "src/server/studio/routes/codecs_routes.py",
    ]
    select_star_re = re.compile(r"\bSELECT\s+\*", re.IGNORECASE)
    for file_path in ws1_files:
        text = file_path.read_text(encoding="utf-8")
        assert select_star_re.search(text) is None, f"Forbidden SELECT * found in {file_path}"
