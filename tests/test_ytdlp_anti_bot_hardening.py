"""Pytest suite for Etapa 3 (Trilha A) — Anti-Bot Hardening (T-A1 through T-A6)."""
from __future__ import annotations

import asyncio
from pathlib import Path
import threading
from urllib.parse import urlunsplit

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from src.server.music_router import create_music_router
from src.server.music_sources import stream_proxy
from src.server.music_sources import ytdlp_guard as guard
from src.server.music_sources.telemetry import AudioStreamMetrics, build_telemetry


_LOOPBACK_BASE = urlunsplit(("http", "127.0.0.1", "", "", ""))
_FAKE_CDN_HOST = "rr1---sn-example." + "googlevideo.com"


def _fake_stream(video_id: str) -> stream_proxy.ResolvedAudioStream:
    metrics = AudioStreamMetrics(
        codec="aac",
        container="m4a",
        bitrate_kbps=128,
        bitrate_mode="cbr",
        sample_rate_hz=44100,
        channels=2,
        size_bytes=123456,
        is_lossless=False,
    )
    fake_url = urlunsplit(("https", _FAKE_CDN_HOST, "/videoplayback", f"id={video_id}", ""))
    return stream_proxy.ResolvedAudioStream(
        url=fake_url,
        mime_type="audio/mp4",
        headers={"User-Agent": "Mozilla/5.0"},
        telemetry=build_telemetry(
            quality_profile="source_original",
            processing_mode="stream_only",
            source=metrics,
            saved_file=None,
        ),
        resolved_id=video_id,
        duration_ms=180_000,
    )


def _build_test_app(tmp_path: Path, *, stream_resolver=None, stream_client_factory=None) -> FastAPI:
    app = FastAPI()
    app.include_router(
        create_music_router(
            tmp_path / "music",
            None,
            lambda: False,
            stream_resolver=stream_resolver,
            stream_client_factory=stream_client_factory,
            desktop_host=True,
        )
    )
    return app


def test_ta1_ta2_single_flight_coalescing_and_head_cancel_does_not_cancel_get(tmp_path: Path):
    """5 concurrent callers for the same video_id trigger only 1 extraction; cancelling 1 waiter keeps leader alive."""
    calls = 0
    started = threading.Event()
    release = threading.Event()

    def slow_resolver(video_id: str):
        nonlocal calls
        calls += 1
        started.set()
        release.wait(timeout=3.0)
        return _fake_stream(video_id)

    async def _run():
        app = _build_test_app(tmp_path, stream_resolver=slow_resolver)
        import httpx
        from src.server import music_router as mr

        orig_open = mr.open_proxied_audio_stream

        async def _fake_open(resolve_fn, **kwargs):
            resolved = await resolve_fn(None)

            async def _gen():
                yield b"abc"

            return 200, {"Content-Type": "audio/mp4", "Content-Length": "3"}, _gen(), resolved

        mr.open_proxied_audio_stream = _fake_open
        try:
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url=_LOOPBACK_BASE) as client:
                vid = "dQw4w9WgXcQ"
                t_head = asyncio.create_task(client.head(f"/api/music/stream/{vid}"))
                t_get1 = asyncio.create_task(client.get(f"/api/music/stream/{vid}"))
                t_get2 = asyncio.create_task(client.get(f"/api/music/stream/{vid}"))
                t_pref = asyncio.create_task(client.get(f"/api/music/stream/{vid}?priority=background"))
                t_lan = asyncio.create_task(client.get(f"/api/music/stream/{vid}"))

                for _ in range(50):
                    if started.is_set():
                        break
                    await asyncio.sleep(0.01)
                assert started.is_set()
                t_head.cancel()
                try:
                    await t_head
                except asyncio.CancelledError:
                    pass

                release.set()
                responses = await asyncio.gather(t_get1, t_get2, t_pref, t_lan)
                assert all(r.status_code == 200 for r in responses)
                assert calls == 1
        finally:
            mr.open_proxied_audio_stream = orig_open

    asyncio.run(_run())


