"""Comprehensive tests for cached offline-mp4 endpoint, HTTP Range, single-flight, LRU/TTL, and all sources."""
from __future__ import annotations

import asyncio
import os
import time
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import quote

import httpx
import pytest
from fastapi import FastAPI
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient

from src.server import timeline_video_save as tvs
from src.server.content_safety_service import SafeModeBlockedError


def _make_payload(size: int = 256) -> bytes:
    """Deterministic binary payload for byte-exact range assertions."""
    return bytes(i % 256 for i in range(size))


def _make_app(safety_enabled: bool = False, headers_fn=None, resolve_fn=None):
    safety = SimpleNamespace(
        is_enabled=lambda: safety_enabled,
        assert_url_allowed=lambda url, **kw: (
            (_ for _ in ()).throw(SafeModeBlockedError("safe_mode", "blocked"))
            if safety_enabled and "blocked" in (url or "").lower()
            else None
        ),
        classify_url=lambda url, **kw: SimpleNamespace(
            is_nsfw=safety_enabled and "blocked" in (url or "").lower()
        ),
        classify_video=lambda entry: SimpleNamespace(is_nsfw=False),
    )

    async def _default_resolve(_vid, _page):
        return {"stream_url": "https://cdn.example.com/hls/master.m3u8", "duration_seconds": 30}

    saver = tvs.TimelineVideoSaver(
        service=SimpleNamespace(metadata_file="unused.json", base_dir="unused", _meta_lock=None),
        resolve=resolve_fn or _default_resolve,
        sanitize_folder=lambda s, default="": s or default,
        folder_db=Path(":memory:"),
        headers_fn=headers_fn,
    )
    app = FastAPI()

    @app.exception_handler(SafeModeBlockedError)
    async def _safe_mode_handler(_req, exc: SafeModeBlockedError):
        return JSONResponse(status_code=403, content={"detail": exc.reason})

    app.include_router(tvs.timeline_video_router(saver))
    return app, saver, safety


class _FakeProc:
    def __init__(self, returncode: int = 0, stderr: bytes = b"", delay: float = 0.0, write_fn=None):
        self.returncode = returncode
        self._stderr = stderr
        self._delay = delay
        self._write_fn = write_fn

    async def communicate(self):
        if self._delay > 0:
            await asyncio.sleep(self._delay)
        if self._write_fn is not None:
            self._write_fn()
        return b"", self._stderr

    def kill(self):
        self.returncode = -9

    async def wait(self):
        return self.returncode


