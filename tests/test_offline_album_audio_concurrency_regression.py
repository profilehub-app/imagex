"""Regression tests for offline album downloads running concurrently with Music Hub streaming."""

from __future__ import annotations

import asyncio
from io import BytesIO
from pathlib import Path
import time
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
import httpx
from PIL import Image
import pytest

from src.core.models import Album, AlbumImage
from src.server import server
from src.server.content_safety_service import ContentSafetyService
from src.server.music_router import create_music_router
from src.server.music_sources import stream_proxy
from src.server.music_sources.stream_proxy import (
    ResolvedAudioStream,
    StreamUnavailableError,
    _serve_memory_m4a,
    open_proxied_audio_stream,
)
from src.server.music_sources.telemetry import AudioStreamMetrics, build_telemetry


def _make_png_bytes(width: int = 64, height: int = 64, color: str = "blue") -> bytes:
    buf = BytesIO()
    Image.new("RGB", (width, height), color).save(buf, "PNG")
    return buf.getvalue()


def _make_resolved(url: str, item_id: str = "lhg9bYNLvOg") -> ResolvedAudioStream:
    return ResolvedAudioStream(
        resolved_id=item_id,
        url=url,
        mime_type="audio/mp4",
        headers={},
        duration_ms=292000,
        telemetry=build_telemetry(
            quality_profile="source_original",
            processing_mode="stream_only",
            source=AudioStreamMetrics(codec="aac", container="m4a", bitrate_kbps=128),
            saved_file=None,
        ),
    )