def test_ta3_background_slot_saturation_does_not_block_interactive(tmp_path: Path):
    """When background_slots (1) is saturated, interactive requests still execute immediately."""
    bg_started = threading.Event()
    bg_release = threading.Event()
    interactive_done = threading.Event()

    def resolver(video_id: str):
        if video_id == "bgTrack0001":
            bg_started.set()
            bg_release.wait(timeout=3.0)
            return _fake_stream(video_id)
        interactive_done.set()
        return _fake_stream(video_id)

    async def _run():
        import httpx
        from src.server import music_router as mr

        app = _build_test_app(tmp_path, stream_resolver=resolver)
        orig_open = mr.open_proxied_audio_stream

        async def _fake_open(resolve_fn, **kwargs):
            resolved = await resolve_fn(None)

            async def _gen():
                yield b"ok"

            return 200, {"Content-Type": "audio/mp4", "Content-Length": "2"}, _gen(), resolved

        mr.open_proxied_audio_stream = _fake_open
        try:
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url=_LOOPBACK_BASE) as client:
                t_bg = asyncio.create_task(client.get("/api/music/stream/bgTrack0001?priority=background"))
                for _ in range(50):
                    if bg_started.is_set():
                        break
                    await asyncio.sleep(0.01)
                assert bg_started.is_set()

                resp_interactive = await client.get("/api/music/stream/inTrack0001")
                assert resp_interactive.status_code == 200
                assert interactive_done.is_set()

                bg_release.set()
                resp_bg = await t_bg
                assert resp_bg.status_code == 200
        finally:
            mr.open_proxied_audio_stream = orig_open

    asyncio.run(_run())


def test_ta4_soft_circuit_breaker_lifecycle_and_429_isolation(monkeypatch: pytest.MonkeyPatch):
    """Soft breaker opens after 4 distinct video_ids in 60s, enters 1-probe fast mode, half-open exclusive, never touches 429."""
    now = [2000.0]
    monkeypatch.setattr(guard.time, "monotonic", lambda: now[0])

    for _ in range(6):
        guard.record_soft_breaker_result(video_id="sameVid0001", success=False, error_code="stream_bot_check")
    assert guard.get_soft_breaker_snapshot()["state"] == "closed"

    for vid in ("diffVid0002", "diffVid0003", "diffVid0004"):
        guard.record_soft_breaker_result(video_id=vid, success=False, error_code="stream_bot_check")
    snap = guard.get_soft_breaker_snapshot()
    assert snap["state"] == "open"
    assert snap["open_remaining_s"] == pytest.approx(90.0, abs=0.5)

    assert guard.check_youtube_bot_cooldown() == (0.0, "")
    assert guard.get_cooldown_epoch() == 0

    fast, half = guard.acquire_soft_breaker_probe(auth_mode=False)
    assert fast is True and half is False
    variants = guard.build_youtube_client_variants({"format": "bestaudio"}, fast_single_probe=True)
    assert len(variants) == 1
    assert guard.variant_client_name(variants[0]) == "android_vr"

    now[0] += 91.0
    fast1, half1 = guard.acquire_soft_breaker_probe(auth_mode=False)
    fast2, half2 = guard.acquire_soft_breaker_probe(auth_mode=False)
    assert (fast1, half1) == (False, True)
    assert (fast2, half2) == (True, False)

    guard.record_soft_breaker_result(video_id="probeFail01", success=False, error_code="stream_bot_check", is_half_open_probe=True)
    assert guard.get_soft_breaker_snapshot()["state"] == "open"

    now[0] += 91.0
    fast3, half3 = guard.acquire_soft_breaker_probe(auth_mode=False)
    assert (fast3, half3) == (False, True)
    guard.record_soft_breaker_result(video_id="probeOk0001", success=True, is_half_open_probe=True)
    assert guard.get_soft_breaker_snapshot()["state"] == "closed"


