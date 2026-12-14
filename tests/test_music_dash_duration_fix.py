"""Regression tests for iOS Safari 2x duration bug on fragmented DASH MP4 audio streams."""
from __future__ import annotations

import asyncio
import shutil
import struct
import subprocess
import tempfile
import unittest
from pathlib import Path

from src.server.music_sources import stream_proxy


def _make_synthetic_mp4(path: Path, *, fragmented: bool, duration_sec: float = 1.5) -> bytes:
    """Create a synthetic AAC-in-MP4 audio file via ffmpeg (no external media needed)."""
    cmd = [
        "ffmpeg",
        "-y",
        "-f",
        "lavfi",
        "-i",
        f"sine=frequency=440:duration={duration_sec}",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
    ]
    if fragmented:
        cmd += ["-movflags", "+frag_keyframe+empty_moov+default_base_moof", "-f", "mp4"]
    else:
        cmd += ["-movflags", "+faststart", "-f", "ipod"]
    cmd.append(str(path))
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return path.read_bytes()


def _inject_youtube_dash_moov_durations(mp4_bytes: bytes, fake_duration_ticks: int = 3910656) -> bytes:
    """Simulate YouTube itag=140 by writing non-zero durations into mvhd/tkhd/mdhd of a fragmented MP4."""
    buf = bytearray(mp4_bytes)
    n = len(buf)
    pos = 0
    moov_start = -1
    moov_end = -1
    while pos + 8 <= n:
        sz, bt = struct.unpack_from(">I4s", buf, pos)
        if bt == b"moov":
            moov_start = pos
            moov_end = pos + sz
            break
        pos += sz
    assert moov_start >= 0, "moov box not found"

    def mutate(start: int, end: int) -> None:
        p = start
        while p + 8 <= end:
            sz, bt = struct.unpack_from(">I4s", buf, p)
            box_end = p + sz
            if bt in (b"mvhd", b"mdhd"):
                ver = buf[p + 8]
                if ver == 0:
                    struct.pack_into(">I", buf, p + 24, fake_duration_ticks)
                elif ver == 1:
                    struct.pack_into(">Q", buf, p + 32, fake_duration_ticks)
            elif bt == b"tkhd":
                ver = buf[p + 8]
                if ver == 0:
                    struct.pack_into(">I", buf, p + 28, fake_duration_ticks)
                elif ver == 1:
                    struct.pack_into(">Q", buf, p + 36, fake_duration_ticks)
            elif bt in (b"trak", b"mdia", b"minf", b"stbl"):
                mutate(p + 8, box_end)
            p = box_end

    mutate(moov_start + 8, moov_end)
    return bytes(buf)


def _read_moov_durations(mp4_bytes: bytes) -> dict[str, int]:
    """Read mvhd/tkhd/mdhd duration fields from an MP4 buffer."""
    out: dict[str, int] = {}
    n = len(mp4_bytes)
    pos = 0
    moov_start = -1
    moov_end = -1
    while pos + 8 <= n:
        sz, bt = struct.unpack_from(">I4s", mp4_bytes, pos)
        if bt == b"moov":
            moov_start = pos
            moov_end = pos + sz
            break
        pos += sz
    assert moov_start >= 0

    def walk(start: int, end: int) -> None:
        p = start
        while p + 8 <= end:
            sz, bt = struct.unpack_from(">I4s", mp4_bytes, p)
            box_end = p + sz
            if bt in (b"mvhd", b"mdhd"):
                ver = mp4_bytes[p + 8]
                val = struct.unpack_from(">I", mp4_bytes, p + 24)[0] if ver == 0 else struct.unpack_from(">Q", mp4_bytes, p + 32)[0]
                out[bt.decode("ascii")] = val
            elif bt == b"tkhd":
                ver = mp4_bytes[p + 8]
                val = struct.unpack_from(">I", mp4_bytes, p + 28)[0] if ver == 0 else struct.unpack_from(">Q", mp4_bytes, p + 36)[0]
                out["tkhd"] = val
            elif bt in (b"trak", b"mdia", b"minf", b"stbl"):
                walk(p + 8, box_end)
            p = box_end

    walk(moov_start + 8, moov_end)
    return out


