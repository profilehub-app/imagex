"""Regression tests for music stream_proxy EOF / 416 / identity / deterministic format fixes."""
from __future__ import annotations

import asyncio
import pytest
from unittest.mock import patch
import httpx

from src.server.music_sources import stream_proxy
from src.server.music_sources.stream_proxy import (
    ResolvedAudioStream,
    StreamUnavailableError,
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


def test_open_proxied_audio_stream_injects_range_bytes_0_and_normalizes_full_206_to_200() -> None:
    seen: list[tuple[str, str | None]] = []
    payload = b"0123456789"

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append((request.method, request.headers.get("range")))
        if request.method == "HEAD":
            return httpx.Response(
                200,
                headers={"Accept-Ranges": "bytes", "Content-Type": "audio/mp4", "Content-Length": str(len(payload))},
            )
        if request.headers.get("range") == "bytes=0-":
            return httpx.Response(
                206,
                content=payload,
                headers={
                    "Accept-Ranges": "bytes",
                    "Content-Type": "audio/mp4",
                    "Content-Length": str(len(payload)),
                    "Content-Range": f"bytes 0-{len(payload) - 1}/{len(payload)}",
                },
            )
        return httpx.Response(200, content=b"slow")

    transport = httpx.MockTransport(handler)
    resolved = ResolvedAudioStream(
        resolved_id="abc12345678",
        url=f"{_LOCAL_AUDIO_URI}?id=2",
        mime_type="audio/mp4",
        telemetry=build_telemetry(
            quality_profile="source_original",
            processing_mode="stream_only",
            source=AudioStreamMetrics(codec="aac", container="m4a", bitrate_kbps=128),
            saved_file=None,
        ),
        duration_ms=10_000,
        headers={"User-Agent": "TestAgent/1.0"},
    )

    async def fake_resolver(_rejected: ResolvedAudioStream | None) -> ResolvedAudioStream:
        return resolved

    async def _run() -> None:
        with patch.object(stream_proxy, "validate_stream_url", side_effect=lambda u: u):
            st_get, hdrs_get, it_get, _ = await open_proxied_audio_stream(
                fake_resolver,
                range_header=None,
                method="GET",
                client_factory=lambda: httpx.AsyncClient(transport=transport),
            )
            assert st_get == 200
            assert "Content-Range" not in hdrs_get
            assert hdrs_get.get("Content-Length") == str(len(payload))
            assert it_get is not None
            body = b"".join([ch async for ch in it_get])
            assert body == payload

            st_head, _, it_head, _ = await open_proxied_audio_stream(
                fake_resolver,
                range_header=None,
                method="HEAD",
                client_factory=lambda: httpx.AsyncClient(transport=transport),
            )
            assert st_head == 200
            assert it_head is None

        assert seen == [("GET", "bytes=0-"), ("HEAD", None)]

    asyncio.run(_run())


def test_open_proxied_audio_stream_keeps_206_when_upstream_caps_synthetic_range() -> None:
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            206,
            content=b"01234",
            headers={
                "Accept-Ranges": "bytes",
                "Content-Type": "audio/mp4",
                "Content-Length": "5",
                "Content-Range": "bytes 0-4/10",
            },
        )

    transport = httpx.MockTransport(handler)
    resolved = ResolvedAudioStream(
        resolved_id="cap12345678",
        url=f"{_LOCAL_AUDIO_URI}?id=3",
        mime_type="audio/mp4",
        telemetry=build_telemetry(
            quality_profile="source_original",
            processing_mode="stream_only",
            source=AudioStreamMetrics(codec="aac", container="m4a", bitrate_kbps=128),
            saved_file=None,
        ),
        duration_ms=10_000,
        headers={"User-Agent": "TestAgent/1.0"},
    )

    async def fake_resolver(_rejected: ResolvedAudioStream | None) -> ResolvedAudioStream:
        return resolved

    async def _run() -> None:
        with patch.object(stream_proxy, "validate_stream_url", side_effect=lambda u: u):
            status, headers, it, _ = await open_proxied_audio_stream(
                fake_resolver,
                range_header=None,
                method="GET",
                client_factory=lambda: httpx.AsyncClient(transport=transport),
            )
            assert status == 206
            assert headers.get("Content-Range") == "bytes 0-4/10"
            if it is not None:
                await it.aclose()

    asyncio.run(_run())