def test_offline_album_download_does_not_block_event_loop_and_keeps_safe_mode(tmp_path: Path, monkeypatch):
    alb_dir = tmp_path / "albums"
    alb_dir.mkdir()
    cache_dir = tmp_path / "img_cache"
    cache_dir.mkdir()
    cs_path = tmp_path / "content_safety.json"
    safety = ContentSafetyService(cs_path)

    shared_ref = "https://safe.example.com/thread/payton"
    png_bytes = _make_png_bytes(48, 48, "green")

    images = []
    for i in range(190):
        url = f"https://cdn.example.com/payton/{i}.png"
        images.append(
            AlbumImage(
                id=f"img-{i}",
                position=i,
                original_url=url,
                thumbnail_url=url,
                source_page=shared_ref,
                title=f"Photo {i}",
            )
        )
    target_album = Album(
        album_id="sess_payton_target",
        title="Payton Test",
        original_title="Payton Test",
        folder="payton",
        source_page=shared_ref,
        cover_image_url=images[0].original_url,
        images=images,
    )
    completed = {"sess_payton_target": target_album}
    for j in range(220):
        completed[f"sess_other_{j}"] = Album(
            album_id=f"sess_other_{j}",
            title=f"Other {j}",
            original_title=f"Other {j}",
            folder="payton" if j < 120 else "other",
            source_page=f"https://safe.example.com/other/{j}",
            images=[],
        )

    class FakeClient:
        async def get(self, url, headers=None, follow_redirects=False):
            await asyncio.sleep(0.002)
            return httpx.Response(200, content=png_bytes, headers={"Content-Type": "image/png"})

    monkeypatch.setattr(server, "ALBUMS_DIR", str(alb_dir))
    monkeypatch.setattr(server, "_IMAGE_CACHE_DIR", str(cache_dir))
    monkeypatch.setattr(server, "_completed_albums", completed)
    monkeypatch.setattr(server, "get_content_safety_service", lambda: safety)
    monkeypatch.setattr(server, "_load_nsfw_creator_folder_set", lambda _s: frozenset())
    monkeypatch.setattr(server, "get_image_proxy_client", lambda: FakeClient())

    async def _run() -> float:
        max_lag_ms = 0.0
        stop = asyncio.Event()

        async def _lag_monitor() -> None:
            nonlocal max_lag_ms
            interval = 0.01
            while not stop.is_set():
                t0 = time.perf_counter()
                await asyncio.sleep(interval)
                lag = (time.perf_counter() - t0 - interval) * 1000.0
                if lag > max_lag_ms:
                    max_lag_ms = lag

        transport = httpx.ASGITransport(app=server.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://127.0.0.1") as client:
            mon = asyncio.create_task(_lag_monitor())
            try:
                manifest_res = await client.get("/api/albums/sess_payton_target/offline")
                assert manifest_res.status_code == 200
                manifest = manifest_res.json()
                rev = manifest["revision"]
                assert len(manifest["photos"]) == 190

                # Stale revision check
                stale = await client.get(
                    f"/api/albums/sess_payton_target/offline/{manifest['photos'][0]['id']}?revision=stale"
                )
                assert stale.status_code == 409

                sem = asyncio.Semaphore(2)

                async def _fetch_one(photo_id: str) -> None:
                    async with sem:
                        res = await client.get(
                            f"/api/albums/sess_payton_target/offline/{photo_id}?revision={rev}"
                        )
                        assert res.status_code == 200
                        assert res.headers.get("cache-control") == "private, no-store"

                # Fetch first 12 concurrently with lag monitor (enough to exercise loop & safety scan)
                await asyncio.gather(*[_fetch_one(p["id"]) for p in manifest["photos"][:12]])

                # Flip Safe Mode ON with album override -> must enforce 403 immediately (no stale cache)
                safety.set_override("albums", "sess_payton_target", "nsfw")
                safety.toggle(True)
                blocked = await client.get(
                    f"/api/albums/sess_payton_target/offline/{manifest['photos'][0]['id']}?revision={rev}"
                )
                assert blocked.status_code == 403
            finally:
                stop.set()
                await mon
        return max_lag_ms

    max_lag_ms = asyncio.run(_run())
    assert max_lag_ms < 150.0, f"Event loop blocked for {max_lag_ms:.1f}ms"


def test_offline_photo_manifest_deduplicates_classify_url_and_tracks_safety_changes(tmp_path: Path, monkeypatch):
    calls: list[str] = []
    shared_ref = "https://safe.example.com/shared-thread"
    images = [
        AlbumImage(
            id=f"p-{i}",
            position=i,
            original_url=f"https://cdn.example.com/unique/{i}.jpg",
            thumbnail_url=f"https://cdn.example.com/unique/{i}.jpg",
            source_page=shared_ref,
            title=f"P{i}",
        )
        for i in range(10)
    ]
    album = Album(
        album_id="dedup-album",
        title="Dedup",
        original_title="Dedup",
        source_page=shared_ref,
        folder="Geral",
        cover_image_url=images[0].original_url,
        images=images,
    )
    safe_enabled = False
    nsfw_urls: set[str] = set()

    def fake_classify_url(url: str, **_kwargs):
        calls.append(url)
        return SimpleNamespace(is_nsfw=(url in nsfw_urls))

    safety = SimpleNamespace(
        is_enabled=lambda: safe_enabled,
        classify_album=lambda *_args, **_kwargs: SimpleNamespace(is_nsfw=False),
        classify_url=fake_classify_url,
    )
    monkeypatch.setattr(server, "_completed_albums", {"dedup-album": album})
    monkeypatch.setattr(server, "_load_nsfw_creator_folder_set", lambda _s: frozenset())
    monkeypatch.setattr(server, "get_content_safety_service", lambda: safety)

    manifest, _ = server._offline_photo_manifest("dedup-album")
    assert manifest["isNsfw"] is False
    # 10 unique image URLs + 1 shared referer URL = 11 classify_url calls (not 20)
    assert len(calls) == 11
    assert calls.count(shared_ref) == 1

    # Immediate update when URL flips NSFW (no cross-call stale cache)
    nsfw_urls.add(shared_ref)
    manifest_nsfw, _ = server._offline_photo_manifest("dedup-album")
    assert manifest_nsfw["isNsfw"] is True

    safe_enabled = True
    with pytest.raises(Exception) as exc_info:
        server._offline_photo_manifest("dedup-album")
    assert getattr(exc_info.value, "status_code", None) == 403 or "SAFE_MODE_BLOCKED" in str(exc_info.value)


def test_music_router_deduplicates_refresh_token_across_range_seek(tmp_path: Path):
    payload = b"A" * 500_000
    resolve_calls = 0

    def fake_resolver(item_id: str):
        nonlocal resolve_calls
        resolve_calls += 1
        return _make_resolved(f"https://rr1---sn-test.googlevideo.com/videoplayback?v={resolve_calls}", item_id)

    def upstream_handler(request: httpx.Request) -> httpx.Response:
        rng = request.headers.get("range") or "bytes=0-"
        start = int(rng.replace("bytes=", "").split("-", 1)[0])
        chunk = payload[start:]
        return httpx.Response(
            206,
            content=chunk,
            headers={
                "Accept-Ranges": "bytes",
                "Content-Type": "audio/mp4",
                "Content-Length": str(len(chunk)),
                "Content-Range": f"bytes {start}-{len(payload) - 1}/{len(payload)}",
            },
        )

    app = FastAPI()
    router = create_music_router(
        tmp_path,
        None,
        lambda: False,
        stream_resolver=fake_resolver,
        stream_client_factory=lambda: httpx.AsyncClient(transport=httpx.MockTransport(upstream_handler)),
    )
    app.include_router(router)
    client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 52000))

    with patch.object(stream_proxy, "validate_stream_url", side_effect=lambda u: u):
        # First request with attempt token + refresh=1 resolves once
        r1 = client.get(
            "/api/music/stream/lhg9bYNLvOg?_r=1797797657822_4&refresh=1",
            headers={"Range": "bytes=0-"},
        )
        assert r1.status_code == 206
        assert resolve_calls == 1

        # Range seek on the EXACT same _r token + refresh=1 MUST reuse stream_cache
        r2 = client.get(
            "/api/music/stream/lhg9bYNLvOg?_r=1797797657822_4&refresh=1",
            headers={"Range": "bytes=458752-"},
        )
        assert r2.status_code == 206
        assert len(r2.content) == len(payload) - 458752
        assert resolve_calls == 1

        # New token with hard=1 DOES trigger a fresh resolve
        r3 = client.get(
            "/api/music/stream/lhg9bYNLvOg?_r=1797797699999_1&refresh=1&hard=1",
            headers={"Range": "bytes=0-"},
        )
        assert r3.status_code == 206
        assert resolve_calls == 2