class TestDashMp4DurationFix(unittest.TestCase):
    def setUp(self) -> None:
        stream_proxy._PATCHED_MP4_PREFIX_CACHE.clear()

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "ffmpeg/ffprobe required")
    def test_youtube_style_fragmented_mp4_is_patched_in_place_and_valid(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            td_path = Path(td)
            clean_frag = _make_synthetic_mp4(td_path / "frag.m4a", fragmented=True, duration_sec=1.5)
            yt_like = _inject_youtube_dash_moov_durations(clean_frag, fake_duration_ticks=66150)

            before = _read_moov_durations(yt_like)
            self.assertEqual(before["mvhd"], 66150)
            self.assertEqual(before["tkhd"], 66150)
            self.assertEqual(before["mdhd"], 66150)

            buf = bytearray(yt_like)
            moov_end = stream_proxy._inspect_and_patch_dash_moov(buf)
            self.assertIsNotNone(moov_end)
            self.assertGreater(moov_end, 0)
            self.assertEqual(len(buf), len(yt_like), "Patch must preserve exact byte length")

            after = _read_moov_durations(bytes(buf))
            self.assertEqual(after, {"mvhd": 0, "tkhd": 0, "mdhd": 0})

            # Verify ffprobe still decodes the exact real duration (~1.5s)
            patched_path = td_path / "patched.m4a"
            patched_path.write_bytes(bytes(buf))
            probed = subprocess.check_output(
                [
                    "ffprobe",
                    "-v",
                    "error",
                    "-show_entries",
                    "format=duration",
                    "-of",
                    "default=noprint_wrappers=1:nokey=1",
                    str(patched_path),
                ],
                text=True,
            ).strip()
            self.assertAlmostEqual(float(probed), 1.5, delta=0.15)

    @unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg required")
    def test_normal_non_fragmented_m4a_is_never_modified(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            normal_m4a = _make_synthetic_mp4(Path(td) / "normal.m4a", fragmented=False, duration_sec=1.5)
            original_durations = _read_moov_durations(normal_m4a)
            self.assertGreater(original_durations["mvhd"], 0)

            buf = bytearray(normal_m4a)
            res = stream_proxy._inspect_and_patch_dash_moov(buf)
            self.assertEqual(res, 0)
            self.assertEqual(bytes(buf), normal_m4a)

    @unittest.skipUnless(shutil.which("ffmpeg"), "ffmpeg required")
    def test_streaming_normalizer_handles_chunked_start_and_mid_moov_range(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            clean_frag = _make_synthetic_mp4(Path(td) / "frag.m4a", fragmented=True, duration_sec=1.5)
            yt_like = _inject_youtube_dash_moov_durations(clean_frag, fake_duration_ticks=99999)

            async def _fake_stream(data: bytes, chunk_size: int):
                for i in range(0, len(data), chunk_size):
                    yield data[i : i + chunk_size]

            async def _run():
                cache_key = "https://example.googlevideo.com/videoplayback?id=test140"
                # 1. Start-of-file request in tiny 64-byte chunks (splits ftyp/moov across chunks)
                out_chunks = []
                async for c in stream_proxy._normalize_dash_mp4_stream(
                    _fake_stream(yt_like, 64),
                    cache_key=cache_key,
                    start_byte=0,
                ):
                    out_chunks.append(c)
                full_out = b"".join(out_chunks)
                self.assertEqual(len(full_out), len(yt_like))
                self.assertEqual(_read_moov_durations(full_out), {"mvhd": 0, "tkhd": 0, "mdhd": 0})
                self.assertIn(cache_key, stream_proxy._PATCHED_MP4_PREFIX_CACHE)

                # 2. Subsequent mid-moov Range request (e.g., bytes=24-600) must also get patched bytes
                start_offset = 24
                end_offset = 600
                range_chunks = []
                async for c in stream_proxy._normalize_dash_mp4_stream(
                    _fake_stream(yt_like[start_offset:end_offset], 50),
                    cache_key=cache_key,
                    start_byte=start_offset,
                ):
                    range_chunks.append(c)
                range_out = b"".join(range_chunks)
                self.assertEqual(range_out, full_out[start_offset:end_offset])

            asyncio.run(_run())

    def test_non_mp4_and_tiny_probe_untouched(self) -> None:
        # 2-byte iOS Safari probe
        probe = bytearray(b"\x00\x00")
        self.assertIsNone(stream_proxy._inspect_and_patch_dash_moov(probe))
        # OGG/WebM/MP3 headers
        for magic in (b"OggS\x00\x02\x00\x00\x00\x00\x00\x00", b"\x1a\x45\xdf\xa3\x9f\x42\x86\x81", b"ID3\x04\x00\x00\x00\x00\x00\x00"):
            buf = bytearray(magic)
            self.assertEqual(stream_proxy._inspect_and_patch_dash_moov(buf), 0)
            self.assertEqual(bytes(buf), magic)


if __name__ == "__main__":
    unittest.main()
