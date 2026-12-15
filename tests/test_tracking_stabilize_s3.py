"""Sprint 3 — Workstream 2 (F2) tests:
- 1-Euro Filter (1D, 2D, 4-point planar, jitter rejection, low lag, reset, filter_series)
- Scene Detection (`scdet` parser + real FFmpeg multi-scene synthetic video)
- 2-Pass Vidstab Stabilization (`vidstabdetect` + `vidstabtransform`) + RT-T04 hostile path
  (Unicode, accents, emoji, spaces, quotes, brackets) via `AsciiSafeStaging` & `escape_ffmpeg_filter_path`
- FFmpeg Filter Plugin (`src/server/studio/filters/stabilize_filter.py`)
- Motion / Camera Tracking (OpenCV + pure-NumPy fallback + 1-Euro smoothing)
- FastAPI sub-router (`tracking_stabilize_router`): `POST /ai/scene-detect`, `POST /ai/track-motion`,
  `POST /ai/stabilize`, `GET /ai/stabilize/{stab_id}/preview` (regex validation, auth_allowlist #04,
  `DEFAULT_FILE_LEASES`, HTTP Range 206, 416)
- i18n fragment parity (`pt-BR == en-US`, single-brace `{var}`, zero `{{var}}`)
"""
from __future__ import annotations

import math
from pathlib import Path
import re
import shutil
import subprocess

from fastapi import FastAPI
from fastapi.testclient import TestClient
import numpy as np
import pytest

from src.server.studio.auth_allowlist import is_studio_query_auth_allowed
from src.server.studio.filters.stabilize_filter import (
    StabilizeClipConfig,
    StabilizeFilterPlugin,
    build_stabilize_filter,
)
from src.server.studio.fs_utils import DEFAULT_FILE_LEASES
from src.server.studio.one_euro_filter import (
    OneEuroConfig,
    OneEuroFilter1D,
    OneEuroFilter2D,
    OneEuroFilterPlanar4Point,
)
from src.server.studio.routes.tracking_stabilize_routes import tracking_stabilize_router
from src.server.studio.scene_tracker import (
    STAB_ID_RE,
    StabilizeOptions,
    detect_scenes,
    generate_stab_id,
    parse_scdet_output,
    stabilize_video_two_pass,
    track_motion,
    track_motion_in_frames,
)
from src.server.studio.staging_utils import AsciiSafeStaging

FFMPEG_BIN = shutil.which("ffmpeg")
HAS_FFMPEG = FFMPEG_BIN is not None


def _run_ffmpeg(args: list[str]) -> None:
    assert FFMPEG_BIN is not None
    proc = subprocess.run(
        [FFMPEG_BIN, "-hide_banner", "-loglevel", "error", "-y", *args],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"FFmpeg helper failed: {proc.stderr}")


def _make_multiscene_video(dst: Path) -> Path:
    """Create a 3-second 160x90 video with 2 sharp scene cuts (red -> blue -> green)."""
    dst.parent.mkdir(parents=True, exist_ok=True)
    _run_ffmpeg(
        [
            "-f",
            "lavfi",
            "-i",
            "color=c=red:s=160x90:d=1.0:r=24",
            "-f",
            "lavfi",
            "-i",
            "color=c=blue:s=160x90:d=1.0:r=24",
            "-f",
            "lavfi",
            "-i",
            "color=c=green:s=160x90:d=1.0:r=24",
            "-filter_complex",
            "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
            "-map",
            "[v]",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            str(dst),
        ]
    )
    return dst


def _make_shaky_video(dst: Path) -> Path:
    """Create a 1.5s synthetic shaky textured video suitable for vidstab 2-pass."""
    dst.parent.mkdir(parents=True, exist_ok=True)
    _run_ffmpeg(
        [
            "-f",
            "lavfi",
            "-i",
            "testsrc2=s=240x160:d=1.5:r=20",
            "-vf",
            "crop=200:130:20+10*sin(2*PI*t*4):15+8*cos(2*PI*t*3)",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            str(dst),
        ]
    )
    return dst


def _make_moving_box_frames(num_frames: int = 20, width: int = 160, height: int = 120) -> list[np.ndarray]:
    """Generate grayscale frames with a textured bright square moving diagonally."""
    rng = np.random.default_rng(42)
    # Textured square so both PyrLK and FFT phase-correlation lock cleanly
    patch = rng.integers(140, 255, size=(24, 24), dtype=np.uint8)
    frames: list[np.ndarray] = []
    for i in range(num_frames):
        img = np.full((height, width), 20, dtype=np.uint8)
        cx = int(40 + i * 3)
        cy = int(35 + i * 2)
        img[cy - 12 : cy + 12, cx - 12 : cx + 12] = patch
        frames.append(img)
    return frames


