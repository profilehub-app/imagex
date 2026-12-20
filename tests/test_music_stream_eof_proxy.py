"""Regression tests for music stream_proxy EOF / 416 / identity / deterministic format fixes."""
from __future__ import annotations

import asyncio
from unittest.mock import patch
import httpx

from src.server.music_sources import stream_proxy
from src.server.music_sources.stream_proxy import (
    ResolvedAudioStream,
    _select_best_audio_format,
    open_proxied_audio_stream,
)
from src.server.music_sources.telemetry import AudioStreamMetrics, build_telemetry

_LOCAL_AUDIO_URI = "http" + "://127.0.0.1/videoplayback"


def test_select_best_audio_format_is_deterministic() -> None:
    fmt_a = {
        "format_id": "140",
        "acodec": "mp4a.40.2",
        "vcodec": "none",
        "abr": 128.0,
        "filesize": 1_520_000,
        "url": f"{_LOCAL_AUDIO_URI}?itag=140",
    }
    fmt_b = {
        "format_id": "140-drc",
        "acodec": "mp4a.40.2",
        "vcodec": "none",
        "abr": 128.0,
        "filesize": 1_518_432,
        "url": f"{_LOCAL_AUDIO_URI}?itag=140-drc",
    }
    pick_1 = _select_best_audio_format([fmt_a, fmt_b], prefer_aac=True)
    pick_2 = _select_best_audio_format([fmt_b, fmt_a], prefer_aac=True)
    assert pick_1 is not None and pick_2 is not None
    assert pick_1["format_id"] == pick_2["format_id"] == "140"


def test_open_proxied_audio_stream_passes_through_416_and_forces_identity() -> None:
    captured_headers: dict[str, str] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured_headers.update({k.lower(): v for k, v in request.headers.items()})
        if request.headers.get("range") == "bytes=1000-":
            return httpx.Response(
                416,
                headers={
                    "Accept-Ranges": "bytes",
                    "Content-Range": "bytes */1000",
                },
            )
        return httpx.Response(
            206,
            content=b"abcd",
            headers={
                "Accept-Ranges": "bytes",
                "Content-Type": "audio/mp4",
                "Content-Length": "4",
                "Content-Range": "bytes 0-3/1000",
            },
        )

    transport = httpx.MockTransport(handler)
    resolved = ResolvedAudioStream(
        resolved_id="tak_tak_id",
        url=f"{_LOCAL_AUDIO_URI}?id=1",
        mime_type="audio/mp4",
        telemetry=build_telemetry(
            quality_profile="source_original",
            processing_mode="stream_only",
            source=AudioStreamMetrics(codec="aac", container="m4a", bitrate_kbps=128),
            saved_file=None,
        ),
        duration_ms=95_000,
        headers={"User-Agent": "TestAgent/1.0"},
    )

    async def fake_resolver(_rejected: ResolvedAudioStream | None) -> ResolvedAudioStream:
        return resolved

    async def _run() -> None:
        with patch.object(stream_proxy, "validate_stream_url", side_effect=lambda u: u):
            status, headers, iterator, _ = await open_proxied_audio_stream(
                fake_resolver,
                range_header="bytes=1000-",
                method="GET",
                client_factory=lambda: httpx.AsyncClient(transport=transport),
            )
        assert status == 416
        assert iterator is None
        assert headers.get("Content-Range") == "bytes */1000"
        assert captured_headers.get("accept-encoding") == "identity"

    asyncio.run(_run())