def test_ytdlp_extraction_uses_node_runtime_and_ios_music_fallback(monkeypatch) -> None:
    import sys
    from types import SimpleNamespace
    import pytest

    calls: list[dict] = []

    class FakeYoutubeDL:
        def __init__(self, opts):
            calls.append(dict(opts))

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            pass

        def extract_info(self, _url, download=False):
            if "extractor_args" not in calls[-1]:
                raise RuntimeError("ERROR: Sign in to confirm you're not a bot")
            return {
                "id": "vid00000001",
                "duration": 120,
                "formats": [
                    {
                        "format_id": "140",
                        "ext": "m4a",
                        "acodec": "mp4a.40.2",
                        "vcodec": "none",
                        "abr": 128,
                        "url": "https://cdn.example.com/audio.m4a",
                    }
                ],
            }

    monkeypatch.setitem(sys.modules, "yt_dlp", SimpleNamespace(YoutubeDL=FakeYoutubeDL))
    monkeypatch.setattr(stream_proxy.shutil, "which", lambda name: "C:/node.exe" if name == "node" else None)

    resolved = stream_proxy.resolve_public_youtube_audio_stream("vid00000001", prefer_aac=True)
    assert resolved.url == "https://cdn.example.com/audio.m4a"
    assert len(calls) == 2
    assert calls[0].get("js_runtimes") == {"node": {}}
    assert calls[1].get("extractor_args") == {"youtube": {"player_client": ["ios_music"]}}

    # Also verify rate-limit classification when both default and fallback fail with 429
    class FakeRateLimitYDL:
        def __init__(self, _opts):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            pass

        def extract_info(self, _url, download=False):
            raise RuntimeError("HTTP Error 429: Too Many Requests")

    monkeypatch.setitem(sys.modules, "yt_dlp", SimpleNamespace(YoutubeDL=FakeRateLimitYDL))
    with pytest.raises(stream_proxy.StreamUnavailableError, match="stream_rate_limited"):
        stream_proxy.resolve_public_youtube_audio_stream("vid00000001", prefer_aac=True)


def test_open_proxied_audio_stream_translates_suffix_range_and_forwards_validators() -> None:
    seen: list[tuple[str | None, str | None]] = []
    payload = b"0123456789ABCDEF"

    def handler(request: httpx.Request) -> httpx.Response:
        rng = request.headers.get("range")
        seen.append((rng, request.headers.get("if-range")))
        if rng == "bytes=0-1":
            return httpx.Response(
                206,
                content=payload[:2],
                headers={
                    "Accept-Ranges": "bytes",
                    "Content-Type": "audio/mp4",
                    "Content-Length": "2",
                    "Content-Range": f"bytes 0-1/{len(payload)}",
                    "ETag": '"etag-v1"',
                    "Last-Modified": "Sat, 09 May 2026 21:19:49 GMT",
                },
            )
        if rng == "bytes=12-15":
            return httpx.Response(
                206,
                content=payload[12:16],
                headers={
                    "Accept-Ranges": "bytes",
                    "Content-Type": "audio/mp4",
                    "Content-Length": "4",
                    "Content-Range": f"bytes 12-15/{len(payload)}",
                    "ETag": '"etag-v1"',
                    "Last-Modified": "Sat, 09 May 2026 21:19:49 GMT",
                },
            )
        return httpx.Response(416)

    transport = httpx.MockTransport(handler)
    resolved = ResolvedAudioStream(
        resolved_id="suf12345678",
        url=f"{_LOCAL_AUDIO_URI}?id=suffix",
        mime_type="audio/mp4",
        telemetry=build_telemetry(
            quality_profile="source_original",
            processing_mode="stream_only",
            source=AudioStreamMetrics(codec="aac", container="m4a", bitrate_kbps=128),
            saved_file=None,
        ),
        duration_ms=10_000,
        headers={"User-Agent": "TestAgent/1.0"},
    )

    async def fake_resolver(_rejected: ResolvedAudioStream | None) -> ResolvedAudioStream:
        return resolved

    async def _run() -> None:
        with patch.object(stream_proxy, "validate_stream_url", side_effect=lambda u: u):
            status, headers, it, _ = await open_proxied_audio_stream(
                fake_resolver,
                range_header="bytes=-4",
                if_range_header='"etag-v1"',
                method="GET",
                client_factory=lambda: httpx.AsyncClient(transport=transport),
            )
            assert status == 206
            assert headers.get("Content-Range") == "bytes 12-15/16"
            assert headers.get("ETag") == '"etag-v1"'
            assert headers.get("Last-Modified") == "Sat, 09 May 2026 21:19:49 GMT"
            assert it is not None
            body = b"".join([ch async for ch in it])
            assert body == b"CDEF"
        assert seen == [("bytes=0-1", None), ("bytes=12-15", '"etag-v1"')]

    asyncio.run(_run())