# ---------------------------------------------------------------------------
# 1. 1-Euro Filter Tests
# ---------------------------------------------------------------------------


class TestOneEuroFilter:
    def test_1d_rejects_jitter_when_stationary(self) -> None:
        rng = np.random.default_rng(7)
        raw = [0.5 + float(rng.normal(0.0, 0.02)) for _ in range(90)]
        f = OneEuroFilter1D(min_cutoff=0.5, beta=0.005, d_cutoff=1.0, default_dt=1.0 / 30.0)
        smoothed = f.filter_series(raw)

        assert len(smoothed) == len(raw)
        assert smoothed[0] == pytest.approx(raw[0])
        # Variance after warm-up must be significantly lower than raw jitter
        raw_std = float(np.std(raw[15:]))
        smooth_std = float(np.std(smoothed[15:]))
        assert smooth_std < raw_std * 0.55

    def test_1d_low_lag_on_fast_motion_with_beta(self) -> None:
        # Ramp / fast step: higher beta reduces lag dramatically compared to beta=0
        ts = [i / 30.0 for i in range(60)]
        signal = [0.0 if i < 20 else min(1.0, (i - 20) * 0.08) for i in range(60)]

        f_no_beta = OneEuroFilter1D(min_cutoff=0.5, beta=0.0, d_cutoff=1.0)
        f_with_beta = OneEuroFilter1D(min_cutoff=0.5, beta=2.0, d_cutoff=1.0)

        out_slow = f_no_beta.filter_series(signal, ts)
        out_fast = f_with_beta.filter_series(signal, ts)

        err_slow = float(np.mean([abs(a - b) for a, b in zip(signal[22:36], out_slow[22:36])]))
        err_fast = float(np.mean([abs(a - b) for a, b in zip(signal[22:36], out_fast[22:36])]))
        assert err_fast < err_slow * 0.6

    def test_1d_reset_and_determinism(self) -> None:
        data = [0.1, 0.25, 0.22, 0.4, 0.8, 0.78]
        ts = [0.0, 0.033, 0.066, 0.1, 0.133, 0.166]
        f = OneEuroFilter1D(min_cutoff=1.0, beta=0.01)
        run1 = f.filter_series(data, ts)
        f.reset()
        run2 = [f.filter(v, t) for v, t in zip(data, ts)]
        assert run1 == pytest.approx(run2)

    def test_2d_and_planar_4point(self) -> None:
        pts = [(0.2 + 0.01 * i, 0.3 + 0.005 * i) for i in range(15)]
        f2 = OneEuroFilter2D(min_cutoff=1.0, beta=0.01)
        out2 = f2.filter_series(pts)
        assert len(out2) == len(pts)
        assert out2[0] == pytest.approx(pts[0])
        assert out2[-1][0] > out2[0][0]

        quads = [
            (
                (0.2 + 0.01 * i, 0.2),
                (0.4 + 0.01 * i, 0.2),
                (0.4 + 0.01 * i, 0.4),
                (0.2 + 0.01 * i, 0.4),
            )
            for i in range(12)
        ]
        fp = OneEuroFilterPlanar4Point(min_cutoff=1.0, beta=0.01)
        out_quads = fp.filter_series(quads)
        assert len(out_quads) == len(quads)
        assert len(out_quads[-1]) == 4
        assert out_quads[-1][0][0] > out_quads[0][0][0]

    def test_invalid_params_raise(self) -> None:
        with pytest.raises(ValueError):
            OneEuroConfig(min_cutoff=0.0)
        with pytest.raises(ValueError):
            OneEuroConfig(beta=-0.1)
        with pytest.raises(ValueError):
            OneEuroFilter1D().filter(math.nan)


# ---------------------------------------------------------------------------
# 2. Scene Detection (`scdet`) Parser & Real FFmpeg Run
# ---------------------------------------------------------------------------


