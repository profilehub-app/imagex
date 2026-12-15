"""Sprint 3 — WS1 test suite: Color Grading Pro, .cube 3D LUTs, Lab Color Match (I-04),
RT-T04 hostile-path lut3d staging + real FFmpeg execution, FastAPI color_router, and i18n parity.
"""
from __future__ import annotations

import base64
import io
from pathlib import Path
import re
import shutil
import subprocess
import sys

from fastapi import FastAPI
from fastapi.testclient import TestClient
import numpy as np
from PIL import Image
import pytest

from src.server.studio.filters.color_grade_filter import (
    CubeLutValidationError,
    build_color_grade_filters,
    compute_color_match_lab,
    lab_to_srgb,
    parse_cube_lut,
    serialize_cube_lut,
    srgb_to_lab,
)
from src.server.studio.routes.color_routes import color_router
from src.server.studio.staging_utils import AsciiSafeStaging, needs_staging

REPO_ROOT = Path(__file__).resolve().parents[1]


def _make_identity_cube_text(size: int = 2, title: str = "Identity Test") -> str:
    axis = np.linspace(0.0, 1.0, size, dtype=np.float32)
    bb, gg, rr = np.meshgrid(axis, axis, axis, indexing="ij")
    table = np.stack([rr, gg, bb], axis=-1)
    return serialize_cube_lut(table, title=title)


def _make_warm_cube_text(size: int = 4, title: str = "Warm Cinema") -> str:
    axis = np.linspace(0.0, 1.0, size, dtype=np.float32)
    bb, gg, rr = np.meshgrid(axis, axis, axis, indexing="ij")
    r_out = np.clip(rr * 1.08, 0.0, 1.0)
    g_out = np.clip(gg * 1.01, 0.0, 1.0)
    b_out = np.clip(bb * 0.90, 0.0, 1.0)
    table = np.stack([r_out, g_out, b_out], axis=-1)
    return serialize_cube_lut(table, title=title)


def _make_png_base64(rgb_array: np.ndarray) -> str:
    arr = np.clip(rgb_array, 0, 255).astype(np.uint8)
    buf = io.BytesIO()
    Image.fromarray(arr, mode="RGB").save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


# ---------------------------------------------------------------------------
# 1. .cube 3D LUT Parser & Validation
# ---------------------------------------------------------------------------


def test_parse_cube_lut_valid_and_metadata() -> None:
    cube_text = (
        "# Comment line\n"
        'TITLE "Rec709 Film Print"\n'
        "LUT_3D_SIZE 2\n"
        "DOMAIN_MIN 0.0 0.0 0.0\n"
        "DOMAIN_MAX 1.0 1.0 1.0\n"
        "0.0 0.0 0.0\n"
        "1.0 0.0 0.0\n"
        "0.0 1.0 0.0\n"
        "1.0 1.0 0.0\n"
        "0.0 0.0 1.0\n"
        "1.0 0.0 1.0\n"
        "0.0 1.0 1.0\n"
        "1.0 1.0 1.0\n"
    )
    parsed = parse_cube_lut(cube_text, from_text=True)
    assert parsed.title == "Rec709 Film Print"
    assert parsed.size == 2
    assert parsed.domain_min == (0.0, 0.0, 0.0)
    assert parsed.domain_max == (1.0, 1.0, 1.0)
    assert parsed.table.shape == (2, 2, 2, 3)
    assert parsed.table.dtype == np.float32


def test_parse_cube_lut_rejects_invalid_size_and_counts() -> None:
    with pytest.raises(CubeLutValidationError, match="out of range"):
        parse_cube_lut("LUT_3D_SIZE 66\n0 0 0\n", from_text=True)

    with pytest.raises(CubeLutValidationError, match="1D .cube LUTs are not supported"):
        parse_cube_lut("LUT_1D_SIZE 16\n0 0 0\n", from_text=True)

    with pytest.raises(CubeLutValidationError, match="Expected 8 RGB triplets"):
        parse_cube_lut("LUT_3D_SIZE 2\n0 0 0\n1 1 1\n", from_text=True)

    with pytest.raises(CubeLutValidationError, match="DOMAIN_MAX"):
        parse_cube_lut(
            "LUT_3D_SIZE 2\nDOMAIN_MIN 1 0 0\nDOMAIN_MAX 0 1 1\n" + "0 0 0\n" * 8,
            from_text=True,
        )


# ---------------------------------------------------------------------------
# 2. Pure-NumPy CIE Lab Color Match (I-04)
# ---------------------------------------------------------------------------


