"""Tests for offline photo album image endpoint: write-through cache, single-flight, 429/503/504, WinError 32."""

from __future__ import annotations

import asyncio
import hashlib
from io import BytesIO
import json
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
import httpx
from PIL import Image

from src.core.models import Album, AlbumImage
from src.server import server
from src.server.content_safety_service import ContentSafetyService


def _png_bytes(color: str = "red") -> bytes:
    buf = BytesIO()
    Image.new("RGB", (32, 32), color).save(buf, "PNG")
    return buf.getvalue()


def _setup_app(tmp_path: Path, monkeypatch, url: str = "https://cdn.example.com/album/1.png"):
    cache_dir = tmp_path / "img_cache"
    cache_dir.mkdir(parents=True, exist_ok=True)
    cs = ContentSafetyService(tmp_path / "cs.json")
    monkeypatch.setattr(server, "_IMAGE_CACHE_DIR", str(cache_dir))
    monkeypatch.setattr(server, "get_content_safety_service", lambda: cs)
    monkeypatch.setattr(server, "_INFLIGHT_PROXY_EVENTS", {})
    album = Album(
        album_id="sess_test_1",
        title="Test Album",
        original_title="Test Album",
        folder="test",
        source_page="https://safe.example.com/thread/1",
        cover_image_url=url,
        images=[
            AlbumImage(
                id="img-1",
                position=0,
                original_url=url,
                thumbnail_url=url,
                source_page="https://safe.example.com/thread/1",
                title="Photo 1",
            )
        ],
    )
    monkeypatch.setattr(server, "_completed_albums", {"sess_test_1": album})
    monkeypatch.setattr(server, "_load_albums_from_disk", lambda: None)

    app = FastAPI()
    app.add_api_route("/api/albums/{session_id}/offline", server.get_offline_photo_album, methods=["GET"])
    app.add_api_route("/api/albums/{session_id}/offline/{photo_id}", server.get_offline_photo_album_image, methods=["GET"])
    return TestClient(app), cache_dir


def test_write_through_cache_hit_and_no_tmp_left(tmp_path: Path, monkeypatch):
    url = "https://cdn.example.com/album/write_through.png"
    client, cache_dir = _setup_app(tmp_path, monkeypatch, url)
    png = _png_bytes("green")
    calls = {"n": 0}

    class FakeHttp:
        async def get(self, *_args, **_kwargs):
            calls["n"] += 1
            return httpx.Response(200, content=png, headers={"Content-Type": "image/png", "ETag": '"e1"'})

    monkeypatch.setattr(server, "get_image_proxy_client", lambda: FakeHttp())

    manifest = client.get("/api/albums/sess_test_1/offline").json()
    pid = manifest["photos"][0]["id"]
    rev = manifest["revision"]

    r1 = client.get(f"/api/albums/sess_test_1/offline/{pid}?revision={rev}")
    assert r1.status_code == 200
    assert r1.headers.get("cache-control") == "private, no-store"
    assert calls["n"] == 1

    url_hash = hashlib.sha256(url.encode("utf-8")).hexdigest()
    meta_path = cache_dir / f"{url_hash}.meta.json"
    bin_path = cache_dir / f"{url_hash}.bin"
    assert bin_path.is_file()
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    assert meta["media_type"] == "image/png"
    assert meta["etag"] == '"e1"'
    assert "created_at" in meta
    assert list(cache_dir.glob("*.tmp")) == []

    # 2nd request serves from cache without hitting FakeHttp
    r2 = client.get(f"/api/albums/sess_test_1/offline/{pid}?revision={rev}")
    assert r2.status_code == 200
    assert calls["n"] == 1