def test_music_router_preserves_ram_remux_on_soft_refresh_and_evicts_on_hard(tmp_path: Path):
    m4a_bytes = b"ftypM4A " + (b"\x01" * 100_000)
    cached_url = "https://rr1---sn-test.googlevideo.com/videoplayback?ram=1"
    resolve_calls = 0

    def fake_resolver(item_id: str):
        nonlocal resolve_calls
        resolve_calls += 1
        return _make_resolved(cached_url, item_id)

    def upstream_handler(request: httpx.Request) -> httpx.Response:
        raise AssertionError("RAM-cached M4A must serve without hitting upstream on soft refresh")

    stream_proxy._REMUXED_M4A_CACHE.clear()
    stream_proxy._REMUXED_M4A_CACHE.put(cached_url, m4a_bytes)
    try:
        app = FastAPI()
        router = create_music_router(
            tmp_path,
            None,
            lambda: False,
            stream_resolver=fake_resolver,
            stream_client_factory=lambda: httpx.AsyncClient(transport=httpx.MockTransport(upstream_handler)),
        )
        app.include_router(router)
        client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 52001))

        with patch.object(stream_proxy, "validate_stream_url", side_effect=lambda u: u):
            r1 = client.get("/api/music/stream/lhg9bYNLvOg", headers={"Range": "bytes=0-"})
            assert r1.status_code == 206
            assert r1.content == m4a_bytes
            assert resolve_calls == 1

            # Soft automatic retry with NEW _r token and refresh=1 must NOT re-extract when full M4A is in RAM
            r2 = client.get("/api/music/stream/lhg9bYNLvOg?_r=soft_2&refresh=1", headers={"Range": "bytes=0-"})
            assert r2.status_code == 206
            assert r2.content == m4a_bytes
            assert resolve_calls == 1

            # Manual hard=1 retry DOES evict RAM cache and re-resolve
            def upstream_after_hard(request: httpx.Request) -> httpx.Response:
                return httpx.Response(
                    206,
                    content=b"FRESH",
                    headers={
                        "Accept-Ranges": "bytes",
                        "Content-Type": "audio/mp4",
                        "Content-Length": "5",
                        "Content-Range": "bytes 0-4/5",
                    },
                )

            app2 = FastAPI()
            router2 = create_music_router(
                tmp_path,
                None,
                lambda: False,
                stream_resolver=fake_resolver,
                stream_client_factory=lambda: httpx.AsyncClient(transport=httpx.MockTransport(upstream_after_hard)),
            )
            app2.include_router(router2)
            c2 = TestClient(app2, base_url="http://127.0.0.1", client=("127.0.0.1", 52002))
            assert c2.get("/api/music/stream/lhg9bYNLvOg", headers={"Range": "bytes=0-"}).status_code == 206
            before_hard = resolve_calls
            r_hard = c2.get("/api/music/stream/lhg9bYNLvOg?_r=manual_3&refresh=1&hard=1", headers={"Range": "bytes=0-"})
            assert r_hard.status_code == 206
            assert r_hard.content == b"FRESH"
            assert resolve_calls == before_hard + 1
            assert stream_proxy.has_remuxed_m4a_cached(cached_url) is False
    finally:
        stream_proxy._REMUXED_M4A_CACHE.clear()


