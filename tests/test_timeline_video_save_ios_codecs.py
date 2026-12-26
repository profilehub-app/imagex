"""Deterministic tests for iOS HEVC/codec probing, remux flags, re-tag gate, and Windows replace retry."""

from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from src.server import timeline_video_save as tvs


def test_pick_quality_entry_prefers_h264_and_hevc_over_higher_vp9_or_av1():
    entries = [
        (2160, tvs._offline_ios_codec_rank("vp09.00.50.08"), 100, "2160p-vp9"),
        (2160, tvs._offline_ios_codec_rank("av01.0.12M.08"), 100, "2160p-av1"),
        (1440, tvs._offline_ios_codec_rank("hev1.1.6.L150.B0"), 80, "1440p-hevc"),
        (1080, tvs._offline_ios_codec_rank("avc1.640028"), 60, "1080p-h264"),
    ]
    assert tvs._pick_quality_entry(entries, quality_mode="auto") == "1080p-h264"
    assert tvs._pick_quality_entry(entries, quality_mode="best") == "1440p-hevc"


def test_build_offline_ffmpeg_attempts_tags_hvc1_only_for_hevc_and_handles_audio_codecs(tmp_path: Path):
    out = tmp_path / "out.mp4"

    # H.264 fMP4 HLS: NO -tag:v hvc1, plain copy BEFORE aac_adtstoasc (INV-019), -fflags +genpts, -map 0:v:0 -map 0:a:0?
    h264_cmds = tvs._build_offline_ffmpeg_attempts(
        "ffmpeg",
        "https://cdn.example.com/video.mp4/master.m3u8",
        None,
        "https://example.com/watch",
        out,
        video_codec_hint="avc1.640028",
        audio_codec_hint="mp4a.40.2",
    )
    assert "-tag:v" not in h264_cmds[0]
    assert "hvc1" not in h264_cmds[0]
    assert "-fflags" in h264_cmds[0] and "+genpts" in h264_cmds[0]
    assert "-map" in h264_cmds[0] and "0:a:0?" in h264_cmds[0]
    assert "aac_adtstoasc" not in h264_cmds[0]
    assert "aac_adtstoasc" in h264_cmds[1]

    # HEVC: adds -tag:v hvc1
    hevc_cmds = tvs._build_offline_ffmpeg_attempts(
        "ffmpeg",
        "https://cdn.example.com/video.mp4/master.m3u8",
        None,
        "https://example.com/watch",
        out,
        video_codec_hint="hev1.1.6.L150.B0",
        audio_codec_hint="aac",
    )
    idx_tag = hevc_cmds[0].index("-tag:v")
    assert hevc_cmds[0][idx_tag + 1] == "hvc1"

    # Opus audio: re-encodes only audio to AAC 192k stereo while keeping video copy
    opus_cmds = tvs._build_offline_ffmpeg_attempts(
        "ffmpeg",
        "https://cdn.example.com/video.mp4",
        None,
        "https://example.com/watch",
        out,
        video_codec_hint="hevc",
        audio_codec_hint="opus",
    )
    assert len(opus_cmds) == 1
    assert "-c:v" in opus_cmds[0] and opus_cmds[0][opus_cmds[0].index("-c:v") + 1] == "copy"
    assert opus_cmds[0][opus_cmds[0].index("-c:a") + 1] == "aac"
    assert "192k" in opus_cmds[0]
    assert "aac_adtstoasc" not in opus_cmds[0]

    # AC-3 audio: never adds aac_adtstoasc
    ac3_cmds = tvs._build_offline_ffmpeg_attempts(
        "ffmpeg",
        "https://cdn.example.com/video.m3u8",
        None,
        "https://example.com/watch",
        out,
        video_codec_hint="h264",
        audio_codec_hint="ac3",
    )
    assert all("aac_adtstoasc" not in cmd for cmd in ac3_cmds)


def test_probe_and_ensure_ios_compatible_mp4_retags_hev1_and_checks_duration(tmp_path: Path):
    media = tmp_path / "sample.mp4"
    media.write_bytes(b"0" * 1024)

    pre_json = json.dumps({
        "format": {"duration": "120.0", "format_name": "mov,mp4,m4a,3gp,3g2,mj2"},
        "streams": [
            {"codec_type": "video", "codec_name": "hevc", "codec_tag_string": "hev1", "pix_fmt": "yuv420p", "level": 150, "width": 3840, "height": 2160},
            {"codec_type": "audio", "codec_name": "aac", "channels": 2},
        ],
    })
    post_json = json.dumps({
        "format": {"duration": "119.5", "format_name": "mov,mp4,m4a,3gp,3g2,mj2"},
        "streams": [
            {"codec_type": "video", "codec_name": "hevc", "codec_tag_string": "hvc1", "pix_fmt": "yuv420p", "level": 150, "width": 3840, "height": 2160},
            {"codec_type": "audio", "codec_name": "aac", "channels": 2},
        ],
    })

    calls = []

    def fake_run(cmd, **_kwargs):
        calls.append(cmd)
        if cmd[0] == "ffprobe":
            out_path = Path(cmd[-1])
            return SimpleNamespace(returncode=0, stdout=post_json if ".hvc1." in out_path.name else pre_json, stderr="")
        if cmd[0] == "ffmpeg":
            Path(cmd[-1]).write_bytes(b"1" * 1024)
            return SimpleNamespace(returncode=0, stdout="", stderr="")
        raise AssertionError(f"unexpected cmd: {cmd}")

    fake_usage = SimpleNamespace(total=10**9, used=0, free=10**9)
    with patch("src.server.timeline_video_save.subprocess.run", side_effect=fake_run), patch(
        "src.server.timeline_video_save.shutil.disk_usage", return_value=fake_usage
    ):
        _, probe = tvs._ensure_ios_compatible_mp4("ffmpeg", "ffprobe", media, source_duration=120.0, cache_key="abc123")

    assert probe is not None
    assert probe["video_tag"] == "hvc1"
    ffmpeg_calls = [c for c in calls if c[0] == "ffmpeg"]
    assert len(ffmpeg_calls) == 1
    assert "-tag:v" in ffmpeg_calls[0] and "hvc1" in ffmpeg_calls[0]