class TestSceneDetection:
    def test_parse_scdet_multiple_formats(self) -> None:
        sample_log = """
        [scdet @ 0x55a] lavfi.scd.score: 48.200, lavfi.scd.time: 1.041667
        frame:48 pts:48000 pts_time:2.000
        lavfi.scd.score=52.10
        lavfi.scd.time=2.000
        [Parsed_showinfo_1 @ 0x55b] n:72 pts:72000 pts_time:3.500
        [scdet @ 0x55a] lavfi.scd.score: 12.000, lavfi.scd.time: 3.550
        """
        cuts_raw = parse_scdet_output(sample_log, min_scene_duration_us=0)
        assert [ts for ts, _ in cuts_raw] == [1_041_667, 2_000_000, 3_500_000, 3_550_000]

        # With min_scene_duration_us=250_000, 3.550s is merged/suppressed after 3.500s
        cuts_filtered = parse_scdet_output(sample_log, min_scene_duration_us=250_000)
        assert [ts for ts, _ in cuts_filtered] == [1_041_667, 2_000_000, 3_500_000]
        assert cuts_filtered[0][1] == pytest.approx(48.2)

    @pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not installed")
    def test_detect_scenes_real_video(self, tmp_path: Path) -> None:
        video = _make_multiscene_video(tmp_path / "three_scenes.mp4")
        result = detect_scenes(video, threshold=10.0, min_scene_duration_us=250_000, base_dir=tmp_path)
        assert len(result.cuts_us) == 2
        assert 850_000 <= result.cuts_us[0] <= 1_150_000
        assert 1_850_000 <= result.cuts_us[1] <= 2_150_000
        assert len(result.scenes) == 3
        payload = result.to_dict()
        assert payload["cutsUs"] == payload["sceneCutsUs"] == result.cuts_us


# ---------------------------------------------------------------------------
# 3. Vidstab 2-Pass Stabilization + RT-T04 Hostile Path + Filter Plugin
# ---------------------------------------------------------------------------


class TestStabilizationAndFilterPlugin:
    @pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not installed")
    def test_vidstab_two_pass_hostile_path_rt_t04(self, tmp_path: Path) -> None:
        # RT-T04 hostile path: Unicode, accents, emoji, spaces, single quotes, brackets
        hostile_dir = tmp_path / "Cenas Ação 🎬 [Lote '1'] (final)"
        hostile_video = _make_shaky_video(hostile_dir / "Vídeo Trêmulo 🎥 [cena 'A'].mp4")

        opts = StabilizeOptions(
            shakiness=6,
            accuracy=10,
            stepsize=6,
            smoothing=8,
            zoom=2.0,
            optzoom=1,
            crop="keep",
            tripod=False,
            unsharp=True,
        )
        res = stabilize_video_two_pass(
            hostile_video,
            options=opts,
            base_dir=tmp_path,
            generate_preview=True,
        )

        assert STAB_ID_RE.fullmatch(res.stab_id) is not None
        assert res.stab_id.startswith("stab_")
        assert res.trf_path.exists() and res.trf_path.stat().st_size > 0
        assert res.preview_path is not None and res.preview_path.exists()
        assert res.preview_path.stat().st_size > 0
        assert is_studio_query_auth_allowed("GET", res.preview_url)

        # Verify pure filter plugin compiles valid expression with AsciiSafeStaging
        with AsciiSafeStaging(base_dir=tmp_path) as staging:
            expr = build_stabilize_filter(
                {
                    "stabId": res.stab_id,
                    "smoothing": 12,
                    "zoom": 3.5,
                    "optZoom": 1,
                    "crop": "black",
                    "tripod": False,
                    "unsharp": True,
                },
                staging=staging,
                base_dir=tmp_path,
            )
            assert expr.startswith("vidstabtransform=input=")
            assert ":smoothing=12:" in expr
            assert ":zoom=3.5:" in expr
            assert ":crop=black:" in expr
            assert ",unsharp=" in expr
            assert len(staging.staged_paths) >= 1

    def test_stabilize_filter_plugin_disabled_and_hostile_trf(self, tmp_path: Path) -> None:
        hostile_trf = tmp_path / "trilha [ação] '1' 🎬.trf"
        hostile_trf.write_text("# dummy trf\n", encoding="utf-8")

        plugin = StabilizeFilterPlugin()
        assert plugin.compile(StabilizeClipConfig(trf_path=str(hostile_trf), enabled=False)) == ""

        with AsciiSafeStaging(base_dir=tmp_path) as staging:
            expr = plugin.compile(
                StabilizeClipConfig(
                    trf_path=str(hostile_trf),
                    smoothing=15,
                    zoom=0.0,
                    crop="keep",
                    tripod=True,
                    unsharp=False,
                ),
                staging=staging,
                base_dir=tmp_path,
            )
            assert "vidstabtransform=input=" in expr
            assert ":tripod=1" in expr
            assert "unsharp" not in expr
            # Staged file path must be pure ASCII without raw brackets/emojis
            staged_trf = staging.staged_paths[0]
            assert str(staged_trf.name).isascii()


# ---------------------------------------------------------------------------
# 4. Motion / Camera Tracking (OpenCV + Pure-NumPy Fallback)
# ---------------------------------------------------------------------------