def test_open_proxied_audio_stream_retries_connect_timeout_once_and_fast_fails_connect_error():
    url = "https://rr1---sn-test.googlevideo.com/videoplayback?timeout=1"
    resolved = _make_resolved(url)
    resolver_calls = 0
    connect_calls = 0

    async def fake_resolver(_rejected):
        nonlocal resolver_calls
        resolver_calls += 1
        return resolved

    def timeout_then_ok(request: httpx.Request) -> httpx.Response:
        nonlocal connect_calls
        connect_calls += 1
        if connect_calls == 1:
            raise httpx.ConnectTimeout("connect timed out", request=request)
        return httpx.Response(
            206,
            content=b"OKAUDIO",
            headers={
                "Accept-Ranges": "bytes",
                "Content-Type": "audio/mp4",
                "Content-Length": "7",
                "Content-Range": "bytes 0-6/7",
            },
        )

    def always_connect_error(request: httpx.Request) -> httpx.Response:
        nonlocal connect_calls
        connect_calls += 1
        raise httpx.ConnectError("network unreachable", request=request)

    async def _run() -> None:
        nonlocal connect_calls, resolver_calls
        with patch.object(stream_proxy, "validate_stream_url", side_effect=lambda u: u):
            with patch.object(stream_proxy.asyncio, "sleep", return_value=None):
                status, _hdrs, it, _res = await open_proxied_audio_stream(
                    fake_resolver,
                    range_header="bytes=0-",
                    client_factory=lambda: httpx.AsyncClient(transport=httpx.MockTransport(timeout_then_ok)),
                )
                assert status == 206
                assert b"".join([c async for c in it]) == b"OKAUDIO"
                assert connect_calls == 2
                assert resolver_calls == 1  # retried same URL without re-running yt-dlp

                connect_calls = 0
                resolver_calls = 0
                with pytest.raises(StreamUnavailableError, match="stream_network_offline"):
                    await open_proxied_audio_stream(
                        fake_resolver,
                        range_header="bytes=0-",
                        client_factory=lambda: httpx.AsyncClient(transport=httpx.MockTransport(always_connect_error)),
                    )
                assert connect_calls == 1  # ConnectError fast-fails immediately

    asyncio.run(_run())


def test_serve_memory_m4a_yields_cooperatively_for_concurrent_tasks():
    data = b"X" * (65536 * 20)
    status, _headers, it = _serve_memory_m4a(data, "audio/mp4", "bytes=0-", "GET")
    assert status == 206
    assert it is not None

    async def _run() -> int:
        peer_ticks = 0
        done = False

        async def _peer() -> None:
            nonlocal peer_ticks
            while not done:
                peer_ticks += 1
                await asyncio.sleep(0)

        peer_task = asyncio.create_task(_peer())
        received = bytearray()
        async for chunk in it:
            received.extend(chunk)
        done = True
        await peer_task
        assert bytes(received) == data
        return peer_ticks

    assert asyncio.run(_run()) >= 4


