"""Hardening tests for Plano Mestre v5 (offline MP4 fast-path, leases, Windows guards, Range/If-Range, Safe Mode, CORS)."""
from __future__ import annotations

import asyncio
import os
import time
from datetime import datetime, timezone
from email.utils import formatdate
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient

from src.server import timeline_video_save as tvs
from src.server import video_session_cache as vsc
from src.server.content_safety_service import SafeModeBlockedError


def _make_safety(enabled: bool = False):
    return SimpleNamespace(
        is_enabled=lambda: enabled,
        get_revision=lambda: 1,
        assert_url_allowed=lambda url, **kw: (
            (_ for _ in ()).throw(SafeModeBlockedError("safe_mode", "blocked"))
            if enabled and "blocked" in (url or "").lower()
            else None
        ),
        is_url_rescued_by_safe_override=lambda url: False,
        classify_url=lambda url, **kw: SimpleNamespace(
            is_nsfw=enabled and (
                "blocked" in (url or "").lower()
                or "nsfw" in (kw.get("title") or "").lower()
            )
        ),
        classify_video=lambda entry: SimpleNamespace(is_nsfw=False),
    )


def _make_app(safety_enabled: bool = False):
    safety = _make_safety(safety_enabled)

    async def _default_resolve(_vid, _page):
        return {"stream_url": "https://cdn.example.com/hls/master.m3u8", "duration_seconds": 60}

    saver = tvs.TimelineVideoSaver(
        service=SimpleNamespace(metadata_file="unused.json", base_dir="unused", _meta_lock=None),
        resolve=_default_resolve,
        sanitize_folder=lambda s, default="": s or default,
        folder_db=Path(":memory:"),
    )
    app = FastAPI()

    @app.exception_handler(SafeModeBlockedError)
    async def _safe_mode_handler(_req, exc: SafeModeBlockedError):
        return JSONResponse(status_code=403, content={"detail": exc.reason})

    app.include_router(tvs.timeline_video_router(saver))
    return app, saver, safety