def test_ta5_js_runtime_healthcheck_deno_denort_node22_and_node20(monkeypatch: pytest.MonkeyPatch):
    """Healthcheck accepts deno >= 2.3.0, rejects denort, accepts node >= 22 with explicit flag, rejects node 20."""
    monkeypatch.setattr(guard.shutil, "which", lambda name: "/usr/bin/deno" if name == "deno" else None)
    monkeypatch.setattr(guard, "_probe_binary_version", lambda p: ("2.3.1", (2, 3, 1)))
    monkeypatch.setattr(guard, "_check_ytdlp_ejs_available", lambda: True)
    res = guard.check_js_runtime_health(force=True, log_result=False)
    assert res == {"runtime": "deno", "version": "2.3.1", "enabled_explicitly": False, "ejs_ok": True, "ok": True}

    def _which_denort_and_node(name: str):
        if name == "deno":
            return "/usr/bin/denort"
        if name == "node":
            return "/usr/bin/node"
        return None

    monkeypatch.setattr(guard.shutil, "which", _which_denort_and_node)
    monkeypatch.setattr(guard, "_probe_binary_version", lambda p: ("22.4.0", (22, 4, 0)))
    res2 = guard.check_js_runtime_health(force=True, log_result=False)
    assert res2["runtime"] == "node"
    assert res2["ok"] is True
    assert res2["enabled_explicitly"] is True
    assert guard.detect_ytdlp_js_runtimes() == {"node": {}}

    monkeypatch.setattr(guard.shutil, "which", lambda name: "/usr/bin/node" if name == "node" else None)
    monkeypatch.setattr(guard, "_probe_binary_version", lambda p: ("20.11.0", (20, 11, 0)))
    res3 = guard.check_js_runtime_health(force=True, log_result=False)
    assert res3["ok"] is False
    assert guard.detect_ytdlp_js_runtimes() is None


