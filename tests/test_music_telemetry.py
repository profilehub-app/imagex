"""Unit and real-FFprobe tests for Stage S2 honest audio telemetry."""
from pathlib import Path
import shutil
import subprocess

import pytest

from src.server.music_sources.offline import export_audio
from src.server.music_sources.telemetry import (
    AudioStreamMetrics,
    build_telemetry,
    is_codec_lossless,
    probe_audio_metrics,
)

FFMPEG = shutil.which("ffmpeg")
FFPROBE = shutil.which("ffprobe")


@pytest.mark.parametrize(
    ("codec", "expected"),
    [
        ("aac", False),
        ("opus", False),
        ("mp3", False),
        ("vorbis", False),
        ("flac", True),
        ("alac", True),
        ("wav", True),
        ("pcm_s16le", True),
        ("pcm_s24le", True),
        (None, False),
    ],
)
def test_lossless_codec_truth_table(codec, expected):
    assert is_codec_lossless(codec) is expected


def test_build_telemetry_never_marks_aac_or_opus_as_lossless_even_in_stream_copy():
    for lossy in ("aac", "opus", "mp3"):
        src = AudioStreamMetrics(codec=lossy, container="m4a", bitrate_kbps=130, is_lossless=True)
        out = AudioStreamMetrics(codec=lossy, container="m4a", bitrate_kbps=130, is_lossless=True)
        tel = build_telemetry(
            quality_profile="source_original",
            processing_mode="stream_copy",
            source=src,
            saved_file=out,
        )
        assert tel.source.is_lossless is False
        assert tel.saved_file is not None
        assert tel.saved_file.is_lossless is False


def test_build_telemetry_lossless_source_loses_lossless_flag_when_transcoded():
    src = AudioStreamMetrics(codec="flac", container="flac", bitrate_kbps=950, is_lossless=True)
    out_copy = AudioStreamMetrics(codec="flac", container="flac", bitrate_kbps=950, is_lossless=True)
    tel_copy = build_telemetry(
        quality_profile="source_original",
        processing_mode="stream_copy",
        source=src,
        saved_file=out_copy,
    )
    assert tel_copy.source.is_lossless is True
    assert tel_copy.saved_file is not None and tel_copy.saved_file.is_lossless is True

    out_mp3 = AudioStreamMetrics(codec="mp3", container="mp3", bitrate_kbps=192, is_lossless=False)
    tel_mp3 = build_telemetry(
        quality_profile="balanced",
        processing_mode="transcoded",
        source=src,
        saved_file=out_mp3,
    )
    assert tel_mp3.source.is_lossless is True
    assert tel_mp3.saved_file is not None and tel_mp3.saved_file.is_lossless is False


def test_streaming_telemetry_allows_null_bitrate_without_fabricating_zero():
    src = AudioStreamMetrics(codec="aac", container="m4a", bitrate_kbps=None, size_bytes=None)
    tel = build_telemetry(
        quality_profile="source_original",
        processing_mode="stream_only",
        source=src,
        saved_file=None,
    )
    assert tel.saved_file is None
    assert tel.source.bitrate_kbps is None
    assert tel.source.size_bytes is None


@pytest.mark.skipif(not (FFMPEG and FFPROBE), reason="ffmpeg/ffprobe required")
def test_real_ffprobe_separates_aac_source_from_transcoded_mp3_and_remux_m4a(tmp_path):
    source_m4a = tmp_path / "chicago_src.m4a"
    subprocess.run(
        [
            FFMPEG, "-hide_banner", "-v", "error", "-y",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=2",
            "-ac", "2", "-c:a", "aac", "-b:a", "128k", str(source_m4a),
        ],
        check=True,
    )

    measured_src = probe_audio_metrics(Path(FFPROBE), source_m4a, demuxer="mov")
    assert measured_src.codec == "aac"
    assert measured_src.sample_rate_hz == 44100
    assert measured_src.channels == 2
    assert measured_src.bitrate_kbps is not None and measured_src.bitrate_kbps > 0
    assert measured_src.is_lossless is False

    # Case 1: source_original remux -> AAC stream_copy, never lossless
    remux_res = export_audio(
        source_m4a,
        tmp_path / "out_orig",
        ffmpeg=Path(FFMPEG),
        ffprobe=Path(FFPROBE),
        metadata={"title": "Chicago", "artist": "Michael Jackson"},
        quality="source_original",
    )
    assert remux_res.output_path.suffix == ".m4a"
    assert remux_res.telemetry.processing_mode == "stream_copy"
    assert remux_res.telemetry.source.codec == "aac"
    assert remux_res.telemetry.saved_file is not None
    assert remux_res.telemetry.saved_file.codec == "aac"
    assert remux_res.telemetry.saved_file.is_lossless is False

    # Case 2: balanced MP3 transcode -> clearly separates AAC source from MP3 saved file
    mp3_res = export_audio(
        source_m4a,
        tmp_path / "out_mp3",
        ffmpeg=Path(FFMPEG),
        ffprobe=Path(FFPROBE),
        metadata={"title": "Chicago", "artist": "Michael Jackson"},
        quality="balanced",
    )
    assert mp3_res.output_path.suffix == ".mp3"
    assert mp3_res.telemetry.processing_mode == "transcoded"
    assert mp3_res.telemetry.source.codec == "aac"
    assert mp3_res.telemetry.saved_file is not None
    assert mp3_res.telemetry.saved_file.codec == "mp3"
    assert mp3_res.telemetry.saved_file.bitrate_mode == "vbr"
    assert mp3_res.telemetry.saved_file.is_lossless is False