def test_srgb_lab_roundtrip_accuracy() -> None:
    rng = np.random.default_rng(42)
    sample = rng.uniform(0.0, 1.0, size=(32, 32, 3))
    lab = srgb_to_lab(sample)
    restored = lab_to_srgb(lab)
    assert np.max(np.abs(sample - restored)) < 1e-4


@pytest.mark.parametrize("method", ["reinhard_lab", "moment_lab"])
def test_compute_color_match_lab_transfers_statistics_and_bakes_lut(method: str) -> None:
    rng = np.random.default_rng(7)
    # Cool/dark source camera
    source = np.clip(
        np.stack(
            [
                rng.normal(0.25, 0.08, (24, 24)),
                rng.normal(0.35, 0.08, (24, 24)),
                rng.normal(0.55, 0.08, (24, 24)),
            ],
            axis=-1,
        ),
        0.0,
        1.0,
    )
    # Warm/bright target camera
    target = np.clip(
        np.stack(
            [
                rng.normal(0.72, 0.10, (24, 24)),
                rng.normal(0.55, 0.09, (24, 24)),
                rng.normal(0.32, 0.08, (24, 24)),
            ],
            axis=-1,
        ),
        0.0,
        1.0,
    )

    # Zero strength must be identity
    res_zero = compute_color_match_lab(
        source, target, strength=0.0, method=method, return_matched_image=True
    )
    assert res_zero.matched_rgb is not None
    assert np.max(np.abs(res_zero.matched_rgb - source.astype(np.float32))) < 1e-5

    # Full strength shifts source mean toward target in Lab space
    res_full = compute_color_match_lab(
        source,
        target,
        strength=1.0,
        method=method,
        return_matched_image=True,
        export_lut_size=9,
    )
    assert res_full.matched_rgb is not None
    assert res_full.lut_3d is not None
    assert res_full.lut_3d.shape == (9, 9, 9, 3)

    matched_lab_mean = np.mean(srgb_to_lab(res_full.matched_rgb).reshape(-1, 3), axis=0)
    src_lab_mean = np.array(res_full.source_mean)
    dst_lab_mean = np.array(res_full.target_mean)
    # Distance to target Lab mean must drop substantially
    assert np.linalg.norm(matched_lab_mean - dst_lab_mean) < 0.35 * np.linalg.norm(src_lab_mean - dst_lab_mean)

    # Verify serialized LUT parses cleanly back
    cube_txt = serialize_cube_lut(res_full.lut_3d, title="Matched 9x9x9")
    reparsed = parse_cube_lut(cube_txt, from_text=True)
    assert reparsed.size == 9

    # Guard: zero torch / scipy / numba imported by color_grade_filter
    for forbidden in ("torch", "scipy", "numba"):
        assert forbidden not in sys.modules


def test_compute_color_match_lab_handles_zero_variance_image() -> None:
    solid_src = np.full((8, 8, 3), 120, dtype=np.uint8)
    solid_dst = np.full((8, 8, 3), 200, dtype=np.uint8)
    res = compute_color_match_lab(
        solid_src, solid_dst, strength=1.0, method="reinhard_lab", return_matched_image=True
    )
    assert res.matched_rgb is not None
    assert np.all(np.isfinite(res.matched_rgb))
    assert float(np.mean(res.matched_rgb)) > 0.7


# ---------------------------------------------------------------------------
# 3. FFmpeg Filter Chain & RT-T04 Hostile Path Staging Test
# ---------------------------------------------------------------------------


def test_build_color_grade_filters_full_chain_and_disabled() -> None:
    empty_res = build_color_grade_filters({"enabled": False, "primary": {"exposure": 1.5}})
    assert empty_res.filters == []

    grade = {
        "enabled": True,
        "primary": {"exposure": 0.4, "contrast": 15, "saturation": 10, "temperature": 20, "tint": -5},
        "wheels": {
            "lift": {"r": 0.1, "g": 0.0, "b": -0.1, "luma": 0.0},
            "gamma": {"r": 0.0, "g": 0.05, "b": 0.0, "luma": 0.0},
            "gain": {"r": 0.05, "g": 0.0, "b": 0.0, "luma": 0.1},
            "offset": {"r": 0.0, "g": 0.0, "b": 0.0, "luma": 0.0},
        },
        "curves": {
            "luma": [{"x": 0.0, "y": 0.0}, {"x": 0.5, "y": 0.58}, {"x": 1.0, "y": 1.0}],
            "r": [{"x": 0.0, "y": 0.0}, {"x": 1.0, "y": 1.0}],
        },
        "hsl": {
            "red": {"hue": 10, "saturation": 20, "luminance": 5},
        },
    }
    res = build_color_grade_filters(grade)
    chain = res.filter_chain
    assert "eq=" in chain
    assert "colorbalance=" in chain
    assert "curves=master='0.0000/0.0000 0.5000/0.5800 1.0000/1.0000'" in chain
    assert "hue=h=10.000" in chain