def test_select_best_audio_format_prefers_non_drc_on_zero_filesize_tie() -> None:
    formats = [
        {"format_id": "140-drc", "url": "https://example.com/drc.m4a", "acodec": "mp4a.40.2", "vcodec": "none", "abr": 128.0, "filesize": 0},
        {"format_id": "140", "url": "https://example.com/std.m4a", "acodec": "mp4a.40.2", "vcodec": "none", "abr": 128.0, "filesize": 0},
    ]
    chosen = stream_proxy._select_best_audio_format(formats, prefer_aac=True)
    assert chosen is not None
    assert chosen["format_id"] == "140"


def test_classify_ytdlp_error_avoids_id_429_false_positive() -> None:
    assert stream_proxy._classify_ytdlp_error(RuntimeError("Video abc429xyz unavailable"), "stream_unavailable") == "stream_unavailable"
    assert stream_proxy._classify_ytdlp_error(RuntimeError("HTTP Error 429: Too Many Requests"), "stream_unavailable") == "stream_rate_limited"
    assert stream_proxy._classify_ytdlp_error(RuntimeError("Sign in to confirm you're not a bot"), "stream_unavailable") == "stream_bot_check"


def test_extract_youtube_info_preserves_js_runtimes_on_fallback_opts() -> None:
    import types
    import sys

    seen_opts: list[dict] = []

    class FakeYDL:
        def __init__(self, opts: dict) -> None:
            seen_opts.append(opts)

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def extract_info(self, _url: str, download: bool = False):
            assert download is False
            if len(seen_opts) == 1:
                raise RuntimeError("primary failed")
            return {
                "id": "vid12345678",
                "formats": [
                    {"format_id": "140", "url": "https://example.com/a.m4a", "acodec": "mp4a.40.2", "vcodec": "none", "abr": 128.0}
                ],
            }

    fake_mod = types.SimpleNamespace(YoutubeDL=FakeYDL)
    with patch.dict(sys.modules, {"yt_dlp": fake_mod}), patch.object(
        stream_proxy, "_detect_ytdlp_js_runtimes", return_value={"node": {}}
    ):
        info, best = stream_proxy._extract_youtube_info_in_memory(
            "vid12345678",
            format_selector=lambda fmts: stream_proxy._select_best_audio_format(fmts, prefer_aac=True),
            error_code="stream_unavailable",
        )
    assert info["id"] == "vid12345678"
    assert best["format_id"] == "140"
    assert len(seen_opts) == 2
    assert seen_opts[0].get("js_runtimes") == {"node": {}}
    assert seen_opts[1].get("js_runtimes") == {"node": {}}
    assert seen_opts[1].get("extractor_args") == {"youtube": {"player_client": ["ios_music"]}}


def test_extract_youtube_info_breaks_immediately_on_rate_limit() -> None:
    import types
    import sys

    calls = 0

    class FakeYDL:
        def __init__(self, _opts: dict) -> None:
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_args):
            return False

        def extract_info(self, _url: str, download: bool = False):
            nonlocal calls
            calls += 1
            raise RuntimeError("HTTP Error 429: Too Many Requests")

    fake_mod = types.SimpleNamespace(YoutubeDL=FakeYDL)
    with patch.dict(sys.modules, {"yt_dlp": fake_mod}), patch.object(
        stream_proxy, "_detect_ytdlp_js_runtimes", return_value={}
    ):
        with pytest.raises(StreamUnavailableError) as exc_info:
            stream_proxy._extract_youtube_info_in_memory(
                "vid12345678",
                format_selector=lambda _fmts: None,
                error_code="stream_unavailable",
            )
    assert str(exc_info.value) == "stream_rate_limited"
    assert calls == 1