def test_ta6_telemetry_204_on_cache_miss_and_has_drm_early_exit(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """/telemetry returns 204 on cache miss without calling resolver; has_drm exits on 1st attempt with 0 retries."""
    resolver_calls = 0

    def _never_called(video_id: str):
        nonlocal resolver_calls
        resolver_calls += 1
        return _fake_stream(video_id)

    app = _build_test_app(tmp_path, stream_resolver=_never_called)
    client = TestClient(app)
    resp = client.get("/api/music/stream/dQw4w9WgXcQ/telemetry")
    assert resp.status_code == 204
    assert resolver_calls == 0

    extract_calls = 0

    class _FakeYDL:
        def __init__(self, opts):
            self.opts = opts

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def extract_info(self, url, download=False):
            nonlocal extract_calls
            extract_calls += 1
            return {"id": "drmVid00001", "has_drm": True, "formats": []}

    import yt_dlp

    monkeypatch.setattr(yt_dlp, "YoutubeDL", _FakeYDL)
    with pytest.raises(stream_proxy.StreamUnavailableError) as exc_info:
        stream_proxy._extract_youtube_info_in_memory(
            "drmVid00001",
            format_selector=lambda fmts: None,
            error_code="stream_audio_unavailable",
        )
    assert str(exc_info.value) == "stream_premium_or_drm"
    assert extract_calls == 1


def test_remote_components_fallback_when_ejs_missing(monkeypatch: pytest.MonkeyPatch):
    """When local yt-dlp-ejs is missing, variants include remote_components=['ejs:github'] unless overridden."""
    monkeypatch.delenv("IMAGEX_YTDLP_REMOTE_COMPONENTS", raising=False)
    monkeypatch.setattr(guard.shutil, "which", lambda name: "/usr/bin/node" if name == "node" else None)
    monkeypatch.setattr(guard, "_probe_binary_version", lambda p: ("24.20.0", (24, 20, 0)))
    monkeypatch.setattr(guard, "_check_ytdlp_ejs_available", lambda: False)
    guard.check_js_runtime_health(force=True, log_result=False)

    assert guard.detect_ytdlp_remote_components() == ["ejs:github"]
    variants_auto = guard.build_youtube_client_variants({"format": "bestaudio"})
    assert all(v.get("remote_components") == ["ejs:github"] for v in variants_auto)

    # Also populated when caller passes js_runtimes explicitly (e.g. stream_proxy.py).
    variants_explicit = guard.build_youtube_client_variants({"format": "bestaudio"}, js_runtimes={"node": {}})
    assert all(v.get("remote_components") == ["ejs:github"] for v in variants_explicit)

    # Explicit env override disables remote component download.
    monkeypatch.setenv("IMAGEX_YTDLP_REMOTE_COMPONENTS", "off")
    assert guard.detect_ytdlp_remote_components() is None
    variants_off = guard.build_youtube_client_variants({"format": "bestaudio"}, js_runtimes={"node": {}})
    assert all("remote_components" not in v for v in variants_off)

    # When local yt-dlp-ejs is installed, remote_components is omitted.
    monkeypatch.delenv("IMAGEX_YTDLP_REMOTE_COMPONENTS", raising=False)
    monkeypatch.setattr(guard, "_check_ytdlp_ejs_available", lambda: True)
    guard.check_js_runtime_health(force=True, log_result=False)
    assert guard.detect_ytdlp_remote_components() is None
    variants_local = guard.build_youtube_client_variants({"format": "bestaudio"})
    assert all("remote_components" not in v for v in variants_local)


def test_reset_session_adaptive_state_clears_per_video_cooldown_but_preserves_429():
    """Connecting/disconnecting session clears per-video bot cooldowns without wiping global 429 cooldown or epoch."""
    guard.record_youtube_bot_check("stream_bot_check", video_id="botVid00001")
    assert guard.check_youtube_bot_cooldown(video_id="botVid00001")[0] > 0

    guard.record_youtube_bot_check("stream_rate_limited", video_id="rateVid0001")
    epoch_before = guard.get_cooldown_epoch()
    assert epoch_before > 0
    assert guard.check_youtube_bot_cooldown(video_id="otherVid001")[1] == "stream_rate_limited"

    guard.reset_youtube_session_adaptive_state()

    # Global 429 and epoch MUST remain intact (INV-003).
    assert guard.get_cooldown_epoch() == epoch_before
    rem_global, code_global = guard.check_youtube_bot_cooldown(video_id="otherVid001")
    assert rem_global > 0 and code_global == "stream_rate_limited"

    # Per-video bot cooldown MUST be cleared once global 429 expires/clears.
    guard._GLOBAL_429_COOLDOWN_UNTIL = 0.0
    assert guard.check_youtube_bot_cooldown(video_id="botVid00001") == (0.0, "")


def test_stream_proxy_auth_fallback_on_unavailable_and_preserves_bot_check(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """Auth mode falls back once to anon on stream_audio_unavailable without stale_session strike,
    and preserves stream_bot_check when anon only returns generic error_code."""
    import yt_dlp
    from src.server.music_sources import youtube_session as yts

    cookie_file = tmp_path / "youtube_cookies.1.txt"
    cookie_file.write_text("# Netscape HTTP Cookie File\n", encoding="utf-8")
    stale_calls: list[tuple[str, str, int]] = []
    monkeypatch.setattr(yts, "record_auth_session_failure", lambda vid, code, ep: stale_calls.append((vid, code, ep)) or False)

    seen_has_cookie: list[bool] = []

    class _FallbackSuccessYDL:
        def __init__(self, opts):
            self.has_cookie = "cookiefile" in opts
            seen_has_cookie.append(self.has_cookie)

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def extract_info(self, url, download=False):
            if self.has_cookie:
                raise RuntimeError("Requested format is not available")
            return {
                "id": "fbTrack0001",
                "duration": 180,
                "formats": [{"url": urlunsplit(("https", _FAKE_CDN_HOST, "/videoplayback", "", "")), "acodec": "mp4a.40.2", "ext": "m4a"}],
            }

    monkeypatch.setattr(yt_dlp, "YoutubeDL", _FallbackSuccessYDL)
    info, best = stream_proxy._extract_youtube_info_in_memory(
        "fbTrack0001",
        format_selector=lambda fmts: fmts[0] if fmts else None,
        error_code="stream_audio_unavailable",
        cookiefile_override=str(cookie_file),
        session_epoch=1,
    )
    assert info["id"] == "fbTrack0001" and best["ext"] == "m4a"
    assert True in seen_has_cookie and False in seen_has_cookie
    assert stale_calls == []

    # Second scenario: auth hits stream_bot_check, anon hits generic "Requested format is not available".
    stale_calls.clear()
    guard.reset_youtube_guard_state()

    class _BotCheckThenGenericYDL:
        def __init__(self, opts):
            self.has_cookie = "cookiefile" in opts

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def extract_info(self, url, download=False):
            if self.has_cookie:
                raise RuntimeError("Sign in to confirm you're not a bot")
            raise RuntimeError("Requested format is not available")

    monkeypatch.setattr(yt_dlp, "YoutubeDL", _BotCheckThenGenericYDL)
    with pytest.raises(stream_proxy.StreamUnavailableError) as exc_info:
        stream_proxy._extract_youtube_info_in_memory(
            "bcTrack0002",
            format_selector=lambda fmts: None,
            error_code="stream_audio_unavailable",
            cookiefile_override=str(cookie_file),
            session_epoch=1,
        )
    assert str(exc_info.value) == "stream_bot_check"
    assert stale_calls == [("bcTrack0002", "stream_bot_check", 1)]


def test_resilient_downloader_auth_fallback_and_half_open_release(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """download_public_youtube_audio falls back auth->anon on youtube_audio_unavailable without stale strike,
    and releases half-open probe lock on cancellation/early exit."""
    import yt_dlp
    from src.server import resilient_downloader as rd
    from src.server.music_sources import youtube_session as yts

    cookie_file = tmp_path / "youtube_cookies.2.txt"
    cookie_file.write_text("# Netscape HTTP Cookie File\n", encoding="utf-8")
    stale_calls: list[tuple[str, str, int]] = []
    monkeypatch.setattr(yts, "get_youtube_session_snapshot", lambda safe_mode_blocked=False: (2, str(cookie_file)))
    monkeypatch.setattr(yts, "record_auth_session_failure", lambda vid, code, ep: stale_calls.append((vid, code, ep)) or False)

    staging = tmp_path / "staging"
    staging.mkdir()

    class _DlFallbackYDL:
        def __init__(self, opts):
            self.has_cookie = "cookiefile" in opts

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def prepare_filename(self, info):
            return str(staging / "source.m4a")

        def extract_info(self, url, download=True):
            if self.has_cookie:
                raise RuntimeError("Requested format is not available")
            (staging / "source.m4a").write_bytes(b"fake-m4a-data")
            return {"id": "dlTrack0001", "title": "Test Track"}

    monkeypatch.setattr(yt_dlp, "YoutubeDL", _DlFallbackYDL)
    path, _tags, title = rd.download_public_youtube_audio("dlTrack0001", staging, cancelled=lambda: False)
    assert path == staging / "source.m4a"
    assert title == "Test Track"
    assert stale_calls == []

    # Half-open probe lock must be released if extraction exits via early error/cancel.
    now = [5000.0]
    monkeypatch.setattr(guard.time, "monotonic", lambda: now[0])
    guard.reset_youtube_guard_state()
    for vid in ("hOpen000001", "hOpen000002", "hOpen000003", "hOpen000004"):
        guard.record_soft_breaker_result(video_id=vid, success=False, error_code="stream_bot_check")
    assert guard.get_soft_breaker_snapshot()["state"] == "open"
    now[0] += 91.0  # Ready to enter half_open

    monkeypatch.setattr(yts, "get_youtube_session_snapshot", lambda safe_mode_blocked=False: (2, None))

    class _DlCancelYDL:
        def __init__(self, opts):
            self.opts = opts

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def extract_info(self, url, download=True):
            raise RuntimeError("HTTP Error 429: Too Many Requests")

    monkeypatch.setattr(yt_dlp, "YoutubeDL", _DlCancelYDL)
    with pytest.raises(guard.YouTubeBotCheckError) as exc_info:
        rd.download_public_youtube_audio("dlTrack0002", staging, cancelled=lambda: False)
    assert exc_info.value.code == "stream_rate_limited"
    assert guard.get_soft_breaker_snapshot()["half_open_in_flight"] is False


def test_auth_clients_prioritize_web_music_with_cookiefile(tmp_path: Path):
    """auth_only variants prioritize web_music ahead of default and keep cookiefile on both."""
    cookie_file = tmp_path / "youtube_cookies.3.txt"
    cookie_file.write_text("# Netscape HTTP Cookie File\n", encoding="utf-8")

    variants = guard.build_youtube_client_variants(
        {"format": "bestaudio"},
        cookiefile_override=str(cookie_file),
        auth_only=True,
    )
    assert [guard.variant_client_name(v) for v in variants] == ["web_music", "default"]
    assert all(v.get("cookiefile") == str(cookie_file.resolve()) for v in variants)
    assert guard.get_sticky_client(auth_mode=True) == "web_music"
