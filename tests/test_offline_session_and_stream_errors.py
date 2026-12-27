"""Regression tests for ephemeral session logging, offline stream classification, and DASH MP4 remux."""

from __future__ import annotations

import logging
import struct
from pathlib import Path

import pytest

from src.core.session_log import (
    EphemeralSessionLogHandler,
    redact_sensitive_text,
)
from src.server.music_sources.mp4_remux import has_fragmented_dash_moov
from src.server.music_sources.stream_proxy import _classify_ytdlp_error


def test_session_log_redacts_secrets_and_prunes_24h(tmp_path: Path):
    now = [1000.0]
    log_path = tmp_path / "session_server.log"
    handler = EphemeralSessionLogHandler(
        log_path,
        max_bytes=16_384,
        ttl_seconds=24 * 60 * 60,
        clock=lambda: now[0],
    )
    try:
        r1 = logging.LogRecord(
            name="test",
            level=logging.INFO,
            pathname=__file__,
            lineno=1,
            msg="GET /api/music/media/catalog/secret_binding_123?token=abc999 Bearer supersecret",
            args=(),
            exc_info=None,
        )
        handler.emit(r1)
        content = log_path.read_text(encoding="utf-8")
        assert "secret_binding_123" not in content
        assert "abc999" not in content
        assert "supersecret" not in content
        assert "[redacted]" in content

        # Advance past 24 hours and emit a fresh record
        now[0] += 24 * 60 * 60 + 60.0
        r2 = logging.LogRecord(
            name="test",
            level=logging.INFO,
            pathname=__file__,
            lineno=2,
            msg="fresh entry after 24h",
            args=(),
            exc_info=None,
        )
        handler.emit(r2)
        updated = log_path.read_text(encoding="utf-8")
        assert "media/catalog" not in updated
        assert "fresh entry after 24h" in updated
    finally:
        handler.close()

    # Session log must be deleted when closed
    assert not log_path.exists()


def test_redact_sensitive_text():
    sample = "X-ImageX-Token: xyz123 /api/music/media/catalog/bind_id?sig=aaa"
    redacted = redact_sensitive_text(sample)
    assert "xyz123" not in redacted
    assert "bind_id" not in redacted
    assert "aaa" not in redacted


@pytest.mark.parametrize(
    "message",
    [
        "ERROR: [Errno 11001] getaddrinfo failed",
        "socket.gaierror: Temporary failure in name resolution",
        "Network is unreachable",
        "Connection refused",
        "WinError 10051: A socket operation was attempted to an unreachable network",
        "<urlopen error timed out>",
    ],
)
def test_classify_ytdlp_error_detects_network_offline(message: str):
    assert _classify_ytdlp_error(RuntimeError(message), "stream_audio_unavailable") == "stream_network_offline"


def test_classify_ytdlp_error_preserves_rate_limit_and_bot_check():
    assert _classify_ytdlp_error(RuntimeError("HTTP Error 429: Too Many Requests"), "stream_audio_unavailable") == "stream_rate_limited"
    assert _classify_ytdlp_error(RuntimeError("Sign in to confirm you're not a bot"), "stream_audio_unavailable") == "stream_bot_check"


def _box(btype: bytes, payload: bytes) -> bytes:
    return struct.pack(">I4s", 8 + len(payload), btype) + payload


def _large_box(btype: bytes, payload: bytes) -> bytes:
    return struct.pack(">I4sQ", 1, btype, 16 + len(payload)) + payload


def test_has_fragmented_dash_moov_supports_64bit_box_and_rejects_non_empty_stts():
    ftyp = _box(b"ftyp", b"isom\x00\x00\x02\x00isommp41")
    hdlr = _box(b"hdlr", b"\x00" * 8 + b"soun" + b"\x00" * 12)
    empty_stts = _box(b"stts", struct.pack(">II", 0, 0))
    non_empty_stts = _box(b"stts", struct.pack(">III", 0, 1, 1024))

    moov_ok_payload = (
        _box(b"mvex", b"")
        + _box(b"trak", _box(b"mdia", hdlr + _box(b"minf", _box(b"stbl", empty_stts))))
    )
    assert has_fragmented_dash_moov(ftyp + _large_box(b"moov", moov_ok_payload)) is True

    moov_non_empty_payload = (
        _box(b"mvex", b"")
        + _box(b"trak", _box(b"mdia", hdlr + _box(b"minf", _box(b"stbl", non_empty_stts))))
    )
    assert has_fragmented_dash_moov(ftyp + _box(b"moov", moov_non_empty_payload)) is False