class TestMotionTracking:
    @pytest.mark.parametrize("force_numpy", [False, True])
    @pytest.mark.parametrize("mode", ["point", "region", "planar"])
    def test_track_moving_square(self, force_numpy: bool, mode: str) -> None:
        frames = _make_moving_box_frames(num_frames=16, width=160, height=120)
        # Initial center at (40, 35) in 160x120 -> box around (0.175, 0.1917, 0.15, 0.2)
        init_box = (28 / 160.0, 23 / 120.0, 24 / 160.0, 24 / 120.0)
        result = track_motion_in_frames(
            frames,
            fps=20.0,
            mode=mode,  # type: ignore[arg-type]
            init_box=init_box,
            min_cutoff=1.2,
            beta=0.05,
            force_numpy=force_numpy,
        )

        assert result.track_id.startswith("trk_")
        assert len(result.keyframes) == 16
        assert result.backend == ("numpy_phase_corr" if force_numpy else "opencv")

        first = result.keyframes[0]
        last = result.keyframes[-1]
        # Normalized [0..1]
        for kf in result.keyframes:
            assert 0.0 <= kf.x <= 1.0
            assert 0.0 <= kf.y <= 1.0
            if mode == "planar":
                assert kf.corners is not None and len(kf.corners) == 4
            else:
                assert kf.corners is None

        # True motion moves +45px in X (+0.281) and +30px in Y (+0.250)
        assert last.x > first.x + 0.15
        assert last.y > first.y + 0.12

    @pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not installed")
    def test_track_motion_from_video_file(self, tmp_path: Path) -> None:
        video = _make_shaky_video(tmp_path / "track_src.mp4")
        res = track_motion(
            video,
            sample_fps=10.0,
            max_frames=15,
            mode="region",
            init_box=(0.3, 0.3, 0.25, 0.25),
            base_dir=tmp_path,
        )
        assert len(res.keyframes) >= 5
        assert res.keyframes[0].time_us == 0
        assert res.keyframes[-1].time_us > 0


# ---------------------------------------------------------------------------
# 5. FastAPI Sub-Router & Range 206 Preview Tests
# ---------------------------------------------------------------------------


def _build_test_client(base_dir: Path) -> TestClient:
    app = FastAPI()
    app.state.studio_base_dir = str(base_dir)
    app.include_router(tracking_stabilize_router, prefix="/api/studio")
    return TestClient(app)