def test_ensure_ios_compatible_mp4_aborts_on_low_disk_and_duration_drift(tmp_path: Path):
    media = tmp_path / "big.mp4"
    media.write_bytes(b"0" * 1000)
    pre_json = json.dumps({
        "format": {"duration": "100.0"},
        "streams": [{"codec_type": "video", "codec_name": "hevc", "codec_tag_string": "hev1", "pix_fmt": "yuv420p"}],
    })
    low_usage = SimpleNamespace(total=5000, used=4000, free=1000)  # < 2.2x
    with patch("src.server.timeline_video_save.subprocess.run", return_value=SimpleNamespace(returncode=0, stdout=pre_json, stderr="")), patch(
        "src.server.timeline_video_save.shutil.disk_usage", return_value=low_usage
    ):
        with pytest.raises(OSError, match="insufficient_disk_space_for_remux"):
            tvs._ensure_ios_compatible_mp4("ffmpeg", "ffprobe", media, source_duration=100.0)

    # Duration tolerance formula: max(1.5, min(ref * 0.05, 10.0))
    assert tvs._duration_drift_ok(10.0, 10.0) is True
    assert tvs._duration_drift_ok(11.4, 10.0) is True  # tol = 1.5
    assert tvs._duration_drift_ok(11.6, 10.0) is False
    assert tvs._duration_drift_ok(591.0, 600.0) is True  # tol = min(30, 10) = 10.0
    assert tvs._duration_drift_ok(589.0, 600.0) is False


def test_select_hls_variant_for_quality_with_codecs_propagates_hevc_and_audio():
    master = "\n".join([
        "#EXTM3U",
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud0",NAME="Main",URI="audio.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=3840x2160,CODECS="hev1.1.6.L150.B0,mp4a.40.2",AUDIO="aud0"',
        "2160p/index.m3u8",
        '#EXT-X-STREAM-INF:BANDWIDTH=12000000,RESOLUTION=3840x2160,CODECS="vp09.00.50.08,opus"',
        "2160p_vp9/index.m3u8",
    ])
    vid, aud, vc, ac = tvs.select_hls_variant_for_quality_with_codecs(
        master, "https://cdn.example.com/master.m3u8", quality_mode="best"
    )
    assert vid == "https://cdn.example.com/2160p/index.m3u8"
    assert aud == "https://cdn.example.com/audio.m3u8"
    assert vc == "hev1.1.6.l150.b0"
    assert ac == "mp4a.40.2"

    # Backward-compatible 2-tuple wrapper
    vid2, aud2 = tvs.select_hls_variant_for_quality(
        master, "https://cdn.example.com/master.m3u8", quality_mode="best"
    )
    assert (vid2, aud2) == (vid, aud)


def test_select_playable_format_exposes_codecs():
    info = {
        "duration": 60,
        "formats": [
            {
                "url": "https://cdn.example.com/v1080.mp4",
                "ext": "mp4",
                "height": 1080,
                "width": 1920,
                "vcodec": "avc1.640028",
                "acodec": "mp4a.40.2",
            }
        ],
    }
    res = tvs.select_playable_format(info)
    assert res["vcodec"] == "avc1.640028"
    assert res["acodec"] == "mp4a.40.2"


def test_atomic_replace_with_retry_recovers_from_winerror_32(tmp_path: Path):
    src = tmp_path / "part.tmp"
    dst = tmp_path / "final.mp4"
    src.write_bytes(b"ok")

    attempts = {"count": 0}
    real_replace = tvs.os.replace

    def flaky_replace(a, b):
        attempts["count"] += 1
        if attempts["count"] < 3:
            err = PermissionError(32, "sharing violation")
            err.winerror = 32
            raise err
        return real_replace(a, b)

    with patch("src.server.timeline_video_save.os.replace", side_effect=flaky_replace), patch(
        "src.server.timeline_video_save.time.sleep"
    ):
        tvs._atomic_replace_with_retry(src, dst, retries=5, base_delay=0.01)

    assert attempts["count"] == 3
    assert dst.read_bytes() == b"ok"