def test_disconnected_client_waiting_on_stream_lock_skips_extraction_and_neg_cache(tmp_path: Path):
    import threading

    entered_first = threading.Event()
    release_first = threading.Event()
    calls = 0

    def slow_resolver(item_id: str):
        nonlocal calls
        calls += 1
        if calls == 1:
            # Wait briefly while holding the extraction thread so the second request queues on stream_locks
            entered_first.set()
            release_first.wait(2.0)
            return _make_resolved("https://rr1---sn-test.googlevideo.com/videoplayback?first=1", item_id)
        raise AssertionError("Disconnected queued client must not trigger a second extraction")

    def ok_upstream(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            206,
            content=b"OK",
            headers={
                "Accept-Ranges": "bytes",
                "Content-Type": "audio/mp4",
                "Content-Length": "2",
                "Content-Range": "bytes 0-1/2",
            },
        )

    app = FastAPI()
    router = create_music_router(
        tmp_path,
        None,
        lambda: False,
        stream_resolver=slow_resolver,
        stream_client_factory=lambda: httpx.AsyncClient(transport=httpx.MockTransport(ok_upstream)),
    )
    app.include_router(router)

    async def _run() -> None:
        # Exercise the ASGI route directly so the second request sends http.disconnect while queued on lock
        second_disconnected = False

        async def _call_route(url_qs: str, is_second: bool) -> dict:
            sent_messages: list[dict] = []

            async def _receive() -> dict:
                if is_second and second_disconnected:
                    return {"type": "http.disconnect"}
                await asyncio.sleep(0.5)
                return {"type": "http.request", "body": b"", "more_body": False}

            async def _send(msg: dict) -> None:
                sent_messages.append(msg)

            scope = {
                "type": "http",
                "asgi": {"version": "3.0"},
                "http_version": "1.1",
                "method": "GET",
                "scheme": "http",
                "path": "/api/music/stream/lhg9bYNLvOg",
                "raw_path": b"/api/music/stream/lhg9bYNLvOg",
                "query_string": url_qs.encode("ascii"),
                "headers": [(b"host", b"127.0.0.1"), (b"range", b"bytes=0-")],
                "client": ("127.0.0.1", 52009),
                "server": ("127.0.0.1", 8100),
            }
            await app(scope, _receive, _send)
            start = next(m for m in sent_messages if m["type"] == "http.response.start")
            return start

        with patch.object(stream_proxy, "validate_stream_url", side_effect=lambda u: u):
            t1 = asyncio.create_task(_call_route("_r=first_1", False))
            deadline = time.monotonic() + 2.0
            while not entered_first.is_set():
                assert time.monotonic() < deadline, "First request never entered slow_resolver"
                await asyncio.sleep(0.01)
            t2 = asyncio.create_task(_call_route("_r=second_2&refresh=1", True))
            await asyncio.sleep(0.05)
            second_disconnected = True
            release_first.set()
            r1_start, r2_start = await asyncio.gather(t1, t2)
            assert r1_start["status"] == 206
            assert r2_start["status"] == 499
            assert calls == 1

    asyncio.run(_run())


def test_music_router_reuses_fresh_stream_url_on_soft_refresh_before_remux(tmp_path: Path):
    payload = b"B" * 64_000
    resolve_calls = 0

    def fake_resolver(item_id: str):
        nonlocal resolve_calls
        resolve_calls += 1
        return _make_resolved(f"https://rr1---sn-test.googlevideo.com/videoplayback?fresh={resolve_calls}", item_id)

    def upstream_handler(request: httpx.Request) -> httpx.Response:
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

    stream_proxy._REMUXED_M4A_CACHE.clear()
    app = FastAPI()
    router = create_music_router(
        tmp_path,
        None,
        lambda: False,
        stream_resolver=fake_resolver,
        stream_client_factory=lambda: httpx.AsyncClient(transport=httpx.MockTransport(upstream_handler)),
    )
    app.include_router(router)
    client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 52010))

    with patch.object(stream_proxy, "validate_stream_url", side_effect=lambda u: u):
        assert client.get("/api/music/stream/ZEMBDKMtHqM", headers={"Range": "bytes=0-"}).status_code == 206
        assert resolve_calls == 1
        # Auto-reconnect soft refresh=1 with a new _r token on a fresh (<30s) URL skips redundant yt-dlp
        assert client.get("/api/music/stream/ZEMBDKMtHqM?_r=auto_2&refresh=1", headers={"Range": "bytes=0-"}).status_code == 206
        assert resolve_calls == 1
        # Manual hard=1 always re-resolves
        assert client.get("/api/music/stream/ZEMBDKMtHqM?_r=manual_3&refresh=1&hard=1", headers={"Range": "bytes=0-"}).status_code == 206
        assert resolve_calls == 2