def test_prime_patched_mp4_prefix_does_not_cache_empty_on_truncated_read() -> None:
    target = "https://example.com/trunc-moov.m4a"
    stream_proxy._PATCHED_MP4_PREFIX_CACHE.pop(target, None)
    truncated_mp4 = b"\x00\x00\x00\x18ftypM4A \x00\x00\x00\x00M4A mp42" + b"\x00\x00\x10\x00moov"

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            206,
            content=truncated_mp4,
            headers={
                "Content-Type": "audio/mp4",
                "Content-Length": str(len(truncated_mp4)),
                "Content-Range": f"bytes 0-{len(truncated_mp4)-1}/100000",
            },
        )

    transport = httpx.MockTransport(handler)

    async def _run() -> None:
        res = await stream_proxy._prime_patched_mp4_prefix(
            lambda: httpx.AsyncClient(transport=transport),
            target,
            {},
            total_size=100000,
        )
        assert res is None
        assert target not in stream_proxy._PATCHED_MP4_PREFIX_CACHE

    asyncio.run(_run())


def test_suffix_range_edge_cases_probe_200_error_zero_and_if_range() -> None:
    payload = b"0123456789ABCDEF"
    resolved = ResolvedAudioStream(
        resolved_id="sufedges123",
        url=f"{_LOCAL_AUDIO_URI}?id=sufedges",
        mime_type="audio/mp4",
        telemetry=build_telemetry(
            quality_profile="source_original",
            processing_mode="stream_only",
            source=AudioStreamMetrics(codec="aac", container="m4a", bitrate_kbps=128),
            saved_file=None,
        ),
        duration_ms=10_000,
        headers={},
    )

    async def fake_resolver(_rejected: ResolvedAudioStream | None) -> ResolvedAudioStream:
        return resolved

    async def _run() -> None:
        with patch.object(stream_proxy, "validate_stream_url", side_effect=lambda u: u):
            # 1) bytes=-0 returns 416 when total size is known
            t_zero = httpx.MockTransport(
                lambda _req: httpx.Response(
                    206,
                    content=b"01",
                    headers={"Content-Range": f"bytes 0-1/{len(payload)}", "Content-Length": "2"},
                )
            )
            status, headers, it, _ = await open_proxied_audio_stream(
                fake_resolver,
                range_header="bytes=-0",
                client_factory=lambda: httpx.AsyncClient(transport=t_zero),
            )
            assert status == 416
            assert headers.get("Content-Range") == f"bytes */{len(payload)}"
            assert it is None

            # 2) Probe returning 200 with Content-Length still resolves suffix range
            seen_200: list[str | None] = []

            def h_200(req: httpx.Request) -> httpx.Response:
                rng = req.headers.get("range")
                seen_200.append(rng)
                if rng == "bytes=0-1":
                    return httpx.Response(200, content=payload, headers={"Content-Length": str(len(payload))})
                return httpx.Response(
                    206,
                    content=payload[-4:],
                    headers={"Content-Range": f"bytes 12-15/{len(payload)}", "Content-Length": "4"},
                )

            status, headers, it, _ = await open_proxied_audio_stream(
                fake_resolver,
                range_header="bytes=-4",
                client_factory=lambda: httpx.AsyncClient(transport=httpx.MockTransport(h_200)),
            )
            assert status == 206
            assert it is not None
            assert b"".join([c async for c in it]) == b"CDEF"
            assert seen_200 == ["bytes=0-1", "bytes=12-15"]

            # 3) Probe returning 403 propagates stream_upstream_forbidden instead of faking 416
            t_403 = httpx.MockTransport(lambda _req: httpx.Response(403, content=b"denied"))
            with pytest.raises(StreamUnavailableError) as exc_info:
                await open_proxied_audio_stream(
                    fake_resolver,
                    range_header="bytes=-4",
                    client_factory=lambda: httpx.AsyncClient(transport=t_403),
                )
            assert str(exc_info.value) == "stream_upstream_status_403"

    asyncio.run(_run())