class TestTrackingStabilizeRoutes:
    def test_preview_validation_and_range_206(self, tmp_path: Path) -> None:
        client = _build_test_client(tmp_path)

        # 1. Invalid stab_id formats rejected with 400
        for bad_id in ["invalid", "stab_short", "stab_UPPERCASE123456", "..%2fsecret", "stab_123456789012_extra"]:
            resp = client.get(f"/api/studio/ai/stabilize/{bad_id}/preview")
            assert resp.status_code in (400, 404)
            if "/" not in bad_id and "%2f" not in bad_id.lower():
                assert resp.status_code == 400

        # 2. Valid stab_id missing on disk -> 404
        missing_id = generate_stab_id()
        assert is_studio_query_auth_allowed("GET", f"/api/studio/ai/stabilize/{missing_id}/preview")
        resp_404 = client.get(f"/api/studio/ai/stabilize/{missing_id}/preview")
        assert resp_404.status_code == 404

        # 3. Create synthetic MP4 preview bytes under data/studio/cache/stabilize
        stab_id = generate_stab_id()
        cache_dir = tmp_path / "data" / "studio" / "cache" / "stabilize"
        cache_dir.mkdir(parents=True, exist_ok=True)
        preview_file = cache_dir / f"{stab_id}_preview.mp4"
        payload = bytes(range(256)) * 16  # 4096 bytes
        preview_file.write_bytes(payload)

        # Full 200 OK
        r200 = client.get(f"/api/studio/ai/stabilize/{stab_id}/preview")
        assert r200.status_code == 200
        assert r200.headers["content-type"].startswith("video/mp4")
        assert r200.headers["accept-ranges"] == "bytes"
        assert r200.headers["content-length"] == str(len(payload))
        assert r200.content == payload

        # Partial 206 bytes=0-1023
        r206 = client.get(
            f"/api/studio/ai/stabilize/{stab_id}/preview",
            headers={"Range": "bytes=0-1023"},
        )
        assert r206.status_code == 206
        assert r206.headers["accept-ranges"] == "bytes"
        assert r206.headers["content-range"] == f"bytes 0-1023/{len(payload)}"
        assert r206.headers["content-length"] == "1024"
        assert r206.content == payload[:1024]

        # Suffix 206 bytes=-512
        r206_suffix = client.get(
            f"/api/studio/ai/stabilize/{stab_id}/preview",
            headers={"Range": "bytes=-512"},
        )
        assert r206_suffix.status_code == 206
        assert r206_suffix.headers["content-range"] == f"bytes 3584-4095/{len(payload)}"
        assert r206_suffix.content == payload[-512:]

        # Out-of-bounds Range -> 416
        r416 = client.get(
            f"/api/studio/ai/stabilize/{stab_id}/preview",
            headers={"Range": "bytes=99999-"},
        )
        assert r416.status_code == 416
        assert r416.headers["content-range"] == f"bytes */{len(payload)}"

        # Malformed Range -> 416
        r416_bad = client.get(
            f"/api/studio/ai/stabilize/{stab_id}/preview",
            headers={"Range": "items=0-10"},
        )
        assert r416_bad.status_code == 416

        # Lease must be released after streaming finishes
        assert not DEFAULT_FILE_LEASES.is_leased(preview_file)

    @pytest.mark.skipif(not HAS_FFMPEG, reason="ffmpeg not installed")
    def test_post_endpoints_end_to_end(self, tmp_path: Path) -> None:
        client = _build_test_client(tmp_path)
        scene_vid = _make_multiscene_video(tmp_path / "scenes.mp4")
        shaky_vid = _make_shaky_video(tmp_path / "shaky.mp4")

        # POST /ai/scene-detect
        r_scene = client.post(
            "/api/studio/ai/scene-detect",
            json={"mediaPath": str(scene_vid), "threshold": 10.0},
        )
        assert r_scene.status_code == 200
        s_data = r_scene.json()
        assert len(s_data["cutsUs"]) == 2
        assert len(s_data["scenes"]) == 3

        # POST /ai/track-motion
        r_track = client.post(
            "/api/studio/ai/track-motion",
            json={
                "mediaPath": str(shaky_vid),
                "mode": "point",
                "initBox": [0.35, 0.35, 0.2, 0.2],
                "sampleFps": 10.0,
                "maxFrames": 12,
                "minCutoff": 1.0,
                "beta": 0.01,
            },
        )
        assert r_track.status_code == 200
        t_data = r_track.json()
        assert t_data["trackId"].startswith("trk_")
        assert len(t_data["keyframes"]) >= 5

        # POST /ai/stabilize -> GET /ai/stabilize/{stab_id}/preview (Range 206)
        r_stab = client.post(
            "/api/studio/ai/stabilize",
            json={
                "mediaPath": str(shaky_vid),
                "shakiness": 5,
                "accuracy": 9,
                "smoothing": 6,
                "crop": "keep",
            },
        )
        assert r_stab.status_code == 200
        st_data = r_stab.json()
        stab_id = st_data["stabId"]
        assert STAB_ID_RE.fullmatch(stab_id) is not None
        assert st_data["previewUrl"] == f"/api/studio/ai/stabilize/{stab_id}/preview"
        assert is_studio_query_auth_allowed("GET", st_data["previewUrl"])

        r_prev = client.get(st_data["previewUrl"], headers={"Range": "bytes=0-255"})
        assert r_prev.status_code == 206
        assert r_prev.headers["content-type"].startswith("video/mp4")
        assert len(r_prev.content) == 256


# ---------------------------------------------------------------------------
# 6. i18n Fragment Parity Check
# ---------------------------------------------------------------------------


def test_i18n_fragment_parity_and_interpolation() -> None:
    repo_root = Path(__file__).resolve().parents[1]
    frag_path = repo_root / "frontend-mobile-preview/src/i18n/studio_fragments/s3_tracking_stabilize.ts"
    text = frag_path.read_text(encoding="utf-8")

    # Zero double-brace interpolation {{var}}
    assert "{{" not in text and "}}" not in text

    pt_match = re.search(
        r"export const S3_TRACKING_STABILIZE_PT_BR\s*=\s*\{(.*?)\}\s*as const;",
        text,
        re.DOTALL,
    )
    en_match = re.search(
        r"export const S3_TRACKING_STABILIZE_EN_US[^=]*=\s*\{(.*?)\};",
        text,
        re.DOTALL,
    )
    assert pt_match is not None and en_match is not None

    key_re = re.compile(r"'([^']+)'\s*:")
    pt_keys = key_re.findall(pt_match.group(1))
    en_keys = key_re.findall(en_match.group(1))
    assert len(pt_keys) > 30
    assert set(pt_keys) == set(en_keys)
    assert len(pt_keys) == len(set(pt_keys))
