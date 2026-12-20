"""Unit & integration tests for pure-Python zero-disk DASH MP4 -> progressive M4A remuxer."""
from __future__ import annotations

import asyncio
import shutil
import subprocess
import tempfile
from pathlib import Path
from unittest.mock import patch

import httpx
import pytest

from src.server.music_sources import mp4_remux, stream_proxy
from src.server.music_sources.stream_proxy import ResolvedAudioStream, open_proxied_audio_stream
from src.server.music_sources.telemetry import AudioStreamMetrics, build_telemetry
from tests.test_music_dash_duration_fix import _inject_youtube_dash_moov_durations, _make_synthetic_mp4


def test_has_fragmented_dash_moov_detection() -> None:
    assert mp4_remux.has_fragmented_dash_moov(b"\x00\x00") is None
    assert mp4_remux.has_fragmented_dash_moov(b"OggS\x00\x02\x00\x00\x00\x00\x00\x00\x00\x00") is False
    if not shutil.which("ffmpeg"):
        return
    with tempfile.TemporaryDirectory() as td:
        frag = _make_synthetic_mp4(Path(td) / "frag.m4a", fragmented=True, duration_sec=1.5)
        prog = _make_synthetic_mp4(Path(td) / "prog.m4a", fragmented=False, duration_sec=1.5)
        assert mp4_remux.has_fragmented_dash_moov(frag[:20]) is None
        assert mp4_remux.has_fragmented_dash_moov(frag[:4096]) is True
        assert mp4_remux.has_fragmented_dash_moov(prog[:4096]) is False


@pytest.mark.skipif(not (shutil.which("ffmpeg") and shutil.which("ffprobe")), reason="ffmpeg/ffprobe required")
def test_remux_dash_to_progressive_m4a_produces_valid_faststart_exact_duration() -> None:
    with tempfile.TemporaryDirectory() as td:
        td_path = Path(td)
        clean_frag = _make_synthetic_mp4(td_path / "frag.m4a", fragmented=True, duration_sec=2.0)
        yt_like = _inject_youtube_dash_moov_durations(clean_frag, fake_duration_ticks=88200)

        out = mp4_remux.remux_dash_mp4_to_progressive_m4a(yt_like)
        assert out is not None
        assert out[4:8] == b"ftyp"
        assert out[8:12] == b"M4A "
        assert b"moof" not in out
        assert b"mvex" not in out
        assert b"elst" not in out

        out_path = td_path / "out.m4a"
        out_path.write_bytes(out)
        probed = subprocess.check_output(
            [
                "ffprobe",
                "-v",
                "error",
                "-show_entries",
                "format=duration:format_tags=major_brand:stream=codec_name",
                "-of",
                "compact",
                str(out_path),
            ],
            text=True,
        )
        assert "codec_name=aac" in probed
        assert "tag:major_brand=M4A " in probed
        dur_line = [tok for tok in probed.replace("\n", "|").split("|") if tok.startswith("duration=")][0]
        assert abs(float(dur_line.split("=")[1]) - 2.0) < 0.15

        decode = subprocess.run(["ffmpeg", "-v", "error", "-i", str(out_path), "-f", "null", "-"], capture_output=True, text=True)
        assert decode.returncode == 0
        assert decode.stderr.strip() == ""


def test_remuxed_m4a_cache_bounds_items_and_bytes() -> None:
    cache = mp4_remux.RemuxedM4aCache(max_items=2, max_bytes=10, ttl_sec=60.0)
    cache.put("a", b"1234")
    cache.put("b", b"5678")
    assert cache.get("a") == b"1234"
    cache.put("c", b"9012")  # exceeds max_bytes (12 > 10) -> evicts LRU ("b")
    assert cache.get("b") is None
    assert cache.get("a") == b"1234"
    assert cache.get("c") == b"9012"
    cache.put("d", b"x" * 11)  # bigger than max_bytes -> ignored
    assert cache.get("d") is None


