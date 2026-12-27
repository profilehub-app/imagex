from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import threading
import time
from typing import Any

from fastapi.testclient import TestClient
import httpx
from PIL import Image
import pytest

from src.server import creator_watch_adapters, os_file_hider, server
from src.server import notifications_pollers as np_mod
from src.server.content_safety_service import (
    ContentSafetyService,
    InvalidPinError,
    PinThrottledError,
    reset_content_safety_service_for_tests,
)
from src.server.host_quota_governor import HostQuotaGovernor
from src.server.notifications_service import NotificationsService
from src.server.notifications_store import NotificationsStore


def _make_valid_jpeg_bytes() -> bytes:
    buf = BytesIO()
    Image.new("RGB", (32, 32), (20, 120, 220)).save(buf, format="JPEG")
    return buf.getvalue()


def _wait_until(predicate, *, timeout: float = 4.0, interval: float = 0.02) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(interval)
    return bool(predicate())


@pytest.fixture
def prod_safety_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    """Isolated production-mode server environment (async coalescer enabled)."""
    monkeypatch.delenv("IMAGEX_TEST_MODE", raising=False)
    monkeypatch.delenv("IMAGEX_TEST_OS_RECONCILE", raising=False)

    albums_dir = tmp_path / "albums"
    videos_dir = tmp_path / "videos"
    cache_dir = tmp_path / "cache" / "images"
    albums_dir.mkdir(parents=True, exist_ok=True)
    (videos_dir / "Geral").mkdir(parents=True, exist_ok=True)
    (videos_dir / ".thumbnails").mkdir(parents=True, exist_ok=True)
    cache_dir.mkdir(parents=True, exist_ok=True)

    monkeypatch.setattr(server, "DATA_DIR", str(tmp_path), raising=False)
    monkeypatch.setattr(server, "ALBUMS_DIR", str(albums_dir), raising=False)
    monkeypatch.setattr(server, "_IMAGE_CACHE_DIR", str(cache_dir), raising=False)
    monkeypatch.setattr(server.video_service, "base_dir", str(videos_dir))
    monkeypatch.setattr(server.video_service, "thumbnails_dir", str(videos_dir / ".thumbnails"))
    monkeypatch.setattr(server.video_service, "metadata_file", str(videos_dir / "videos_metadata.json"))
    monkeypatch.setattr(server, "_last_albums_dir_mtime", 0.0)
    server._completed_albums.clear()
    server._INFLIGHT_PROXY_EVENTS.clear()

    svc = reset_content_safety_service_for_tests(tmp_path / "content_safety.json")
    server._ensure_content_safety_hooks_registered()
    # Ensure coalescer starts cleanly and is drained/stopped on teardown
    server._safety_maintenance_coalescer.shutdown(timeout=2.0)

    yield {
        "svc": svc,
        "tmp_path": tmp_path,
        "albums_dir": albums_dir,
        "videos_dir": videos_dir,
        "cache_dir": cache_dir,
    }

    server._safety_maintenance_coalescer.shutdown(timeout=2.0)
    server._completed_albums.clear()
    server._INFLIGHT_PROXY_EVENTS.clear()
    reset_content_safety_service_for_tests(tmp_path / "cleanup.json")