def test_rt_t04_lut3d_hostile_unicode_emoji_brackets_quotes_ffmpeg(tmp_path: Path) -> None:
    """RT-T04: Verify lut3d filter works on hostile path with Unicode, accents, emoji,
    spaces, single quotes, and brackets via AsciiSafeStaging + escape_ffmpeg_filter_path.
    """
    hostile_dir = tmp_path / "Coração Ação 🎬🔥 [LUTs 'Pro' v1]"
    hostile_dir.mkdir(parents=True, exist_ok=True)
    hostile_lut = hostile_dir / "Filme 'Pôr-do-Sol' [33] 🎞️.cube"
    hostile_lut.write_text(_make_warm_cube_text(size=4, title="Pôr-do-Sol"), encoding="utf-8")

    assert needs_staging(hostile_lut)

    stage_dir = tmp_path / "ascii_stage"
    with AsciiSafeStaging(stage_dir=stage_dir, auto_cleanup=True) as staging:
        grade = {
            "enabled": True,
            "primary": {"exposure": 0.2, "contrast": 10, "saturation": 8},
            "wheels": {"lift": {"r": 0.05, "g": 0.0, "b": -0.05, "luma": 0.0}},
            "curves": {
                "luma": [{"x": 0.0, "y": 0.0}, {"x": 0.5, "y": 0.55}, {"x": 1.0, "y": 1.0}],
            },
            "hsl": {"orange": {"hue": 6, "saturation": 12, "luminance": 0}},
            "lut": {"enabled": True, "path": str(hostile_lut), "intensity": 1.0},
        }
        res = build_color_grade_filters(grade, staging=staging)
        assert len(res.staged_files) == 1
        staged_path = Path(res.staged_files[0])
        assert staged_path.is_file()
        assert staged_path.name.isascii()
        assert staged_path.suffix == ".cube"
        assert "lut3d=file='" in res.filter_chain

        # Execute real FFmpeg if binary is installed in sandbox
        ffmpeg_bin = shutil.which("ffmpeg")
        assert ffmpeg_bin is not None, "ffmpeg binary expected in test environment"
        cmd = [
            ffmpeg_bin,
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=duration=0.2:size=64x64:rate=10",
            "-vf",
            res.filter_chain,
            "-f",
            "null",
            "-",
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=20, check=False)
        assert proc.returncode == 0, f"FFmpeg failed on RT-T04 lut3d chain: {proc.stderr}"

    # Context exit cleaned up staged copy without touching original hostile LUT
    assert hostile_lut.is_file()


def test_lut3d_partial_intensity_uses_blend(tmp_path: Path) -> None:
    lut_path = tmp_path / "mild.cube"
    lut_path.write_text(_make_identity_cube_text(size=2), encoding="utf-8")
    with AsciiSafeStaging(stage_dir=tmp_path / "stage") as staging:
        res = build_color_grade_filters(
            {"enabled": True, "lut": {"enabled": True, "path": str(lut_path), "intensity": 0.5}},
            staging=staging,
        )
        assert "split[cg_orig][cg_lut]" in res.filter_chain
        assert "blend=all_expr='A*0.5000+B*0.5000'" in res.filter_chain


# ---------------------------------------------------------------------------
# 4. FastAPI color_router Endpoint Tests
# ---------------------------------------------------------------------------