def test_music_router_maps_stream_network_offline_to_503_with_negative_cache():
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from src.server.music_router import create_music_router
    from src.server.music_sources.stream_proxy import StreamUnavailableError

    calls = 0

    def failing_resolver(item_id: str, **_kwargs):
        nonlocal calls
        calls += 1
        raise StreamUnavailableError("stream_network_offline")

    app = FastAPI()
    import tempfile
    with tempfile.TemporaryDirectory() as td:
        router = create_music_router(
            Path(td),
            None,
            lambda: False,
            stream_resolver=failing_resolver,
        )
        app.include_router(router)
        client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 51000))
        # /telemetry is cache-only (INV-026): returns 204 on miss without invoking resolver
        t_miss = client.get("/api/music/stream/dQw4w9WgXcQ/telemetry")
        assert t_miss.status_code == 204
        assert calls == 0

        r1 = client.get("/api/music/stream/dQw4w9WgXcQ")
        r2 = client.get("/api/music/stream/dQw4w9WgXcQ")
        assert r1.status_code == 503
        assert r1.json()["detail"] == "stream_network_offline"
        assert r1.headers.get("X-ImageX-Stream-Error") == "stream_network_offline"
        assert r2.status_code == 503
        assert r2.headers.get("X-ImageX-Stream-Error") == "stream_network_offline"
        assert calls == 1  # second request served from negative cache


def test_classify_ytdlp_error_covers_all_youtube_failure_modes():
    import pytest
    from src.server.music_sources.stream_proxy import _classify_ytdlp_error

    cases = [
        ("HTTP Error 429: Too Many Requests", "stream_rate_limited"),
        ("Sign in to confirm your age. This video may be inappropriate for some users.", "stream_age_restricted"),
        ("Video is age-restricted and only available on YouTube", "stream_age_restricted"),
        ("The uploader has not made this video available in your country", "stream_geo_blocked"),
        ("This video contains content from X, who has blocked it in your country", "stream_geo_blocked"),
        ("Private video. Sign in if you've been granted access", "stream_private_or_members"),
        ("Join this channel to get access to members-only content", "stream_private_or_members"),
        ("This video is DRM protected", "stream_premium_or_drm"),
        ("This video requires payment to watch", "stream_premium_or_drm"),
        ("Music Premium members only", "stream_premium_or_drm"),
        ("Premieres in 4 hours", "stream_not_ready"),
        ("This live event will begin in a few moments", "stream_not_ready"),
        ("Video unavailable", "stream_track_unavailable"),
        ("This video has been removed for violating YouTube's Terms of Service", "stream_track_unavailable"),
        ("This video is no longer available due to a copyright claim", "stream_track_unavailable"),
        ("Sign in to confirm you're not a bot", "stream_bot_check"),
        ("Temporary failure in name resolution", "stream_network_offline"),
    ]
    for message, expected in cases:
        assert _classify_ytdlp_error(RuntimeError(message), "stream_audio_unavailable") == expected, message


def test_music_router_maps_all_stream_errors_with_header_on_get_and_head():
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    import tempfile

    from src.server.music_router import create_music_router
    from src.server.music_sources.stream_proxy import StreamUnavailableError

    matrix = [
        ("stream_bot_check", 503),
        ("stream_geo_blocked", 451),
        ("stream_age_restricted", 403),
        ("stream_private_or_members", 403),
        ("stream_premium_or_drm", 403),
        ("stream_track_unavailable", 404),
        ("stream_not_ready", 409),
        ("stream_rate_limited", 429),
        ("stream_upstream_failed", 502),
    ]

    for err_code, expected_status in matrix:
        def failing_resolver(item_id: str, _code=err_code, **_kwargs):
            raise StreamUnavailableError(_code)

        app = FastAPI()
        with tempfile.TemporaryDirectory() as td:
            router = create_music_router(
                Path(td),
                None,
                lambda: False,
                stream_resolver=failing_resolver,
            )
            app.include_router(router)
            client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 51000))
            r_get = client.get("/api/music/stream/dQw4w9WgXcQ")
            r_head = client.head("/api/music/stream/dQw4w9WgXcQ")
            assert r_get.status_code == expected_status, (err_code, r_get.status_code)
            assert r_get.json()["detail"] == err_code
            assert r_get.headers.get("X-ImageX-Stream-Error") == err_code
            assert r_head.status_code == expected_status, (err_code, r_head.status_code)
            assert r_head.headers.get("X-ImageX-Stream-Error") == err_code