def test_override_and_batch_respond_fast_and_coalesce_burst(prod_safety_env, monkeypatch: pytest.MonkeyPatch):
    svc: ContentSafetyService = prod_safety_env["svc"]
    calls: list[dict[str, Any]] = []
    calls_lock = threading.Lock()
    reconcile_done = threading.Event()

    def _slow_reconcile(albums=None, videos=None, entity_type=None, entity_ids=None):
        time.sleep(0.35)
        with calls_lock:
            calls.append({"entity_type": entity_type, "entity_ids": list(entity_ids or [])})
            if len(calls) >= 1:
                reconcile_done.set()

    monkeypatch.setattr(server, "_reconcile_safety_os_files", _slow_reconcile)
    # Turn Safe Mode ON first and wait for initial toggle reconcile to finish
    svc.toggle(True)
    assert _wait_until(lambda: len(calls) >= 1, timeout=3.0)
    with calls_lock:
        calls.clear()
    reconcile_done.clear()

    with TestClient(server.app) as _startup_noop:
        # Drain any startup background reconcile before testing override/batch coalescing
        time.sleep(0.45)
    with calls_lock:
        calls.clear()
    reconcile_done.clear()

    client = TestClient(server.app)
    # Single override must return in <100ms without waiting for 350ms reconcile
    t0 = time.perf_counter()
    r1 = client.put(
        "/api/content-safety/override",
        json={"entityType": "videos", "entityId": "vid_single", "state": "nsfw"},
    )
    dt_single_ms = (time.perf_counter() - t0) * 1000.0
    assert r1.status_code == 200
    assert dt_single_ms < 100.0, f"Single override took {dt_single_ms:.1f}ms"

    # Batch of 50 videos must also return in <100ms without waiting for reconcile
    batch_ids = [f"vid_batch_{i}" for i in range(50)]
    t1 = time.perf_counter()
    r2 = client.put(
        "/api/content-safety/overrides/batch",
        json={"entityType": "videos", "entityIds": batch_ids, "state": "nsfw"},
    )
    dt_batch_ms = (time.perf_counter() - t1) * 1000.0
    assert r2.status_code == 200
    assert dt_batch_ms < 100.0, f"Batch(50) override took {dt_batch_ms:.1f}ms"

    assert _wait_until(lambda: reconcile_done.is_set(), timeout=3.0)
    time.sleep(0.45)
    # Single + 50 (>50 combined) must coalesce cleanly into 1 full reconcile execution
    with calls_lock:
        assert len(calls) == 1, f"Expected 1 coalesced reconcile, got {len(calls)}: {calls}"

    # Burst of 10 overrides in rapid succession -> coalesced into 1 targeted reconcile
    with calls_lock:
        calls.clear()
    reconcile_done.clear()
    for i in range(10):
        rb = client.put(
            "/api/content-safety/override",
            json={"entityType": "videos", "entityId": f"vid_burst_{i}", "state": "nsfw"},
        )
        assert rb.status_code == 200
    assert _wait_until(lambda: reconcile_done.is_set(), timeout=3.0)
    time.sleep(0.45)
    with calls_lock:
        assert len(calls) == 1, f"Expected 1 coalesced burst reconcile, got {len(calls)}: {calls}"
        assert calls[0]["entity_type"] == "videos"
        assert len(calls[0]["entity_ids"]) == 10