def test_list_albums_reuses_classified_cache_across_pages_and_invalidates_on_safety_change(monkeypatch):
    classify_calls = 0
    safe_state = {"enabled": False, "rev": 1}

    class FakeSafety:
        def is_enabled(self):
            return safe_state["enabled"]

        def get_revision(self):
            return safe_state["rev"]

        def find_nsfw_dedicated_folders(self, *_args, **_kwargs):
            return frozenset()

        def classify_album(self, *_args, **_kwargs):
            nonlocal classify_calls
            classify_calls += 1
            return SimpleNamespace(is_nsfw=False, explicit_state=None, reason="ok", source="test")

    summaries = [
        {"session_id": f"sess_{i}", "album_id": f"sess_{i}", "title": f"A{i}", "total_images": 1, "gif_count": 0, "images": []}
        for i in range(6)
    ]
    monkeypatch.setattr(server, "_load_albums_from_disk", lambda: None)
    monkeypatch.setattr(server, "_summaries_dirty", False)
    monkeypatch.setattr(server, "_cached_album_summaries", summaries)
    monkeypatch.setattr(server, "_album_classified_cache", None)
    monkeypatch.setattr(server, "get_content_safety_service", lambda: FakeSafety())
    monkeypatch.setattr("src.server.content_safety_service.get_content_safety_service", lambda: FakeSafety())
    monkeypatch.setattr(server, "_load_nsfw_creator_folder_set", lambda _s: frozenset())

    client = TestClient(server.app, base_url="http://127.0.0.1")
    r1 = client.get("/api/albums?limit=2")
    assert r1.status_code == 200
    assert classify_calls == 6

    r2 = client.get("/api/albums?limit=2&after=sess_1")
    assert r2.status_code == 200
    assert classify_calls == 6  # second page reused cached classification

    safe_state["rev"] = 2
    r3 = client.get("/api/albums?limit=2")
    assert r3.status_code == 200
    assert classify_calls == 12  # invalidated immediately on safety revision change

    safe_state["enabled"] = True
    r4 = client.get("/api/albums?limit=2")
    assert r4.status_code == 200
    assert classify_calls == 18  # invalidated immediately when Safe Mode toggled


def test_animation_transcode_semaphore_caps_concurrency_and_reuses_pooled_client(tmp_path: Path, monkeypatch):
    monkeypatch.setattr(server, "_ANIMATION_VIDEO_CACHE_DIR", str(tmp_path))
    server._ANIMATION_TRANSCODE_SEMAPHORES.clear()
    server._INFLIGHT_ANIMATION_EVENTS.clear()

    active = 0
    max_active = 0
    fake_mp4 = b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 6000

    class PooledClient:
        async def head(self, url, headers=None):
            return httpx.Response(200, headers={"content-length": str(len(fake_mp4))})

        async def get(self, url, headers=None):
            nonlocal active, max_active
            active += 1
            max_active = max(max_active, active)
            try:
                await asyncio.sleep(0.03)
                return httpx.Response(200, content=fake_mp4)
            finally:
                active -= 1

    pooled = PooledClient()
    monkeypatch.setattr(server, "get_video_proxy_client", lambda: pooled)

    async def _run():
        urls = [f"https://cdn.example.com/anim/{i}.gif" for i in range(6)]
        results = await asyncio.gather(*[server._ensure_animation_video_file(u, quality="standard") for u in urls])
        assert all(p and Path(p).is_file() for p in results)

    asyncio.run(_run())
    assert max_active <= 2