def test_preserves_429_503_504_and_invalid_html_never_caches(tmp_path: Path, monkeypatch):
    url = "https://cdn.example.com/album/status_test.png"
    client, cache_dir = _setup_app(tmp_path, monkeypatch, url)
    manifest = client.get("/api/albums/sess_test_1/offline").json()
    pid = manifest["photos"][0]["id"]
    rev = manifest["revision"]

    # 429 returns immediately with Retry-After (no backend sleep loop)
    class Fake429:
        calls = 0

        async def get(self, *_a, **_kw):
            self.calls += 1
            return httpx.Response(429, headers={"Retry-After": "7"})

    f429 = Fake429()
    monkeypatch.setattr(server, "get_image_proxy_client", lambda: f429)
    r429 = client.get(f"/api/albums/sess_test_1/offline/{pid}?revision={rev}")
    assert r429.status_code == 429
    assert r429.json()["detail"] == "offline_photo_origin_rate_limited"
    assert r429.headers["retry-after"] == "7"
    assert f429.calls == 1

    # 503 preserved
    class Fake503:
        async def get(self, *_a, **_kw):
            return httpx.Response(503, headers={"Retry-After": "5"})

    monkeypatch.setattr(server, "get_image_proxy_client", lambda: Fake503())
    with patch("src.server.server.asyncio.sleep"):
        r503 = client.get(f"/api/albums/sess_test_1/offline/{pid}?revision={rev}")
    assert r503.status_code == 503
    assert r503.json()["detail"] == "offline_photo_origin_unavailable"
    assert r503.headers["retry-after"] == "5"

    # 504 preserved
    class Fake504:
        async def get(self, *_a, **_kw):
            return httpx.Response(504)

    monkeypatch.setattr(server, "get_image_proxy_client", lambda: Fake504())
    with patch("src.server.server.asyncio.sleep"):
        r504 = client.get(f"/api/albums/sess_test_1/offline/{pid}?revision={rev}")
    assert r504.status_code == 504
    assert r504.json()["detail"] == "offline_photo_origin_timeout"

    # HTML 200 rejected and never written to cache
    class FakeHtml:
        async def get(self, *_a, **_kw):
            return httpx.Response(200, content=b"<html>blocked</html>", headers={"Content-Type": "text/html"})

    monkeypatch.setattr(server, "get_image_proxy_client", lambda: FakeHtml())
    r_html = client.get(f"/api/albums/sess_test_1/offline/{pid}?revision={rev}")
    assert r_html.status_code == 502
    assert r_html.json()["detail"] == "offline_photo_original_invalid"
    assert list(cache_dir.glob("*.bin")) == []


def test_single_flight_and_winerror_32_still_returns_200(tmp_path: Path, monkeypatch):
    url = "https://cdn.example.com/album/concurrent.png"
    client, _ = _setup_app(tmp_path, monkeypatch, url)
    manifest = client.get("/api/albums/sess_test_1/offline").json()
    pid = manifest["photos"][0]["id"]
    rev = manifest["revision"]
    png = _png_bytes("purple")
    calls = {"n": 0}

    class FakeSlowOk:
        async def get(self, *_a, **_kw):
            calls["n"] += 1
            await asyncio.sleep(0.08)
            return httpx.Response(200, content=png, headers={"Content-Type": "image/png"})

    monkeypatch.setattr(server, "get_image_proxy_client", lambda: FakeSlowOk())

    async def run_two():
        from starlette.requests import Request

        req = Request({"type": "http", "method": "GET", "path": "/", "headers": []})
        return await asyncio.gather(
            server.get_offline_photo_album_image("sess_test_1", pid, rev, req),
            server.get_offline_photo_album_image("sess_test_1", pid, rev, req),
        )

    r1, r2 = asyncio.run(run_two())
    assert r1.status_code == 200 and r2.status_code == 200
    assert calls["n"] == 1
    assert server._INFLIGHT_PROXY_EVENTS == {}

    # Even if cache write raises WinError 32 permanently, HTTP 200 image is still returned.
    url2 = "https://cdn.example.com/album/winerr.png"
    client2, _ = _setup_app(tmp_path / "c2", monkeypatch, url2)
    m2 = client2.get("/api/albums/sess_test_1/offline").json()

    def always_locked(*_a, **_kw):
        err = PermissionError(32, "locked")
        err.winerror = 32
        raise err

    with patch("src.server.server.os.replace", side_effect=always_locked), patch("src.server.server.time.sleep"):
        r_ok = client2.get(f"/api/albums/sess_test_1/offline/{m2['photos'][0]['id']}?revision={m2['revision']}")
    assert r_ok.status_code == 200


def test_preserves_410_and_logs_structured_origin_failure(tmp_path: Path, monkeypatch, caplog):
    import logging

    url = "https://cdn.example.com/album/deleted_photo.jpg"
    client, _ = _setup_app(tmp_path, monkeypatch, url)
    manifest = client.get("/api/albums/sess_test_1/offline").json()
    pid = manifest["photos"][0]["id"]
    rev = manifest["revision"]

    class Fake404:
        async def get(self, *_a, **_kw):
            return httpx.Response(404)

    class Fake410:
        async def get(self, *_a, **_kw):
            return httpx.Response(410)

    caplog.set_level(logging.WARNING)
    monkeypatch.setattr(server, "get_image_proxy_client", lambda: Fake404())
    r404 = client.get(f"/api/albums/sess_test_1/offline/{pid}?revision={rev}")
    assert r404.status_code == 404
    assert r404.json()["detail"] == "offline_photo_original_unavailable"
    assert any(
        "offline_photo_origin_failed" in rec.message
        and "status=404" in rec.message
        and url in rec.message
        for rec in caplog.records
    )

    caplog.clear()
    monkeypatch.setattr(server, "get_image_proxy_client", lambda: Fake410())
    r410 = client.get(f"/api/albums/sess_test_1/offline/{pid}?revision={rev}")
    assert r410.status_code == 410
    assert r410.json()["detail"] == "offline_photo_original_unavailable"
    assert any(
        "offline_photo_origin_failed" in rec.message
        and "status=410" in rec.message
        and url in rec.message
        for rec in caplog.records
    )
