"""Regression tests for Etapa 2: video/mp4 bypass of audio M4A remux & moov patching."""

from __future__ import annotations

from unittest.mock import AsyncMock, patch

import httpx
import pytest

from src.server.music_sources import stream_proxy
from src.server.music_sources.telemetry import AudioStreamMetrics, build_telemetry


def _fake_video_resolved() -> stream_proxy.ResolvedAudioStream:
    metrics = AudioStreamMetrics(
        codec="h264",
        container="mp4",
        bitrate_kbps=1200,
        bitrate_mode="unknown",
        sample_rate_hz=None,
        channels=None,
        size_bytes=5_000_000,
        is_lossless=False,
    )
    telemetry = build_telemetry(
        quality_profile="source_original",
        processing_mode="stream_only",
        source=metrics,
        saved_file=None,
    )
    return stream_proxy.ResolvedAudioStream(
        url="https://" + "media.invalid/videoplayback?itag=136",
        mime_type="video/mp4",
        headers={"User-Agent": "Mozilla/5.0"},
        telemetry=telemetry,
        resolved_id="dQw4w9WgXcQ",
        duration_ms=212_000,
        has_audio=False,
        height=720,
    )


class _FakeStreamResponse:
    def __init__(self, status_code: int, headers: dict[str, str], body: bytes):
        self.status_code = status_code
        self.headers = httpx.Headers(headers)
        self._body = body
        self.closed = False

    async def aiter_bytes(self):
        yield self._body

    async def aclose(self):
        self.closed = True


class _FakeAsyncClient:
    def __init__(self, response: _FakeStreamResponse):
        self._response = response
        self.closed = False

    def build_request(self, method: str, url: str, headers: dict[str, str] | None = None):
        return httpx.Request(method, url, headers=headers)

    async def send(self, request: httpx.Request, stream: bool = False, follow_redirects: bool = False):
        return self._response

    async def aclose(self):
        self.closed = True


@pytest.mark.asyncio
async def test_video_mp4_bypasses_audio_m4a_remux_and_moov_patch():
    """video/mp4 streams must NEVER trigger _ensure_remuxed_m4a or _normalize_dash_mp4_stream."""
    resolved = _fake_video_resolved()
    payload = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomavc1" + b"\x11" * 128
    fake_resp = _FakeStreamResponse(
        status_code=206,
        headers={
            "Content-Type": "video/mp4",
            "Content-Length": str(len(payload)),
            "Content-Range": f"bytes 0-{len(payload) - 1}/5000000",
            "Accept-Ranges": "bytes",
        },
        body=payload,
    )
    fake_client = _FakeAsyncClient(fake_resp)

    async def resolve_video(_rejected):
        return resolved

    with (
        patch.object(stream_proxy, "_ensure_remuxed_m4a", new_callable=AsyncMock) as mock_remux,
        patch.object(stream_proxy, "_prime_patched_mp4_prefix", new_callable=AsyncMock) as mock_prime,
        patch.object(stream_proxy, "_normalize_dash_mp4_stream") as mock_normalize,
    ):
        status_code, headers, iterator, out_resolved = await stream_proxy.open_proxied_audio_stream(
            resolve_video,
            range_header="bytes=0-151",
            method="GET",
            client_factory=lambda: fake_client,
        )
        assert status_code == 206
        assert headers["Content-Type"] == "video/mp4"
        assert out_resolved is resolved
        assert iterator is not None
        chunks = [c async for c in iterator]
        assert b"".join(chunks) == payload
        mock_remux.assert_not_awaited()
        mock_prime.assert_not_awaited()
        mock_normalize.assert_not_called()


@pytest.mark.asyncio
async def test_video_mp4_with_octet_stream_upstream_still_bypasses_audio_remux():
    """Even when upstream returns application/octet-stream, resolved video/mp4 must bypass audio remux."""
    resolved = _fake_video_resolved()
    payload = b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomavc1" + b"\x22" * 64
    fake_resp = _FakeStreamResponse(
        status_code=200,
        headers={
            "Content-Type": "application/octet-stream",
            "Content-Length": str(len(payload)),
        },
        body=payload,
    )
    fake_client = _FakeAsyncClient(fake_resp)

    async def resolve_video(_rejected):
        return resolved

    with (
        patch.object(stream_proxy, "_ensure_remuxed_m4a", new_callable=AsyncMock) as mock_remux,
        patch.object(stream_proxy, "_normalize_dash_mp4_stream") as mock_normalize,
    ):
        status_code, _headers, iterator, _out = await stream_proxy.open_proxied_audio_stream(
            resolve_video,
            range_header=None,
            method="GET",
            client_factory=lambda: fake_client,
        )
        assert status_code == 200
        assert iterator is not None
        chunks = [c async for c in iterator]
        assert b"".join(chunks) == payload
        mock_remux.assert_not_awaited()
        mock_normalize.assert_not_called()