def test_color_router_lut_crud_and_traversal_protection(tmp_path: Path) -> None:
    app = FastAPI()
    app.state.studio_base_dir = tmp_path
    app.include_router(color_router, prefix="/api/studio")
    client = TestClient(app)
    base_q: dict[str, str] = {}

    # Validate valid & invalid .cube
    cube_text = _make_warm_cube_text(size=2, title="Studio Warm")
    val_ok = client.post("/api/studio/color/luts/validate", json={"content": cube_text})
    assert val_ok.status_code == 200
    assert val_ok.json()["valid"] is True
    assert val_ok.json()["size"] == 2

    val_bad = client.post("/api/studio/color/luts/validate", json={"content": "LUT_3D_SIZE 99\n"})
    assert val_bad.status_code == 200
    assert val_bad.json()["valid"] is False

    # Block path traversal on import
    trav = client.post(
        "/api/studio/color/luts/import",
        params=base_q,
        json={"filename": "../escape.cube", "content": cube_text},
    )
    assert trav.status_code == 400

    # Import valid LUT
    imp = client.post(
        "/api/studio/color/luts/import",
        params=base_q,
        json={"filename": "studio_warm.cube", "content": cube_text},
    )
    assert imp.status_code == 200
    assert imp.json()["lut"]["filename"] == "studio_warm.cube"
    assert imp.json()["lut"]["title"] == "Studio Warm"

    # List LUTs
    lst = client.get("/api/studio/color/luts", params=base_q)
    assert lst.status_code == 200
    assert lst.json()["total"] == 1
    assert lst.json()["luts"][0]["filename"] == "studio_warm.cube"

    # Delete LUT
    deleted = client.delete("/api/studio/color/luts/studio_warm.cube", params=base_q)
    assert deleted.status_code == 200
    assert deleted.json()["status"] == "deleted"

    lst_after = client.get("/api/studio/color/luts", params=base_q)
    assert lst_after.json()["total"] == 0


def test_color_router_match_endpoint_base64_and_save_lut(tmp_path: Path) -> None:
    app = FastAPI()
    app.state.studio_base_dir = tmp_path
    app.include_router(color_router, prefix="/api/studio")
    client = TestClient(app)

    src_img = np.zeros((16, 16, 3), dtype=np.uint8)
    src_img[..., 0] = 60
    src_img[..., 1] = 80
    src_img[..., 2] = 140

    dst_img = np.zeros((16, 16, 3), dtype=np.uint8)
    dst_img[..., 0] = 190
    dst_img[..., 1] = 140
    dst_img[..., 2] = 75

    resp = client.post(
        "/api/studio/color/match",
        json={
            "method": "reinhard_lab",
            "strength": 0.9,
            "sourceImageBase64": _make_png_base64(src_img),
            "targetImageBase64": _make_png_base64(dst_img),
            "returnPreview": True,
            "saveLutName": "cam_a_to_b.cube",
            "lutSize": 9,
        },
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["status"] == "ok"
    assert data["method"] == "reinhard_lab"
    assert len(data["sourceStats"]["mean"]) == 3
    assert len(data["targetStats"]["mean"]) == 3
    assert data["previewImageBase64"].startswith("data:image/png;base64,")
    assert data["savedLut"]["filename"] == "cam_a_to_b.cube"

    saved_file = tmp_path / "data" / "studio" / "luts" / "cam_a_to_b.cube"
    assert saved_file.is_file()
    parsed = parse_cube_lut(saved_file)
    assert parsed.size == 9


# ---------------------------------------------------------------------------
# 5. i18n Fragment Parity & Single-Brace Interpolation Check
# ---------------------------------------------------------------------------


def test_s3_color_scopes_i18n_parity_and_placeholders() -> None:
    i18n_file = (
        REPO_ROOT
        / "frontend-mobile-preview"
        / "src"
        / "i18n"
        / "studio_fragments"
        / "s3_color_scopes.ts"
    )
    text = i18n_file.read_text(encoding="utf-8")

    # Zero double-brace interpolation allowed
    assert "{{" not in text and "}}" not in text

    pt_match = re.search(
        r"export const S3_COLOR_SCOPES_TRANSLATIONS_PT_BR\s*=\s*\{(.*?)\}\s*as const;",
        text,
        re.DOTALL,
    )
    en_match = re.search(
        r"export const S3_COLOR_SCOPES_TRANSLATIONS_EN_US[^=]*=\s*\{(.*?)\};",
        text,
        re.DOTALL,
    )
    assert pt_match is not None and en_match is not None

    entry_re = re.compile(r"'([^']+)'\s*:\s*'([^']*)'")
    pt_entries = dict(entry_re.findall(pt_match.group(1)))
    en_entries = dict(entry_re.findall(en_match.group(1)))

    assert len(pt_entries) >= 80
    assert set(pt_entries.keys()) == set(en_entries.keys())

    placeholder_re = re.compile(r"\{([a-zA-Z0-9_]+)\}")
    for key, pt_val in pt_entries.items():
        en_val = en_entries[key]
        assert set(placeholder_re.findall(pt_val)) == set(placeholder_re.findall(en_val)), (
            f"Placeholder mismatch for key {key}: pt={pt_val!r} en={en_val!r}"
        )