@pytest.fixture()
def isolated_cache(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    cache_dir = tmp_path / "offline_mp4_cache"
    monkeypatch.setenv(tvs.OFFLINE_MP4_CACHE_ENV_DIR, str(cache_dir))
    monkeypatch.setenv(tvs.OFFLINE_MP4_CACHE_ENV_TTL, "7200")
    monkeypatch.setenv(tvs.OFFLINE_MP4_CACHE_ENV_MAX_BYTES, str(50 * 1024 * 1024))
    monkeypatch.setenv(tvs.OFFLINE_MP4_CACHE_ENV_MAX_FILES, "24")
    monkeypatch.setattr(tvs.shutil, "which", lambda name: "/usr/bin/ffmpeg" if name == "ffmpeg" else None)
    return cache_dir


def test_range_206_416_etag_if_range_head_and_cors(isolated_cache: Path, monkeypatch: pytest.MonkeyPatch):
    payload = _make_payload(256)
    recorded_cmds: list[list[str]] = []

    async def fake_exec(*cmd, **kwargs):
        cmd_list = list(cmd)
        recorded_cmds.append(cmd_list)
        out_path = Path(cmd_list[-1])
        assert out_path.name.endswith(".part")
        return _FakeProc(0, write_fn=lambda: out_path.write_bytes(payload))

    monkeypatch.setattr(tvs.asyncio, "create_subprocess_exec", fake_exec)
    app, _saver, safety = _make_app()
    monkeypatch.setattr(tvs, "get_content_safety_service", lambda: safety)
    client = TestClient(app)

    src = "https://cdn.example.com/hls/master.m3u8"
    ref = "https://example.com/watch/1"

    # Full GET populates cache
    r_full = client.get("/api/profile-hub/timeline/offline-mp4", params={"url": src, "referer": ref})
    assert r_full.status_code == 200
    assert r_full.content == payload
    assert r_full.headers["accept-ranges"] == "bytes"
    assert r_full.headers["cache-control"] == "no-store"
    assert r_full.headers["content-length"] == str(len(payload))
    assert r_full.headers["access-control-allow-origin"] == "*"
    expose = r_full.headers["access-control-expose-headers"]
    for h in ("Content-Range", "Accept-Ranges", "Content-Length", "ETag", "X-ImageX-Estimated-Size", "X-ImageX-Offline-Remux"):
        assert h in expose
    assert r_full.headers["x-imagex-offline-remux"] == "mp4"
    assert r_full.headers["x-imagex-estimated-size"] == str(len(payload))
    etag = r_full.headers["etag"]
    assert etag.startswith('"') and etag.endswith('"')

    # Bounded range bytes=0-9
    r_part = client.get(
        "/api/profile-hub/timeline/offline-mp4",
        params={"url": src, "referer": ref},
        headers={"Range": "bytes=0-9"},
    )
    assert r_part.status_code == 206
    assert r_part.content == payload[0:10]
    assert r_part.headers["content-range"] == "bytes 0-9/256"
    assert r_part.headers["content-length"] == "10"

    # Open range bytes=10-
    r_open = client.get(
        "/api/profile-hub/timeline/offline-mp4",
        params={"url": src, "referer": ref},
        headers={"Range": "bytes=10-"},
    )
    assert r_open.status_code == 206
    assert r_open.content == payload[10:]
    assert r_open.headers["content-range"] == "bytes 10-255/256"
    assert r_open.headers["content-length"] == str(len(payload) - 10)

    # Suffix range bytes=-10
    r_suffix = client.get(
        "/api/profile-hub/timeline/offline-mp4",
        params={"url": src, "referer": ref},
        headers={"Range": "bytes=-10"},
    )
    assert r_suffix.status_code == 206
    assert r_suffix.content == payload[-10:]
    assert r_suffix.headers["content-range"] == "bytes 246-255/256"
    assert r_suffix.headers["content-length"] == "10"

    # Suffix larger than file returns entire file as 206
    r_big_suffix = client.get(
        "/api/profile-hub/timeline/offline-mp4",
        params={"url": src, "referer": ref},
        headers={"Range": "bytes=-9999"},
    )
    assert r_big_suffix.status_code == 206
    assert r_big_suffix.content == payload
    assert r_big_suffix.headers["content-range"] == "bytes 0-255/256"

    # Out-of-bounds ranges return 416 with bytes */total
    for bad_range in ("bytes=256-", "bytes=300-400", "bytes=20-10", "bytes=-0"):
        r_416 = client.get(
            "/api/profile-hub/timeline/offline-mp4",
            params={"url": src, "referer": ref},
            headers={"Range": bad_range},
        )
        assert r_416.status_code == 416, bad_range
        assert r_416.headers["content-range"] == "bytes */256", bad_range
        assert r_416.content == b""

    # If-Range matching ETag -> 206
    r_ir_match = client.get(
        "/api/profile-hub/timeline/offline-mp4",
        params={"url": src, "referer": ref},
        headers={"Range": "bytes=5-14", "If-Range": etag},
    )
    assert r_ir_match.status_code == 206
    assert r_ir_match.content == payload[5:15]

    # If-Range mismatch -> 200 full body without Content-Range
    r_ir_miss = client.get(
        "/api/profile-hub/timeline/offline-mp4",
        params={"url": src, "referer": ref},
        headers={"Range": "bytes=5-14", "If-Range": '"stale-etag-value"'},
    )
    assert r_ir_miss.status_code == 200
    assert r_ir_miss.content == payload
    assert "content-range" not in r_ir_miss.headers

    # Weak ETag If-Range fails strong comparison -> 200
    r_ir_weak = client.get(
        "/api/profile-hub/timeline/offline-mp4",
        params={"url": src, "referer": ref},
        headers={"Range": "bytes=5-14", "If-Range": f"W/{etag}"},
    )
    assert r_ir_weak.status_code == 200
    assert r_ir_weak.content == payload

    # HEAD requests (200, 206, 416) return headers without body
    r_head = client.head("/api/profile-hub/timeline/offline-mp4", params={"url": src, "referer": ref})
    assert r_head.status_code == 200
    assert r_head.content == b""
    assert r_head.headers["content-length"] == "256"
    assert r_head.headers["etag"] == etag
    assert r_head.headers["accept-ranges"] == "bytes"

    r_head_206 = client.head(
        "/api/profile-hub/timeline/offline-mp4",
        params={"url": src, "referer": ref},
        headers={"Range": "bytes=10-19"},
    )
    assert r_head_206.status_code == 206
    assert r_head_206.content == b""
    assert r_head_206.headers["content-range"] == "bytes 10-19/256"
    assert r_head_206.headers["content-length"] == "10"

    r_head_416 = client.head(
        "/api/profile-hub/timeline/offline-mp4",
        params={"url": src, "referer": ref},
        headers={"Range": "bytes=999-"},
    )
    assert r_head_416.status_code == 416
    assert r_head_416.headers["content-range"] == "bytes */256"

    # All requests reused the single cached file -> ffmpeg invoked exactly once
    assert len(recorded_cmds) == 1
    assert not list(isolated_cache.glob("*.part"))


def test_single_flight_deduplicates_concurrent_requests(isolated_cache: Path, monkeypatch: pytest.MonkeyPatch):
    payload = _make_payload(512)
    calls = 0

    async def fake_exec(*cmd, **kwargs):
        nonlocal calls
        calls += 1
        out_path = Path(cmd[-1])
        return _FakeProc(0, delay=0.12, write_fn=lambda: out_path.write_bytes(payload))

    monkeypatch.setattr(tvs.asyncio, "create_subprocess_exec", fake_exec)
    app, _saver, safety = _make_app()
    monkeypatch.setattr(tvs, "get_content_safety_service", lambda: safety)

    async def _run():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            reqs = [
                client.get(
                    "/api/profile-hub/timeline/offline-mp4",
                    params={"url": "https://cdn.example.com/hls/concurrent.m3u8", "referer": "https://example.com/v"},
                )
                for _ in range(5)
            ]
            reqs.append(
                client.get(
                    "/api/profile-hub/timeline/offline-mp4",
                    params={"url": "https://cdn.example.com/hls/concurrent.m3u8", "referer": "https://example.com/v"},
                    headers={"Range": "bytes=100-149"},
                )
            )
            return await asyncio.gather(*reqs)

    responses = asyncio.run(_run())
    assert calls == 1
    for r in responses[:5]:
        assert r.status_code == 200
        assert r.content == payload
    assert responses[5].status_code == 206
    assert responses[5].content == payload[100:150]


def test_atomic_part_failure_leaves_no_corrupt_mp4_and_replaces_empty_file(
    isolated_cache: Path, monkeypatch: pytest.MonkeyPatch
):
    isolated_cache.mkdir(parents=True, exist_ok=True)
    src = "https://cdn.example.com/hls/fail.m3u8"
    ref = "https://example.com/watch/fail"
    key = tvs.offline_mp4_cache_key(src, ref)
    final_path = isolated_cache / f"{key}.mp4"

    # Failing ffmpeg must clean up .part and never create final .mp4
    async def fail_exec(*cmd, **kwargs):
        out_path = Path(cmd[-1])
        return _FakeProc(1, stderr=b"boom", write_fn=lambda: out_path.write_bytes(b"corrupt"))

    monkeypatch.setattr(tvs.asyncio, "create_subprocess_exec", fail_exec)
    app, _saver, safety = _make_app()
    monkeypatch.setattr(tvs, "get_content_safety_service", lambda: safety)
    client = TestClient(app)

    r_fail = client.get("/api/profile-hub/timeline/offline-mp4", params={"url": src, "referer": ref})
    assert r_fail.status_code == 502
    assert not final_path.exists()
    assert not list(isolated_cache.glob("*.part"))

    # A 0-byte final .mp4 must be treated as a cache miss and rebuilt
    final_path.write_bytes(b"")
    good_payload = _make_payload(128)

    async def ok_exec(*cmd, **kwargs):
        out_path = Path(cmd[-1])
        return _FakeProc(0, write_fn=lambda: out_path.write_bytes(good_payload))

    monkeypatch.setattr(tvs.asyncio, "create_subprocess_exec", ok_exec)
    r_ok = client.get("/api/profile-hub/timeline/offline-mp4", params={"url": src, "referer": ref})
    assert r_ok.status_code == 200
    assert r_ok.content == good_payload


def test_ttl_and_lru_eviction_and_pinned_protection(isolated_cache: Path):
    isolated_cache.mkdir(parents=True, exist_ok=True)
    now = time.time()

    f_expired = isolated_cache / ("a" * 64 + ".mp4")
    f_oldest = isolated_cache / ("b" * 64 + ".mp4")
    f_pinned = isolated_cache / ("c" * 64 + ".mp4")
    f_newest = isolated_cache / ("d" * 64 + ".mp4")
    stale_part = isolated_cache / ("e" * 64 + ".1234.part")
    fresh_part = isolated_cache / ("f" * 64 + ".5678.part")

    for p, content in (
        (f_expired, b"x" * 100),
        (f_oldest, b"x" * 100),
        (f_pinned, b"x" * 100),
        (f_newest, b"x" * 100),
        (stale_part, b"p" * 10),
        (fresh_part, b"p" * 10),
    ):
        p.write_bytes(content)

    # Set timestamps explicitly: f_expired beyond TTL, f_pinned oldest atime but pinned
    os.utime(f_expired, (now - 8000, now - 8000))
    os.utime(f_pinned, (now - 500, now - 10))
    os.utime(f_oldest, (now - 300, now - 10))
    os.utime(f_newest, (now - 50, now - 10))
    os.utime(stale_part, (now - 2000, now - 2000))
    os.utime(fresh_part, (now - 10, now - 10))

    tvs._cleanup_offline_mp4_cache(
        isolated_cache,
        now=now,
        ttl_seconds=7200,
        max_bytes=200,
        max_files=2,
        protected_keys={"c" * 64},
    )

    assert not f_expired.exists()
    assert not stale_part.exists()
    assert fresh_part.exists()
    assert f_pinned.exists()
    assert not f_oldest.exists()
    assert f_newest.exists()


def test_source_specific_ffmpeg_commands_and_fallbacks(isolated_cache: Path, monkeypatch: pytest.MonkeyPatch):
    payload = _make_payload(64)
    app, _saver, safety = _make_app(headers_fn=lambda u, r: {"User-Agent": "TestUA/1.0", "Referer": r})
    monkeypatch.setattr(tvs, "get_content_safety_service", lambda: safety)
    client = TestClient(app)

    # 1. HLS variants: classic MPEG-TS uses aac_adtstoasc first; fMP4 HLS (_TPL_., media=hls4, .mp4/master.m3u8) uses plain -c copy first (INV-019)
    hls_urls = [
        ("https://cdn.example.com/hls/master.m3u8", False),
        ("https://cdn.example.com/v/media=hls4/multi=1280x720:/_TPL_.av1.mp4", True),
        ("https://cdn.example.com/hls_variant/video", False),
        ("https://cdn.example.com/hls_playlist/video", False),
        ("https://cdn.example.com/video?format=hls", False),
        ("https://cdn.example.com/hls/video.mp4/master.m3u8", True),
    ]
    for idx, (hls_u, expect_fmp4_plain_first) in enumerate(hls_urls):
        seen: list[list[str]] = []

        async def fake_hls(*cmd, _seen=seen, _idx=idx, **kwargs):
            cl = list(cmd)
            _seen.append(cl)
            out_path = Path(cl[-1])
            if _idx == 0 and "-bsf:a" in cl:
                return _FakeProc(1, stderr=b"Malformed AAC bitstream")
            if _idx == 1 and "-bsf:a" not in cl:
                return _FakeProc(1, stderr=b"Needs ADTS to ASC")
            return _FakeProc(0, write_fn=lambda: out_path.write_bytes(payload))

        monkeypatch.setattr(tvs.asyncio, "create_subprocess_exec", fake_hls)
        r = client.get("/api/profile-hub/timeline/offline-mp4", params={"url": hls_u, "referer": "https://example.com/p"})
        assert r.status_code == 200, hls_u
        if expect_fmp4_plain_first:
            assert "-bsf:a" not in seen[0], f"fMP4 HLS must try plain -c copy first: {hls_u}"
            if idx == 1:
                assert len(seen) == 2
                assert "-bsf:a" in seen[1] and "aac_adtstoasc" in seen[1]
        else:
            assert "-bsf:a" in seen[0] and "aac_adtstoasc" in seen[0], f"MPEG-TS HLS must try aac_adtstoasc first: {hls_u}"
            if idx == 0:
                assert len(seen) == 2
                assert "-bsf:a" not in seen[1]

    # 2. DASH _mux_audio splits video & audio inputs, never uses aac_adtstoasc, exposes clen estimate
    dash_cmds: list[list[str]] = []

    async def fake_dash(*cmd, **kwargs):
        cl = list(cmd)
        dash_cmds.append(cl)
        out_path = Path(cl[-1])
        return _FakeProc(0, write_fn=lambda: out_path.write_bytes(payload))

    monkeypatch.setattr(tvs.asyncio, "create_subprocess_exec", fake_dash)
    audio_u = "https://cdn.example.com/audio.m4a?clen=300"
    dash_u = f"https://cdn.example.com/video.mp4?clen=700&_mux_audio={quote(audio_u, safe='')}"
    r_dash = client.get("/api/profile-hub/timeline/offline-mp4", params={"url": dash_u, "referer": "https://example.com/dash"})
    assert r_dash.status_code == 200
    assert r_dash.headers["x-imagex-estimated-size"] == "1000"
    assert dash_cmds[0].count("-i") == 2
    assert "-bsf:a" not in dash_cmds[0]

    # 3. Direct MP4, WebM, MOV, M4V, and generic extractor URLs never use aac_adtstoasc; fall back to AAC audio
    direct_urls = [
        "https://cdn.example.com/direct/clip.mp4",
        "https://cdn.example.com/direct/clip.webm",
        "https://cdn.example.com/direct/clip.mov",
        "https://cdn.example.com/direct/clip.m4v",
        "https://generic-extractor.example/stream?id=42",
    ]
    for idx, d_url in enumerate(direct_urls):
        d_cmds: list[list[str]] = []

        async def fake_direct(*cmd, _d=d_cmds, _idx=idx, **kwargs):
            cl = list(cmd)
            _d.append(cl)
            out_path = Path(cl[-1])
            if _idx == 1 and "-c:a" not in cl:
                # Simulate WebM Opus failing stream-copy into MP4 -> triggers AAC fallback
                return _FakeProc(1, stderr=b"opus not supported in mp4")
            return _FakeProc(0, write_fn=lambda: out_path.write_bytes(payload))

        monkeypatch.setattr(tvs.asyncio, "create_subprocess_exec", fake_direct)
        r_dir = client.get("/api/profile-hub/timeline/offline-mp4", params={"url": d_url, "referer": "https://example.com/d"})
        assert r_dir.status_code == 200, d_url
        assert "-bsf:a" not in d_cmds[0]
        if idx == 1:
            assert len(d_cmds) == 2
            assert "aac" in d_cmds[1]


def test_resolve_offline_supports_all_source_types(monkeypatch: pytest.MonkeyPatch):
    app, saver, safety = _make_app()
    monkeypatch.setattr(tvs, "get_content_safety_service", lambda: safety)

    # Direct MP4 -> proxy-video-stream
    direct = asyncio.run(saver.resolve_offline(tvs.TimelineOfflineVideoInput(
        profile_url="https://example.com/u/a",
        profile_name="A",
        video_url="https://example.com/watch/1",
        video_id="1",
        stream_url="https://cdn.example.com/file.mp4",
    )))
    assert direct["proxy_url"].startswith("/api/proxy-video-stream?")
    assert direct["is_hls"] is False

    # Direct WebM -> proxy-video-stream with video/webm mime
    webm = asyncio.run(saver.resolve_offline(tvs.TimelineOfflineVideoInput(
        profile_url="https://example.com/u/a",
        profile_name="A",
        video_url="https://example.com/watch/2",
        video_id="2",
        stream_url="https://cdn.example.com/file.webm",
    )))
    assert webm["proxy_url"].startswith("/api/proxy-video-stream?")
    assert webm["mime_type"] == "video/webm"

    # DASH _mux_audio resolved from page -> offline-mp4 with is_hls=False
    async def _dash_resolve(_vid, _page):
        return {
            "stream_url": "https://cdn.example.com/video.mp4?_mux_audio=https%3A%2F%2Fcdn.example.com%2Faudio.m4a",
            "duration_seconds": 15,
        }

    _, dash_saver, _ = _make_app(resolve_fn=_dash_resolve)
    dash = asyncio.run(dash_saver.resolve_offline(tvs.TimelineOfflineVideoInput(
        profile_url="https://example.com/u/a",
        profile_name="A",
        video_url="https://example.com/watch/3",
        video_id="3",
        stream_url=None,
    )))
    assert dash["proxy_url"].startswith("/api/profile-hub/timeline/offline-mp4?")
    assert dash["is_hls"] is False
    assert dash["mime_type"] == "video/mp4"

    # DASH _mux_audio fallback when resolver returns None -> offline-mp4 with is_hls=False
    async def _none_resolve(_vid, _page):
        return None

    _, fb_saver, _ = _make_app(resolve_fn=_none_resolve)
    dash_fb = asyncio.run(fb_saver.resolve_offline(tvs.TimelineOfflineVideoInput(
        profile_url="https://example.com/u/a",
        profile_name="A",
        video_url="https://example.com/watch/4",
        video_id="4",
        stream_url="https://cdn.example.com/video.mp4?_mux_audio=https%3A%2F%2Fcdn.example.com%2Faudio.m4a",
    )))
    assert dash_fb["proxy_url"].startswith("/api/profile-hub/timeline/offline-mp4?")
    assert dash_fb["is_hls"] is False
    assert dash_fb["mime_type"] == "video/mp4"


def test_safety_block_enforced_even_when_cached(isolated_cache: Path, monkeypatch: pytest.MonkeyPatch):
    payload = _make_payload(64)
    blocked_url = "https://cdn.example.com/blocked/video.m3u8"
    ref = "https://example.com/watch/ok"

    # Pre-populate cache on disk for blocked URL
    isolated_cache.mkdir(parents=True, exist_ok=True)
    key = tvs.offline_mp4_cache_key(blocked_url, ref)
    (isolated_cache / f"{key}.mp4").write_bytes(payload)

    app, _saver, safety = _make_app(safety_enabled=True)
    monkeypatch.setattr(tvs, "get_content_safety_service", lambda: safety)
    client = TestClient(app)

    r_vid = client.get("/api/profile-hub/timeline/offline-mp4", params={"url": blocked_url, "referer": ref})
    assert r_vid.status_code == 403

    r_aud = client.get(
        "/api/profile-hub/timeline/offline-mp4",
        params={
            "url": "https://cdn.example.com/ok/v.mp4?_mux_audio=https%3A%2F%2Fcdn.example.com%2Fblocked%2Fa.m4a",
            "referer": ref,
        },
    )
    assert r_aud.status_code == 403

    r_ref = client.get(
        "/api/profile-hub/timeline/offline-mp4",
        params={"url": "https://cdn.example.com/ok/v.mp4", "referer": "https://example.com/blocked/page"},
    )
    assert r_ref.status_code == 403


def test_truncated_ffmpeg_output_rejected_not_cached_and_returns_502(
    isolated_cache: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    """Regression (INV-019): 32s truncated output of a 600s video MUST NOT be cached and MUST return 502."""
    payload = _make_payload(256)
    monkeypatch.setattr(
        tvs.shutil,
        "which",
        lambda name: f"/usr/bin/{name}" if name in ("ffmpeg", "ffprobe") else None,
    )
    monkeypatch.setattr(tvs, "parse_hls_expected_duration", lambda *a, **kw: 600.0)
    monkeypatch.setattr(tvs, "probe_media_duration", lambda *a, **kw: 32.032)

    async def fake_exec(*cmd, **kwargs):
        out_path = Path(cmd[-1])
        return _FakeProc(0, write_fn=lambda: out_path.write_bytes(payload))

    monkeypatch.setattr(tvs.asyncio, "create_subprocess_exec", fake_exec)
    app, _saver, safety = _make_app()
    monkeypatch.setattr(tvs, "get_content_safety_service", lambda: safety)
    client = TestClient(app)

    src = "https://cdn.example.com/hls/master.m3u8"
    ref = "https://example.com/watch/1"
    r = client.get("/api/profile-hub/timeline/offline-mp4", params={"url": src, "referer": ref, "expected_duration": 600})
    assert r.status_code == 502
    assert "ffmpeg_truncated_output" in r.text
    assert "32.0s" in r.text and "600.0s" in r.text
    # Must NEVER poison the cache
    key = tvs.offline_mp4_cache_key(src, ref)
    assert not (isolated_cache / f"{key}.mp4").exists()


def test_stale_truncated_cache_evicted_and_reremuxed(
    isolated_cache: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    """Regression (INV-019): pre-existing 32s truncated cached MP4 MUST be evicted and re-remuxed."""
    stale_payload = _make_payload(128)
    fresh_payload = _make_payload(512)
    src = "https://cdn.example.com/hls/master.m3u8"
    ref = "https://example.com/watch/1"
    key = tvs.offline_mp4_cache_key(src, ref)
    isolated_cache.mkdir(parents=True, exist_ok=True)
    (isolated_cache / f"{key}.mp4").write_bytes(stale_payload)

    monkeypatch.setattr(
        tvs.shutil,
        "which",
        lambda name: f"/usr/bin/{name}" if name in ("ffmpeg", "ffprobe") else None,
    )
    monkeypatch.setattr(tvs, "parse_hls_expected_duration", lambda *a, **kw: 600.0)
    # First probe (stale cache file) -> 32.032s; second probe (new remuxed .part) -> 598.5s
    probe_results = iter([32.032, 598.5])
    monkeypatch.setattr(tvs, "probe_media_duration", lambda *a, **kw: next(probe_results, 598.5))

    ffmpeg_calls = 0

    async def fake_exec(*cmd, **kwargs):
        nonlocal ffmpeg_calls
        ffmpeg_calls += 1
        out_path = Path(cmd[-1])
        return _FakeProc(0, write_fn=lambda: out_path.write_bytes(fresh_payload))

    monkeypatch.setattr(tvs.asyncio, "create_subprocess_exec", fake_exec)
    app, _saver, safety = _make_app()
    monkeypatch.setattr(tvs, "get_content_safety_service", lambda: safety)
    client = TestClient(app)

    r = client.get("/api/profile-hub/timeline/offline-mp4", params={"url": src, "referer": ref, "expected_duration": 600})
    assert r.status_code == 200
    assert ffmpeg_calls == 1
    assert r.content == fresh_payload


def test_offline_mp4_progress_endpoint_and_hls_duration_parser(monkeypatch: pytest.MonkeyPatch):
    app, _saver, safety = _make_app()
    monkeypatch.setattr(tvs, "get_content_safety_service", lambda: safety)
    client = TestClient(app)

    src = "https://cdn.example.com/hls/master.m3u8"
    ref = "https://example.com/watch/1"
    key = tvs.offline_mp4_cache_key(src, ref)
    with tvs._OFFLINE_PROGRESS_LOCK:
        tvs._OFFLINE_PROGRESS.pop(key, None)
    # Unknown key returns idle (never 404)
    r_idle = client.get("/api/profile-hub/timeline/offline-mp4/progress", params={"url": src, "referer": ref})
    assert r_idle.status_code == 200
    assert r_idle.json()["status"] == "idle"

    tvs._set_offline_progress(key, status="running", stage="remuxing", percent=47, expected_duration=600.0, current_seconds=282.0, reset_clock=True)
    r_run = client.get("/api/profile-hub/timeline/offline-mp4/progress", params={"url": src, "referer": ref})
    assert r_run.status_code == 200
    body = r_run.json()
    assert body["status"] == "running"
    assert body["percent"] == 47
    assert body["stage"] == "remuxing"

    # HLS VOD playlist parser sums #EXTINF only when #EXT-X-ENDLIST is present
    vod_m3u8 = "#EXTM3U\n#EXTINF:4.004,\nseg1.m4s\n#EXTINF:4.004,\nseg2.m4s\n#EXT-X-ENDLIST\n"
    assert tvs.parse_hls_playlist_duration_text(vod_m3u8) == pytest.approx(8.008, rel=1e-3)
    live_m3u8 = "#EXTM3U\n#EXTINF:4.004,\nseg1.m4s\n"
    assert tvs.parse_hls_playlist_duration_text(live_m3u8) is None


def test_offline_mp4_cache_key_quality_isolation_and_hls_variant_selector():
    src = "https://cdn.example.com/hls/master.m3u8"
    ref = "https://example.com/watch/1"
    key_default = tvs.offline_mp4_cache_key(src, ref)
    key_auto = tvs.offline_mp4_cache_key(src, ref, None, "auto")
    assert key_default == key_auto  # Backward-compatible default hash
    key_720 = tvs.offline_mp4_cache_key(src, ref, 720, "cap")
    key_1080 = tvs.offline_mp4_cache_key(src, ref, 1080, "cap")
    key_best = tvs.offline_mp4_cache_key(src, ref, None, "best")
    assert len({key_default, key_720, key_1080, key_best}) == 4

    master = "\n".join([
        "#EXTM3U",
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud_main",DEFAULT=YES,URI="audio/en.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,CODECS="av01.0.08M.08,mp4a.40.2",AUDIO="aud_main"',
        "1080p_av1/index.m3u8",
        '#EXT-X-STREAM-INF:BANDWIDTH=3500000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud_main"',
        "1080p_h264/index.m3u8",
        '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2",AUDIO="aud_main"',
        "720p_h264/index.m3u8",
        '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.42e01e,mp4a.40.2"',
        "360p_h264/index.m3u8",
    ])
    # Must prefer H.264 over AV1 even when AV1 has higher bandwidth
    vid_best, aud_best = tvs.select_hls_variant_for_quality(master, src, quality_mode="best")
    assert vid_best == "https://cdn.example.com/hls/1080p_h264/index.m3u8"
    assert aud_best == "https://cdn.example.com/hls/audio/en.m3u8"

    vid_720, aud_720 = tvs.select_hls_variant_for_quality(master, src, preferred_height=720, quality_mode="cap")
    assert vid_720 == "https://cdn.example.com/hls/720p_h264/index.m3u8"
    assert aud_720 == "https://cdn.example.com/hls/audio/en.m3u8"

    vid_480, _ = tvs.select_hls_variant_for_quality(master, src, preferred_height=480, quality_mode="cap")
    assert vid_480 == "https://cdn.example.com/hls/360p_h264/index.m3u8"

    # 4K/2K HEVC (hvc1) is kept for iPhone/Safari when no H.264 exists at that resolution, while AV1 is skipped
    master_4k = "\n".join([
        "#EXTM3U",
        '#EXT-X-STREAM-INF:BANDWIDTH=15000000,RESOLUTION=3840x2160,CODECS="av01.0.12M.08,mp4a.40.2"',
        "2160p_av1/index.m3u8",
        '#EXT-X-STREAM-INF:BANDWIDTH=12000000,RESOLUTION=3840x2160,CODECS="hvc1.1.6.L150.90,mp4a.40.2"',
        "2160p_hevc/index.m3u8",
        '#EXT-X-STREAM-INF:BANDWIDTH=7000000,RESOLUTION=2560x1440,CODECS="hvc1.1.6.L120.90,mp4a.40.2"',
        "1440p_hevc/index.m3u8",
        '#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"',
        "1080p_h264/index.m3u8",
        '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"',
        "720p_h264/index.m3u8",
    ])
    vid_4k, _ = tvs.select_hls_variant_for_quality(master_4k, src, preferred_height=2160, quality_mode="cap")
    assert vid_4k == "https://cdn.example.com/hls/2160p_hevc/index.m3u8"
    vid_2k, _ = tvs.select_hls_variant_for_quality(master_4k, src, preferred_height=1440, quality_mode="cap")
    assert vid_2k == "https://cdn.example.com/hls/1440p_hevc/index.m3u8"
    vid_max, _ = tvs.select_hls_variant_for_quality(master_4k, src, quality_mode="best")
    assert vid_max == "https://cdn.example.com/hls/2160p_hevc/index.m3u8"
    vid_def, _ = tvs.select_hls_variant_for_quality(master_4k, src, quality_mode="auto")
    assert vid_def == "https://cdn.example.com/hls/1080p_h264/index.m3u8"


def test_offline_mp4_prepare_endpoint_cache_hit_async_ready_and_safe_mode(
    isolated_cache: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    payload = _make_payload(256)
    src = "https://cdn.example.com/hls/async_job.m3u8"
    ref = "https://example.com/watch/async"
    ffmpeg_calls = 0

    async def fake_exec(*cmd, **kwargs):
        nonlocal ffmpeg_calls
        ffmpeg_calls += 1
        out_path = Path(cmd[-1])
        return _FakeProc(0, delay=0.05, write_fn=lambda: out_path.write_bytes(payload))

    monkeypatch.setattr(tvs.asyncio, "create_subprocess_exec", fake_exec)
    monkeypatch.setattr(tvs, "_fetch_text_sync", lambda *a, **kw: None)
    app, _saver, safety = _make_app(safety_enabled=False)
    monkeypatch.setattr(tvs, "get_content_safety_service", lambda: safety)

    async def _run():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            r1 = await client.post(
                "/api/profile-hub/timeline/offline-mp4/prepare",
                json={"url": src, "referer": ref, "preferred_height": 720, "quality_mode": "cap"},
            )
            r2 = await client.post(
                "/api/profile-hub/timeline/offline-mp4/prepare",
                json={"url": src, "referer": ref, "preferred_height": 720, "quality_mode": "cap"},
            )
            assert r1.status_code == 200 and r2.status_code == 200
            assert r1.json()["status"] == "running"
            assert r1.json()["cache_key"] == r2.json()["cache_key"]
            # Poll until ready
            for _ in range(30):
                rp = await client.get(
                    "/api/profile-hub/timeline/offline-mp4/progress",
                    params={"url": src, "referer": ref, "preferred_height": 720, "quality_mode": "cap"},
                )
                assert rp.status_code == 200
                if rp.json()["status"] == "ready":
                    break
                await asyncio.sleep(0.03)
            else:
                pytest.fail("prepare task did not reach ready state in time")

            # Subsequent prepare call is an immediate cache hit
            r_hit = await client.post(
                "/api/profile-hub/timeline/offline-mp4/prepare",
                json={"url": src, "referer": ref, "preferred_height": 720, "quality_mode": "cap"},
            )
            assert r_hit.status_code == 200
            assert r_hit.json()["status"] == "ready"
            assert r_hit.json()["size_bytes"] == len(payload)

            # GET serves exact bytes
            r_get = await client.get(
                "/api/profile-hub/timeline/offline-mp4",
                params={"url": src, "referer": ref, "preferred_height": 720, "quality_mode": "cap"},
            )
            assert r_get.status_code == 200
            assert r_get.content == payload

    asyncio.run(_run())
    assert ffmpeg_calls == 1

    # Safe Mode returns 403 immediately
    safe_app, _s, safe_obj = _make_app(safety_enabled=True)
    monkeypatch.setattr(tvs, "get_content_safety_service", lambda: safe_obj)
    safe_client = TestClient(safe_app)
    r_blk = safe_client.post(
        "/api/profile-hub/timeline/offline-mp4/prepare",
        json={"url": "https://cdn.example.com/blocked/video.m3u8", "referer": ref},
    )
    assert r_blk.status_code == 403