@pytest.mark.skipif(not shutil.which("ffmpeg"), reason="ffmpeg required")
def test_open_proxied_audio_stream_serves_remuxed_ranges_from_ram_with_single_fetch(monkeypatch) -> None:
    with tempfile.TemporaryDirectory() as td:
        clean_frag = _make_synthetic_mp4(Path(td) / "frag.m4a", fragmented=True, duration_sec=2.0)
        yt_like = _inject_youtube_dash_moov_durations(clean_frag, fake_duration_ticks=88200)
        assert len(yt_like) >= stream_proxy._MIN_REMUX_TOTAL_BYTES

        target = "https://rr1---sn-test.googlevideo.com/videoplayback?id=remux_test"
        stream_proxy._REMUXED_M4A_CACHE.clear()
        stream_proxy._NON_REMUXABLE_URLS.clear()
        monkeypatch.setenv("IMAGEX_MUSIC_REMUX_DASH_M4A", "1")
        requests_seen: list[str | None] = []

        def handler(request: httpx.Request) -> httpx.Response:
            rng = request.headers.get("range")
            requests_seen.append(rng)
            spec = (rng or f"bytes=0-{len(yt_like) - 1}").replace("bytes=", "")
            s_str, e_str = spec.split("-", 1)
            start = int(s_str)
            end = int(e_str) if e_str else len(yt_like) - 1
            chunk = yt_like[start : end + 1]
            return httpx.Response(
                206,
                content=chunk,
                headers={
                    "Accept-Ranges": "bytes",
                    "Content-Type": "audio/mp4",
                    "Content-Length": str(len(chunk)),
                    "Content-Range": f"bytes {start}-{end}/{len(yt_like)}",
                },
            )

        resolved = ResolvedAudioStream(
            resolved_id="remux123456",
            url=target,
            mime_type="audio/mp4",
            telemetry=build_telemetry(
                quality_profile="source_original",
                processing_mode="stream_only",
                source=AudioStreamMetrics(codec="aac", container="m4a", bitrate_kbps=128),
                saved_file=None,
            ),
            duration_ms=2000,
            headers={},
        )

        async def fake_resolver(_rejected: ResolvedAudioStream | None) -> ResolvedAudioStream:
            return resolved

        async def _run() -> None:
            with patch.object(stream_proxy, "validate_stream_url", side_effect=lambda u: u):
                # 1. Initial 2-byte probe triggers single in-memory remux
                st1, h1, it1, _ = await open_proxied_audio_stream(
                    fake_resolver,
                    range_header="bytes=0-1",
                    client_factory=lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler)),
                )
                assert st1 == 206
                assert it1 is not None
                b1 = b"".join([c async for c in it1])
                assert len(b1) == 2
                total = int(h1["Content-Range"].split("/")[1])
                assert total != len(yt_like)  # remuxed size differs from DASH size
                after_probe_reqs = len(requests_seen)

                # 2. Full range, suffix, HEAD, and EOF 416 all serve from RAM with ZERO extra upstream calls
                st2, h2, it2, _ = await open_proxied_audio_stream(
                    fake_resolver,
                    range_header=f"bytes=0-{total - 1}",
                    client_factory=lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler)),
                )
                assert st2 == 206
                assert it2 is not None
                full = b"".join([c async for c in it2])
                assert len(full) == total
                assert full[8:12] == b"M4A "
                assert b"moof" not in full
                assert h2["Cache-Control"] == "private, max-age=300"

                st_suf, h_suf, it_suf, _ = await open_proxied_audio_stream(
                    fake_resolver,
                    range_header="bytes=-16",
                    client_factory=lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler)),
                )
                assert st_suf == 206
                assert h_suf["Content-Range"] == f"bytes {total - 16}-{total - 1}/{total}"
                assert it_suf is not None
                assert b"".join([c async for c in it_suf]) == full[-16:]

                st_head, h_head, it_head, _ = await open_proxied_audio_stream(
                    fake_resolver,
                    method="HEAD",
                    client_factory=lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler)),
                )
                assert st_head == 200 and it_head is None and h_head["Content-Length"] == str(total)

                st_416, h_416, it_416, _ = await open_proxied_audio_stream(
                    fake_resolver,
                    range_header=f"bytes={total}-",
                    client_factory=lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler)),
                )
                assert st_416 == 416 and it_416 is None
                assert h_416["Content-Range"] == f"bytes */{total}"
                assert h_416["Cache-Control"] == "no-store"

                assert len(requests_seen) == after_probe_reqs

        asyncio.run(_run())
