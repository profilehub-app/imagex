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
        r1 = client.get("/api/music/stream/dQw4w9WgXcQ/telemetry")
        r2 = client.get("/api/music/stream/dQw4w9WgXcQ/telemetry")
        assert r1.status_code == 503
        assert r1.json()["detail"] == "stream_network_offline"
        assert r2.status_code == 503
        assert calls == 1  # second request served from negative cache
