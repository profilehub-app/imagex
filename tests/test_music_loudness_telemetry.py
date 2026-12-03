"""Phase 10 (U6) Backend Tests: EBU R128 loudness & true-peak telemetry."""
from __future__ import annotations

from pathlib import Path
import subprocess
from unittest.mock import MagicMock, patch

import pytest

from src.server.music_sources import offline as offline_mod
from src.server.music_sources.telemetry import (
    AudioStreamMetrics,
    build_telemetry,
    measure_audio_loudness,
    parse_ebur128_summary,
)

SAMPLE_EBUR128_STDERR = """
[Parsed_ebur128_0 @ 000001] t: 0.400 TARGET:-23 LUFS M: -15.2 S: -16.1 I: -14.9 LUFS LRA: 5.2 LU
[Parsed_ebur128_0 @ 000001] Summary:

  Integrated loudness:
    I:         -14.2 LUFS
    Threshold: -24.5 LUFS

  Loudness range:
    LRA:         6.4 LU
    Threshold: -34.2 LUFS
    LRA low:   -17.8 LUFS
    LRA high:  -11.4 LUFS

  True peak:
    Peak:       -1.1 dBFS
"""


def test_audio_stream_metrics_accepts_lufs_and_true_peak() -> None:
    m = AudioStreamMetrics(
        codec="aac",
        container="m4a",
        bitrate_kbps=256,
        sample_rate_hz=44100,
        channels=2,
        size_bytes=4096000,
        is_lossless=False,
        integrated_lufs=-13.8,
        true_peak_db=-0.7,
    )
    assert m.integrated_lufs == -13.8
    assert m.true_peak_db == -0.7

    tel = build_telemetry(
        quality_profile="source_original",
        processing_mode="stream_copy",
        source=AudioStreamMetrics(codec="aac"),
        saved_file=m,
    )
    assert tel.saved_file is not None
    assert tel.saved_file.integrated_lufs == -13.8
    assert tel.saved_file.true_peak_db == -0.7


def test_parse_ebur128_summary_valid_and_edge_cases() -> None:
    lufs, peak = parse_ebur128_summary(SAMPLE_EBUR128_STDERR)
    assert lufs == -14.2
    assert peak == -1.1

    # Silent track reports -inf -> gracefully returns (None, None)
    silent = "Summary:\n  Integrated loudness:\n    I: -inf LUFS\n  True peak:\n    Peak: -inf dBFS\n"
    assert parse_ebur128_summary(silent) == (None, None)
    assert parse_ebur128_summary("") == (None, None)


def test_measure_audio_loudness_success_and_graceful_fallbacks(tmp_path: Path) -> None:
    media = tmp_path / "song.m4a"
    media.write_bytes(b"fake-audio-data")
    fake_ffmpeg = tmp_path / "ffmpeg.exe"

    # 1. Missing binary / None -> (None, None)
    assert measure_audio_loudness(None, media) == (None, None)
    assert measure_audio_loudness(fake_ffmpeg, tmp_path / "missing.m4a") == (None, None)

    # 2. Successful ffmpeg invocation -> parses LUFS & True Peak + uses -protocol_whitelist file
    completed = MagicMock(returncode=0, stderr=SAMPLE_EBUR128_STDERR.encode("utf-8"))
    with patch("src.server.music_sources.telemetry.subprocess.run", return_value=completed) as mock_run:
        lufs, peak = measure_audio_loudness(fake_ffmpeg, media, timeout_sec=15.0)
        assert lufs == -14.2
        assert peak == -1.1
        cmd = mock_run.call_args[0][0]
        assert "-protocol_whitelist" in cmd
        assert "file" in cmd
        assert "ebur128=peak=true" in cmd
        assert mock_run.call_args.kwargs["timeout"] == 15.0

    # 3. Timeout -> graceful (None, None)
    with patch(
        "src.server.music_sources.telemetry.subprocess.run",
        side_effect=subprocess.TimeoutExpired(cmd="ffmpeg", timeout=15),
    ):
        assert measure_audio_loudness(fake_ffmpeg, media) == (None, None)

    # 4. Non-zero exit -> graceful (None, None)
    failed = MagicMock(returncode=1, stderr=b"error")
    with patch("src.server.music_sources.telemetry.subprocess.run", return_value=failed):
        assert measure_audio_loudness(fake_ffmpeg, media) == (None, None)


def test_offline_export_attaches_measured_loudness_to_saved_file(tmp_path: Path) -> None:
    src = tmp_path / "input.mp3"
    src.write_bytes(b"ID3" + b"\x00" * 512)
    out_dir = tmp_path / "out"
    fake_bin = tmp_path / "ffmpeg"

    source_metrics = AudioStreamMetrics(codec="mp3", container="mp3", bitrate_kbps=320, size_bytes=515)
    saved_metrics = AudioStreamMetrics(codec="mp3", container="mp3", bitrate_kbps=320, size_bytes=515)

    def _fake_export_mp3(_src: Path, output: Path, **_kwargs: object) -> None:
        output.write_bytes(b"ID3" + b"\x00" * 512)

    with (
        patch.object(offline_mod, "probe_audio_metrics", side_effect=[source_metrics, saved_metrics]),
        patch.object(offline_mod, "_merge_metadata", return_value={"title": "Song", "artist": "Artist"}),
        patch.object(offline_mod, "export_mp3", side_effect=_fake_export_mp3),
        patch.object(offline_mod, "embed_tags_and_cover"),
        patch.object(offline_mod, "_probe", return_value={"duration_ms": 180000}),
        patch.object(offline_mod, "measure_audio_loudness", return_value=(-11.6, -0.4)),
    ):
        res = offline_mod.export_audio(
            src,
            out_dir,
            ffmpeg=fake_bin,
            ffprobe=fake_bin,
            metadata={"duration_ms": 180000},
            quality="high",
        )

    assert res.telemetry.saved_file is not None
    assert res.telemetry.saved_file.integrated_lufs == -11.6
    assert res.telemetry.saved_file.true_peak_db == -0.4