@pytest.fixture()
def isolated_cache(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    cache_dir = tmp_path / "offline_mp4_v5_cache"
    cache_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv(tvs.OFFLINE_MP4_CACHE_ENV_DIR, str(cache_dir))
    monkeypatch.setenv(tvs.OFFLINE_MP4_CACHE_ENV_TTL, "7200")
    monkeypatch.setenv(tvs.OFFLINE_MP4_CACHE_ENV_MAX_BYTES, str(50 * 1024 * 1024))
    monkeypatch.setenv(tvs.OFFLINE_MP4_CACHE_ENV_MAX_FILES, "24")
    with tvs._offline_lease_lock:
        tvs._offline_key_leases.clear()
        tvs._offline_key_lease_sigs.clear()
    with tvs._OFFLINE_PROGRESS_LOCK:
        tvs._OFFLINE_PROGRESS.clear()
    return cache_dir


def test_cache_hit_skips_remote_hls_fetch_and_ffprobe(isolated_cache: Path, monkeypatch: pytest.MonkeyPatch):
    src = "https://cdn.example.com/hls/master.m3u8"
    ref = "https://example.com/watch/fastpath"
    key = tvs.offline_mp4_cache_key(src, ref)
    final_path = isolated_cache / f"{key}.mp4"
    payload = b"0123456789abcdef" * 32
    final_path.write_bytes(payload)

    fetch_calls = 0
    probe_calls = 0

    def fail_fetch(*args, **kwargs):
        nonlocal fetch_calls
        fetch_calls += 1
        raise AssertionError("remote HLS fetch must NOT happen on cache hit")

    def fail_probe(*args, **kwargs):
        nonlocal probe_calls
        probe_calls += 1
        raise AssertionError("ffprobe must NOT happen on fast-path cache hit")

    monkeypatch.setattr(tvs, "_fetch_text_sync", fail_fetch)
    monkeypatch.setattr(tvs, "probe_media_duration", fail_probe)
    monkeypatch.setattr(tvs.shutil, "which", lambda name: f"/usr/bin/{name}" if name in ("ffmpeg", "ffprobe") else None)

    app, _saver, safety = _make_app()
    monkeypatch.setattr(tvs, "get_content_safety_service", lambda: safety)
    client = TestClient(app)

    # First hit without expected_duration -> 0 remote fetch, 0 ffprobe, grants lease
    r1 = client.get(
        "/api/profile-hub/timeline/offline-mp4",
        params={"url": src, "referer": ref},
        headers={"Range": "bytes=0-15"},
    )
    assert r1.status_code == 206
    assert r1.content == payload[:16]
    assert fetch_calls == 0
    assert probe_calls == 0
    assert tvs._has_active_offline_lease(key)

    # Subsequent Range chunks WITH expected_duration >= 20 also skip fetch & ffprobe thanks to active lease
    for start in range(16, 80, 16):
        r = client.get(
            "/api/profile-hub/timeline/offline-mp4",
            params={"url": src, "referer": ref, "expected_duration": 600},
            headers={"Range": f"bytes={start}-{start + 15}"},
        )
        assert r.status_code == 206
        assert r.content == payload[start : start + 16]

    assert fetch_calls == 0
    assert probe_calls == 0


def test_sliding_lease_protects_against_ttl_and_lru_and_renews_on_get_head(
    isolated_cache: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    src = "https://cdn.example.com/hls/leased.m3u8"
    ref = "https://example.com/watch/leased"
    key_leased = tvs.offline_mp4_cache_key(src, ref)
    key_other = "b" * 64
    f_leased = isolated_cache / f"{key_leased}.mp4"
    f_other = isolated_cache / f"{key_other}.mp4"
    f_leased.write_bytes(b"L" * 200)
    f_other.write_bytes(b"O" * 200)

    now = time.time()
    # Both files expired by TTL and f_leased has older atime
    os.utime(f_leased, (now - 10_000, now - 10_000))
    os.utime(f_other, (now - 9_000, now - 9_000))

    d1 = tvs._grant_offline_lease(key_leased, duration_seconds=60.0)
    assert tvs._has_active_offline_lease(key_leased)

    tvs._cleanup_offline_mp4_cache(
        isolated_cache,
        now=now,
        ttl_seconds=3600,
        max_bytes=200,
        max_files=1,
    )
    assert f_leased.exists(), "leased file must survive TTL & LRU eviction"
    assert not f_other.exists(), "unleased expired file must be evicted"

    # HEAD and GET must serve leased expired-mtime file and renew its lease to ~45 min
    app, _saver, safety = _make_app()
    monkeypatch.setattr(tvs, "get_content_safety_service", lambda: safety)
    monkeypatch.setattr(tvs, "_fetch_text_sync", lambda *a, **kw: (_ for _ in ()).throw(AssertionError("no fetch")))
    client = TestClient(app)

    r_head = client.head("/api/profile-hub/timeline/offline-mp4", params={"url": src, "referer": ref})
    assert r_head.status_code == 200
    assert tvs._offline_key_leases[key_leased] > d1 + 1000.0

    r_get = client.get("/api/profile-hub/timeline/offline-mp4", params={"url": src, "referer": ref})
    assert r_get.status_code == 200
    assert r_get.content == b"L" * 200


def test_if_range_matches_strong_weak_quoted_and_naive_utc_date():
    etag = '"abc123-ff-99"'
    ts = float(int(datetime(2026, 5, 10, 12, 0, 0, tzinfo=timezone.utc).timestamp()))

    # Strong / quoted ETag
    assert tvs._if_range_matches(etag, etag, ts) is True
    assert tvs._if_range_matches('"other-etag"', etag, ts) is False
    # Weak ETag always fails strong comparison
    assert tvs._if_range_matches(f"W/{etag}", etag, ts) is False
    # Standard GMT HTTP-date
    assert tvs._if_range_matches(formatdate(ts, usegmt=True), etag, ts) is True
    assert tvs._if_range_matches(formatdate(ts - 60, usegmt=True), etag, ts) is False
    # Naive HTTP-date (no timezone token) treated as UTC, not local timezone
    assert tvs._if_range_matches("Sun, 10 May 2026 12:00:00", etag, ts) is True
    assert tvs._if_range_matches("Sun, 10 May 2026 11:59:59", etag, ts) is False


def test_progress_safe_mode_and_disk_fallback_after_ttl(isolated_cache: Path, monkeypatch: pytest.MonkeyPatch):
    app, _saver, safety = _make_app(safety_enabled=True)
    monkeypatch.setattr(tvs, "get_content_safety_service", lambda: safety)
    client = TestClient(app)

    # Safe Mode enforced on video_url, mux_audio_url, and referer
    assert client.get(
        "/api/profile-hub/timeline/offline-mp4/progress",
        params={"url": "https://cdn.example.com/blocked/v.m3u8"},
    ).status_code == 403
    assert client.get(
        "/api/profile-hub/timeline/offline-mp4/progress",
        params={"url": "https://cdn.example.com/ok/v.mp4?_mux_audio=https%3A%2F%2Fcdn.example.com%2Fblocked%2Fa.m4a"},
    ).status_code == 403
    assert client.get(
        "/api/profile-hub/timeline/offline-mp4/progress",
        params={"url": "https://cdn.example.com/ok/v.m3u8", "referer": "https://example.com/blocked/page"},
    ).status_code == 403

    # Simulate _OFFLINE_PROGRESS entry expired (>5 min) while final_path exists on disk
    src = "https://cdn.example.com/ok/ready_after_ttl.m3u8"
    ref = "https://example.com/ok/watch"
    key = tvs.offline_mp4_cache_key(src, ref)
    final_path = isolated_cache / f"{key}.mp4"
    final_path.write_bytes(b"Z" * 1024)
    with tvs._OFFLINE_PROGRESS_LOCK:
        tvs._OFFLINE_PROGRESS[key] = {
            "status": "ready",
            "percent": 100,
            "stage": "ready",
            "elapsed_seconds": 1.0,
            "expected_duration": None,
            "current_seconds": 0.0,
            "detail": "Ready",
            "_started_mono": time.monotonic() - 400.0,
            "_updated_mono": time.monotonic() - 400.0,
        }

    r_prog = client.get("/api/profile-hub/timeline/offline-mp4/progress", params={"url": src, "referer": ref})
    assert r_prog.status_code == 200
    body = r_prog.json()
    assert body["status"] == "ready"
    assert body["percent"] == 100
    assert body["size_bytes"] == 1024
    assert key not in tvs._OFFLINE_PROGRESS  # Expired in-memory entry pruned cleanly


def test_select_playable_format_auto_prefers_1080p_h264_over_4k_av1():
    info = {
        "duration": 120,
        "formats": [
            {
                "format_id": "4k_av1",
                "url": "https://cdn.example.com/4k_av1.mp4",
                "ext": "mp4",
                "width": 3840,
                "height": 2160,
                "vcodec": "av01.0.12M.08",
                "acodec": "mp4a.40.2",
                "tbr": 15000,
            },
            {
                "format_id": "1080p_h264",
                "url": "https://cdn.example.com/1080p_h264.mp4",
                "ext": "mp4",
                "width": 1920,
                "height": 1080,
                "vcodec": "avc1.640028",
                "acodec": "mp4a.40.2",
                "tbr": 4500,
            },
        ],
    }
    picked = tvs.select_playable_format(info, quality_mode="auto")
    assert picked["height"] == 1080
    assert picked["stream_url"] == "https://cdn.example.com/1080p_h264.mp4"


def test_ffmpeg_2_input_map_ytdlp_socket_timeout_resolve_nocache_and_safe_replace(isolated_cache: Path, monkeypatch: pytest.MonkeyPatch):
    out_p = isolated_cache / "tmp.part"
    attempts = tvs._build_offline_ffmpeg_attempts(
        "ffmpeg",
        "https://cdn.example.com/video.mp4",
        "https://cdn.example.com/audio.m4a",
        "https://example.com/watch",
        out_p,
    )
    assert len(attempts) == 2
    for cmd in attempts:
        assert "-map" in cmd
        map_pairs = [(cmd[i], cmd[i + 1]) for i in range(len(cmd) - 1) if cmd[i] == "-map"]
        assert ("-map", "0:v:0") in map_pairs
        assert ("-map", "1:a:0") in map_pairs

    yt_cmd = tvs._build_ytdlp_hls_fallback_cmd(
        "yt-dlp",
        "/usr/bin/ffmpeg",
        "https://cdn.example.com/master.m3u8",
        out_p,
    )
    assert "--socket-timeout" in yt_cmd
    idx = yt_cmd.index("--socket-timeout")
    assert yt_cmd[idx + 1] == "20"

    # resolve_offline adds &nocache=1 on /api/proxy-video-stream URLs
    _app, saver, safety = _make_app()
    monkeypatch.setattr(tvs, "get_content_safety_service", lambda: safety)
    direct = asyncio.run(saver.resolve_offline(tvs.TimelineOfflineVideoInput(
        profile_url="https://example.com/u/a",
        profile_name="A",
        video_url="https://example.com/watch/1",
        video_id="1",
        stream_url="https://cdn.example.com/file.mp4",
    )))
    assert direct["proxy_url"].startswith("/api/proxy-video-stream?")
    assert "&nocache=1" in direct["proxy_url"]

    # _safe_replace_mp4 tolerates PermissionError when final_path already holds a valid file
    part_f = isolated_cache / "k.part"
    final_f = isolated_cache / "k.mp4"
    part_f.write_bytes(b"new_bytes")
    final_f.write_bytes(b"existing_bytes")
    monkeypatch.setattr(tvs.os, "replace", lambda *_a: (_ for _ in ()).throw(PermissionError("WinError 32")))
    res = tvs._safe_replace_mp4(part_f, final_f, "k")
    assert res == final_f
    assert final_f.read_bytes() == b"existing_bytes"


def test_cancel_offline_prepare_tasks_nsfw_only_and_web_push(isolated_cache: Path, monkeypatch: pytest.MonkeyPatch):
    nsfw_src = "https://cdn.example.com/blocked/video.m3u8"
    sfw_src = "https://cdn.example.com/safe/video.m3u8"
    ref = "https://example.com/watch"
    safety = _make_safety(enabled=True)
    monkeypatch.setattr(tvs, "get_content_safety_service", lambda: safety)

    nsfw_key = tvs.offline_mp4_cache_key(nsfw_src, ref)
    sfw_key = tvs.offline_mp4_cache_key(sfw_src, ref)
    tvs._set_offline_progress(nsfw_key, status="running", stage="remuxing", percent=10, urls=(nsfw_src, ref), is_nsfw=True)
    tvs._set_offline_progress(sfw_key, status="running", stage="remuxing", percent=10, urls=(sfw_src, ref), is_nsfw=False)
    tvs._grant_offline_lease(nsfw_key)
    tvs._grant_offline_lease(sfw_key)

    tvs.cancel_offline_prepare_tasks(nsfw_only=True)
    assert nsfw_key not in tvs._OFFLINE_PROGRESS
    assert not tvs._has_active_offline_lease(nsfw_key)
    assert sfw_key in tvs._OFFLINE_PROGRESS
    assert tvs._has_active_offline_lease(sfw_key)

    # Web Push triggered with channel="web_push" (never "all") when notify_on_ready=True
    dispatched: list[tuple[dict, str]] = []

    class _FakeNotifSvc:
        def get_config(self):
            return {"language": "en-US"}

        async def dispatch_to_channels(self, item, channel="all", **_kw):
            dispatched.append((dict(item), channel))
            return {"webPushSent": 1}

    import src.server.notifications_service as notif_mod
    monkeypatch.setattr(notif_mod, "get_notifications_service", lambda: _FakeNotifSvc())

    class _FakeProc:
        returncode = 0

        async def communicate(self):
            return b"", b""

        def kill(self):
            pass

        async def wait(self):
            return 0

    async def fake_exec(*cmd, **kwargs):
        out_path = Path(cmd[-1])
        out_path.write_bytes(b"MP4DATA")
        return _FakeProc()

    monkeypatch.setattr(tvs.asyncio, "create_subprocess_exec", fake_exec)
    monkeypatch.setattr(tvs, "_fetch_text_sync", lambda *a, **kw: None)
    monkeypatch.setattr(tvs.shutil, "which", lambda name: "/usr/bin/ffmpeg" if name == "ffmpeg" else None)
    app, _saver, _s = _make_app(safety_enabled=False)
    monkeypatch.setattr(tvs, "get_content_safety_service", lambda: _make_safety(enabled=False))

    async def _run():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            r = await client.post(
                "/api/profile-hub/timeline/offline-mp4/prepare",
                json={
                    "url": sfw_src,
                    "referer": ref,
                    "notify_on_ready": True,
                    "title": "My Sample Video",
                },
            )
            assert r.status_code == 200
            for _ in range(30):
                rp = await client.get("/api/profile-hub/timeline/offline-mp4/progress", params={"url": sfw_src, "referer": ref})
                if rp.json()["status"] == "ready":
                    break
                await asyncio.sleep(0.02)
            await asyncio.sleep(0.05)

    asyncio.run(_run())
    assert len(dispatched) == 1
    item, channel = dispatched[0]
    assert channel == "web_push"
    assert item["offlineReady"] is True
    assert item["tag"] == f"offline-ready-{sfw_key[:12]}"
    assert item["isNsfw"] is False


def test_video_session_cache_if_range_and_proxy_nocache(monkeypatch: pytest.MonkeyPatch):
    entry = vsc.VideoCacheEntry(
        status_code=206,
        content_type="video/mp4",
        content_range="bytes 0-9/100",
        accept_ranges="bytes",
        body_bytes=b"0123456789",
        etag='"v1"',
        last_modified="Sun, 10 May 2026 12:00:00 GMT",
    )
    assert vsc.entry_matches_if_range(entry, '"v1"') is True
    assert vsc.entry_matches_if_range(entry, '"v2"') is False
    assert vsc.entry_matches_if_range(entry, 'W/"v1"') is False
    assert vsc.entry_matches_if_range(entry, "Sun, 10 May 2026 12:00:00") is True
    assert vsc.entry_matches_if_range(entry, "Sun, 10 May 2026 11:59:59") is False

    import src.server.server as srv

    safety = _make_safety(enabled=True)
    monkeypatch.setattr(srv, "get_content_safety_service", lambda: safety)
    monkeypatch.setattr(vsc, "get_content_safety_service", lambda: safety)
    vsc.clear_video_session_cache()

    client = TestClient(srv.app, raise_server_exceptions=False)

    # Safe Mode blocks mux_audio_url on /api/proxy-video-stream
    r_mux_blk = client.get(
        "/api/proxy-video-stream",
        params={"url": "https://cdn.example.com/ok/v.mp4?_mux_audio=https%3A%2F%2Fcdn.example.com%2Fblocked%2Fa.m4a"},
    )
    assert r_mux_blk.status_code == 403

    # Seed VideoSessionCache with ETag "v1"
    test_url = "https://cdn.example.com/safe/clip.mp4"
    vsc.put_cached_video_chunk(
        test_url,
        "bytes=0-9",
        status_code=206,
        content_type="video/mp4",
        content_range="bytes 0-9/100",
        accept_ranges="bytes",
        body_bytes=b"0123456789",
        etag='"v1"',
        last_modified="Sun, 10 May 2026 12:00:00 GMT",
    )

    # Matching If-Range -> cache HIT
    r_hit = client.get(
        "/api/proxy-video-stream",
        params={"url": test_url},
        headers={"Range": "bytes=0-9", "If-Range": '"v1"'},
    )
    assert r_hit.status_code == 206
    assert r_hit.headers.get("x-imagex-video-cache") == "HIT"
    assert r_hit.content == b"0123456789"
    assert "ETag" in r_hit.headers.get("access-control-expose-headers", "")
    assert "Last-Modified" in r_hit.headers.get("access-control-expose-headers", "")

    # Mismatched If-Range -> bypasses cache and calls upstream with If-Range + Accept-Encoding: identity
    seen_upstream_headers: list[dict[str, str]] = []

    class _FakeUpstreamResp:
        status_code = 200
        headers = {"content-type": "video/mp4", "content-length": "4", "etag": '"v2"'}
        url = test_url

        async def aiter_bytes(self, chunk_size=65536):
            yield b"NEW!"

        async def aclose(self):
            pass

    class _FakeClient:
        def build_request(self, method, url, headers=None):
            seen_upstream_headers.append(dict(headers or {}))
            return SimpleNamespace(method=method, url=url, headers=headers)

        async def send(self, req, stream=True):
            return _FakeUpstreamResp()

        async def aclose(self):
            pass

    monkeypatch.setattr(srv, "get_video_proxy_client", lambda: _FakeClient())

    r_miss = client.get(
        "/api/proxy-video-stream",
        params={"url": test_url},
        headers={"Range": "bytes=0-9", "If-Range": '"v2"'},
    )
    assert r_miss.status_code == 200
    assert r_miss.headers.get("x-imagex-video-cache") == "MISS"
    assert r_miss.content == b"NEW!"
    assert seen_upstream_headers[-1].get("If-Range") == '"v2"'
    assert seen_upstream_headers[-1].get("Accept-Encoding") == "identity"

    # nocache=1 bypasses both read and write and reports BYPASS
    r_bypass = client.get(
        "/api/proxy-video-stream",
        params={"url": test_url, "nocache": 1},
        headers={"Range": "bytes=0-9"},
    )
    assert r_bypass.status_code == 200
    assert r_bypass.headers.get("x-imagex-video-cache") == "BYPASS"
    vsc.clear_video_session_cache()