@pytest.mark.asyncio
async def test_sse_strips_internal_underscore_metadata(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("IMAGEX_TEST_MODE", "1")
    svc = reset_content_safety_service_for_tests(tmp_path / "content_safety.json")
    captured_hook: list[dict[str, Any]] = []
    svc.register_state_change_hook(lambda evt: captured_hook.append(evt))

    q = svc.subscribe_events()
    try:
        svc.set_override("videos", "secret_vid_1", "nsfw")
        assert captured_hook
        assert captured_hook[-1].get("_entityType") == "videos"
        assert captured_hook[-1].get("_entityIds") == ["secret_vid_1"]
        assert captured_hook[-1].get("_state") == "nsfw"

        sse_evt = await asyncio.wait_for(q.get(), timeout=1.0)
        assert not any(k.startswith("_") for k in sse_evt.keys()), f"SSE leaked internal keys: {sse_evt}"
        assert "_entityIds" not in sse_evt
    finally:
        svc.unsubscribe_events(q)
        reset_content_safety_service_for_tests(tmp_path / "cleanup.json")


@pytest.mark.asyncio
async def test_real_concurrency_while_reconcile_sleeps_in_background(
    prod_safety_env,
    monkeypatch: pytest.MonkeyPatch,
):
    started = threading.Event()
    finished = threading.Event()

    def _sleeping_reconcile(albums=None, videos=None, entity_type=None, entity_ids=None):
        started.set()
        time.sleep(1.5)
        finished.set()

    monkeypatch.setattr(server, "_reconcile_safety_os_files", _sleeping_reconcile)

    from fastapi import FastAPI
    from src.server.music_router import create_music_router

    music_app = FastAPI()
    music_app.include_router(
        create_music_router(
            prod_safety_env["tmp_path"] / "music",
            None,
            lambda: False,
            desktop_host=True,
        )
    )

    transport = httpx.ASGITransport(app=server.app)
    music_transport = httpx.ASGITransport(app=music_app)
    async with (
        httpx.AsyncClient(
            transport=transport,
            base_url="http://localhost",
            headers={"origin": "http://localhost"},
        ) as client,
        httpx.AsyncClient(
            transport=music_transport,
            base_url="http://localhost",
            headers={"origin": "http://localhost"},
        ) as music_client,
    ):
        reg = await music_client.post(
            "/api/music/devices/register",
            json={"device_id": "dev_conc_001", "label": "Desktop", "kind": "desktop"},
        )
        assert reg.status_code == 200

        # Trigger background reconcile via Safe Mode toggle ON
        tog = await client.post("/api/content-safety/toggle", json={"enabled": True})
        assert tog.status_code == 200
        assert await asyncio.to_thread(started.wait, 2.0) is True
        assert not finished.is_set()

        async def _timed_req(c: httpx.AsyncClient, method: str, path: str, **kwargs):
            t0 = time.perf_counter()
            resp = await c.request(method, path, **kwargs)
            return path, resp.status_code, (time.perf_counter() - t0) * 1000.0

        results = await asyncio.gather(
            _timed_req(client, "GET", "/api/content-safety/status"),
            _timed_req(
                music_client,
                "POST",
                "/api/music/devices/heartbeat",
                json={"device_id": "dev_conc_001", "is_playing": True, "position_sec": 5.0},
            ),
            _timed_req(client, "GET", "/api/notifications/feed"),
            _timed_req(client, "GET", "/api/profile-hub/library/state"),
        )
        assert not finished.is_set(), "Background reconcile should still be sleeping during concurrent probes"
        for path, status, ms in results:
            assert status == 200, f"{path} returned {status}"
            assert ms < 100.0, f"{path} took {ms:.1f}ms while reconcile ran in background"

    assert _wait_until(finished.is_set, timeout=3.0)


def test_persist_latest_no_write_race_under_20_threads(tmp_path: Path):
    state_path = tmp_path / "content_safety.json"
    svc = ContentSafetyService(state_path)
    errors: list[BaseException] = []
    barrier = threading.Barrier(20)

    def _worker(idx: int) -> None:
        try:
            barrier.wait(timeout=5.0)
            svc.set_override("videos", f"race_vid_{idx}", "nsfw" if idx % 2 == 0 else "sfw")
            svc._persist_latest()
        except BaseException as exc:
            errors.append(exc)

    with ThreadPoolExecutor(max_workers=20) as ex:
        futs = [ex.submit(_worker, i) for i in range(20)]
        for f in futs:
            f.result(timeout=10.0)

    assert not errors, f"Concurrent _persist_latest errors: {errors}"
    leftover_tmps = list(tmp_path.glob("*.tmp"))
    assert leftover_tmps == [], f"Leftover temp files: {leftover_tmps}"

    persisted = json.loads(state_path.read_text(encoding="utf-8"))
    saved_videos = persisted["overrides"]["videos"]
    assert len(saved_videos) == 20
    for i in range(20):
        expected = "nsfw" if i % 2 == 0 else "sfw"
        assert saved_videos[f"race_vid_{i}"] == expected


def test_pin_throttle_no_bypass_under_concurrent_scrypt(tmp_path: Path):
    svc = ContentSafetyService(tmp_path / "content_safety.json")
    svc.update_config(new_pin="4321")
    svc.toggle(True)

    invalid_count = 0
    throttled_count = 0
    success_count = 0
    count_lock = threading.Lock()
    barrier = threading.Barrier(10)

    def _attempt(pin_val: str) -> None:
        nonlocal invalid_count, throttled_count, success_count
        barrier.wait(timeout=5.0)
        try:
            svc.toggle(False, pin=pin_val)
            with count_lock:
                success_count += 1
        except InvalidPinError:
            with count_lock:
                invalid_count += 1
        except PinThrottledError:
            with count_lock:
                throttled_count += 1

    with ThreadPoolExecutor(max_workers=10) as ex:
        futs = [ex.submit(_attempt, "0000") for _ in range(10)]
        for f in futs:
            f.result(timeout=15.0)

    assert success_count == 0
    assert invalid_count == 5, f"Expected strictly 5 invalid attempts before throttle, got {invalid_count}"
    assert throttled_count == 5, f"Expected 5 throttled attempts, got {throttled_count}"

    # Correct PIN must also be rejected while throttle window is active
    with pytest.raises(PinThrottledError):
        svc.toggle(False, pin="4321")


def test_fail_closed_allowlist_transitions_on_override_and_toggle(prod_safety_env):
    svc: ContentSafetyService = prod_safety_env["svc"]
    albums_dir: Path = prod_safety_env["albums_dir"]
    rescued_url = "https://cdn.portal.example/rescued/pic1.jpg"
    alb_id = "alb_rescue_1"

    album_payload = {
        "session_id": alb_id,
        "album_id": alb_id,
        "title": "Beach Trip",
        "source_page": "https://portal.example/a/1",
        "folder": "Geral",
        "images": [{"position": 1, "original_url": rescued_url, "thumbnail_url": rescued_url}],
    }
    (albums_dir / f"{alb_id}.json").write_text(json.dumps(album_payload), encoding="utf-8")
    server._completed_albums[alb_id] = album_payload
    server._load_albums_from_disk = server._load_albums_from_disk  # keep real loader
    svc.record_learned_domain("portal.example", verdict="nsfw", reason="html_rta_meta")
    svc.set_override("albums", alb_id, "sfw")

    # False -> True with sfw override keeps rescue working synchronously
    svc.toggle(True)
    assert rescued_url in svc._safe_asset_urls
    assert svc.classify_url(rescued_url, allow_safe_asset_rescue=True).is_nsfw is False

    # Marking NSFW while Safe Mode is active removes rescued URL immediately
    svc.set_override("albums", alb_id, "nsfw")
    assert rescued_url not in svc._safe_asset_urls
    assert svc.classify_url(rescued_url, allow_safe_asset_rescue=True).is_nsfw is True


def test_os_file_hider_surgical_rehide_and_escalation(tmp_path: Path):
    data_dir = tmp_path / "data"
    config_dir = tmp_path / "config"
    videos_dir = data_dir / "videos"
    geral_dir = videos_dir / "Geral"
    dedicated_dir = videos_dir / "CreatorDed"
    thumbs_dir = videos_dir / ".thumbnails"
    for d in (geral_dir, dedicated_dir, thumbs_dir, config_dir):
        d.mkdir(parents=True, exist_ok=True)

    vid_a = geral_dir / "a.mp4"
    vid_a.write_bytes(b"aaa")
    vid_ded = dedicated_dir / "d.mp4"
    vid_ded.write_bytes(b"ddd")
    unrelated = geral_dir / "unrelated.mp4"
    unrelated.write_bytes(b"uuu")
    unrelated_key = str(unrelated.resolve())

    svc = ContentSafetyService(data_dir / "content_safety.json")
    svc.record_learned_domain("portal.example", verdict="nsfw", reason="html_rta_meta")
    svc.set_os_hidden_paths({unrelated_key: 0x02})
    svc.toggle(True)

    videos = [
        {"id": "va", "folder": "Geral", "rel_path": "Geral/a.mp4", "source_url": "https://portal.example/v/a"},
        {"id": "vd", "folder": "CreatorDed", "rel_path": "CreatorDed/d.mp4", "source_url": "https://portal.example/v/d"},
    ]

    # 1. Surgical path on generic folder does NOT escalate and does NOT drop unrelated key
    res_surg = os_file_hider.reconcile_os_hidden_targets(
        svc,
        data_dir=data_dir,
        config_dir=config_dir,
        videos_dir=videos_dir,
        entity_type="videos",
        entity_ids=["va"],
        albums=[],
        videos=videos,
    )
    assert res_surg["escalated"] == 0
    hidden_after = svc.get_os_hidden_paths()
    assert unrelated_key in hidden_after
    if os_file_hider.is_os_hiding_supported():
        assert res_surg["hidden"] >= 1
        assert str(vid_a.resolve()) in hidden_after

        # 2. clear_os_hidden_before_write marks path so next reconcile re-hides it
        os_file_hider.clear_os_hidden_before_write(vid_a)
        vid_a.write_bytes(b"aaa-rewritten")
        if os_file_hider.get_os_platform_kind() == "windows":
            attrs_cleared = os_file_hider.get_win_attributes(vid_a) or 0
            assert not (attrs_cleared & os_file_hider.FILE_ATTRIBUTE_HIDDEN)
        os_file_hider.reconcile_os_hidden_files(
            svc,
            data_dir=data_dir,
            config_dir=config_dir,
            videos_dir=videos_dir,
            albums=[],
            videos=videos,
            trash_items=[],
            favorite_profiles=[],
            creator_folder_map={},
        )
        if os_file_hider.get_os_platform_kind() == "windows":
            attrs_rehidden = os_file_hider.get_win_attributes(vid_a) or 0
            assert attrs_rehidden & os_file_hider.FILE_ATTRIBUTE_HIDDEN

    # 3. Dedicated folder escalates to full reconcile
    res_esc_ded = os_file_hider.reconcile_os_hidden_targets(
        svc,
        data_dir=data_dir,
        config_dir=config_dir,
        videos_dir=videos_dir,
        entity_type="videos",
        entity_ids=["vd"],
        albums=[],
        videos=videos,
    )
    assert res_esc_ded["escalated"] == 1

    # 4. Parent dir already in prev_hidden escalates to full reconcile
    cur_hidden = svc.get_os_hidden_paths()
    cur_hidden[str(geral_dir.resolve())] = 0x02
    svc.set_os_hidden_paths(cur_hidden)
    res_esc_parent = os_file_hider.reconcile_os_hidden_targets(
        svc,
        data_dir=data_dir,
        config_dir=config_dir,
        videos_dir=videos_dir,
        entity_type="videos",
        entity_ids=["va"],
        albums=[],
        videos=videos,
    )
    assert res_esc_parent["escalated"] == 1


@pytest.mark.asyncio
async def test_proxy_image_youtube_404_fallback_and_cache(prod_safety_env, monkeypatch: pytest.MonkeyPatch):
    cache_dir: Path = prod_safety_env["cache_dir"]
    orig_url = "https://i.ytimg.com/vi/dQw4w9WgXcQ/hq720_custom_1.jpg?sqp=abc123&rs=xyz789"
    orig_hash = hashlib.sha256(orig_url.encode("utf-8")).hexdigest()
    valid_jpeg = _make_valid_jpeg_bytes()
    requested_urls: list[str] = []
    mode = {"allow_hqdefault": True}

    class _FakeAsyncClient:
        is_closed = False

        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        async def get(self, url: str, headers=None):
            requested_urls.append(url)
            if mode["allow_hqdefault"] and url == "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg":
                return httpx.Response(200, content=valid_jpeg, headers={"content-type": "image/jpeg"})
            return httpx.Response(404, content=b"not found", headers={"content-type": "text/plain"})

    real_async_client = httpx.AsyncClient
    monkeypatch.setattr(server, "_IMAGE_PROXY_CLIENT", None)
    monkeypatch.setattr(server.httpx, "AsyncClient", _FakeAsyncClient)

    transport = httpx.ASGITransport(app=server.app)
    async with real_async_client(transport=transport, base_url="http://localhost") as client:
        r1 = await client.get("/api/proxy-image", params={"url": orig_url})
        assert r1.status_code == 200
        assert r1.headers.get("cache-control") == "private, no-cache"
        assert r1.content == valid_jpeg
        # Query string stripped on fallback candidates
        assert "https://i.ytimg.com/vi/dQw4w9WgXcQ/sddefault.jpg" in requested_urls
        assert "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg" in requested_urls
        assert all("sqp=" not in u for u in requested_urls[1:])

        meta_path = cache_dir / f"{orig_hash}.meta.json"
        bin_path = cache_dir / f"{orig_hash}.bin"
        assert meta_path.is_file() and bin_path.is_file()
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        assert meta["fallback_url"] == "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg"

        # Second call served from disk cache under original url_hash
        before_count = len(requested_urls)
        r2 = await client.get("/api/proxy-image", params={"url": orig_url})
        assert r2.status_code == 200
        assert r2.headers.get("cache-control") == "private, no-cache"
        assert len(requested_urls) == before_count

        # All candidates 404 -> 404 with private, max-age=300
        mode["allow_hqdefault"] = False
        miss_url = "https://i.ytimg.com/vi/AbCdEf12345/hq720_custom_2.jpg?sqp=dead&rs=gone"
        r3 = await client.get("/api/proxy-image", params={"url": miss_url})
        assert r3.status_code == 404
        assert r3.headers.get("cache-control") == "private, max-age=300"


@pytest.mark.asyncio
async def test_host_quota_governor_local_timeout_backoff_and_no_youtube_double_count(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
):
    store = NotificationsStore(tmp_path)
    gov = HostQuotaGovernor(store)
    now = datetime(2026, 12, 27, 15, 0, 0, tzinfo=timezone.utc)

    # Local timeout (status_code=None) uses short gradual ladder
    local_steps = [gov.record_error("timeout.example", status_code=None, now=now) for _ in range(6)]
    assert local_steps == [30, 60, 120, 300, 900, 3600]

    # Real HTTP 503 preserves circuit breaker threshold (0, 0, 900, 1800, 3600, 14400)
    http_steps = [gov.record_error("http503.example", status_code=503, now=now) for _ in range(6)]
    assert http_steps == [0, 0, 900, 1800, 3600, 14400]

    # YouTube lookup timeout recorded inside _conditional_get MUST NOT double-count in poll_creator_watch
    monkeypatch.setattr(np_mod, "get_host_quota_governor", lambda: gov)
    monkeypatch.setattr(creator_watch_adapters, "get_host_quota_governor", lambda: gov)

    async def _fake_lookup(url: str, *, client=None, known_channel_id: str = "", cookies=None):
        gov.record_error("www.youtube.com", status_code=None, now=now)
        creator_watch_adapters._LAST_CONDITIONAL_GET_ERROR_RECORDED.set(True)
        return "", 0, "timeout"

    monkeypatch.setattr(creator_watch_adapters, "_resolve_youtube_channel_id_with_status", _fake_lookup)
    fetch_res = await creator_watch_adapters.fetch_youtube_atom(
        "https://www.youtube.com/@SlowChannelTest",
        known_channel_id="",
    )
    assert fetch_res.error_recorded is True
    assert fetch_res.http_status == 0

    svc = NotificationsService(data_dir=tmp_path)
    target_url = "https://www.youtube.com/@SlowChannelTest"
    svc.store.upsert_target(
        target_url,
        kind="creator",
        url_or_id=target_url,
        display_name="Slow Channel",
        source="youtube",
        adapter="youtube_atom",
        tier="tier_a",
        is_nsfw=False,
    )
    target = svc.store.get_target(target_url)
    assert target is not None

    monkeypatch.setattr(np_mod, "fetch_creator_recent_items", lambda *a, **kw: _async_return(fetch_res))
    await np_mod.poll_creator_watch(svc, target)

    row = store.get_host_quota("youtube.com")
    assert row is not None
    assert row["consecutive_errors"] == 1, f"Expected 1 error (no double-count), got {row['consecutive_errors']}"


async def _async_return(val):
    return val
