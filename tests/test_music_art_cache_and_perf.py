"""Empirical tests for editorial cover RAM LRU cache, coalescing, Safe Mode eviction & <15ms hits."""
from __future__ import annotations

import asyncio
from io import BytesIO
from pathlib import Path
import time

from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image
import pytest

from src.server.music_catalog_engine import MusicCatalogRegistry
from src.server.music_library import MusicLibrary
from src.server.music_router import create_music_router
from src.server.music_sources import youtube_music_catalog
from src.server.music_sources.youtube_music_catalog import YoutubeMusicCatalogProvider


def _make_png_bytes(color: tuple[int, int, int] = (24, 120, 220)) -> bytes:
    buf = BytesIO()
    Image.new("RGB", (64, 64), color).save(buf, format="PNG")
    return buf.getvalue()


class _FakeStreamResponse:
    def __init__(self, payload: bytes) -> None:
        self.status_code = 200
        self.headers: dict[str, str] = {}
        self._payload = payload

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        return False

    async def aiter_bytes(self):
        yield self._payload


class _FakeArtClient:
    def __init__(self, payload: bytes, counter: dict[str, int], delay_s: float = 0.0) -> None:
        self._payload = payload
        self._counter = counter
        self._delay_s = delay_s

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        return False

    def stream(self, method: str, url: str, headers=None):
        assert method == "GET"
        self._counter["upstream_calls"] += 1
        if self._delay_s > 0:
            time.sleep(self._delay_s)
        return _FakeStreamResponse(self._payload)


def _make_app(tmp_path: Path, safe_mode: dict[str, bool], registry: MusicCatalogRegistry) -> FastAPI:
    app = FastAPI()
    app.include_router(
        create_music_router(
            tmp_path / "music_data",
            None,
            lambda: safe_mode["locked"],
            catalog_registry=registry,
        )
    )
    return app


def test_editorial_art_ram_cache_coalescing_latency_and_safe_mode_eviction(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(
        youtube_music_catalog,
        "validate_editorial_art_url",
        lambda url, **_kwargs: url,
    )
    png = _make_png_bytes()
    counter = {"upstream_calls": 0}
    prov = YoutubeMusicCatalogProvider(
        lambda: MusicLibrary(tmp_path / "art_cache.sqlite3"),
        art_http_client_factory=lambda: _FakeArtClient(png, counter, delay_s=0.03),
    )
    art_id = prov.register_editorial_art("https://lh3.googleusercontent.com/example_cover_art", role="cover")
    assert art_id is not None

    async def _run_concurrent():
        return await asyncio.gather(*[prov.fetch_editorial_art(art_id, safety_generation=0) for _ in range(5)])

    # 5 concurrent requests coalesce to 1 single upstream fetch
    results = asyncio.run(_run_concurrent())
    assert len(results) == 5
    assert counter["upstream_calls"] == 1
    assert all(mime == "image/png" and len(body) > 0 for body, mime in results)

    # 5 sequential cache hits: 0 additional upstream calls and < 15ms each
    for _ in range(5):
        t0 = time.perf_counter()
        cached_bytes, cached_mime = asyncio.run(prov.fetch_editorial_art(art_id, safety_generation=0))
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        assert cached_mime == "image/png"
        assert len(cached_bytes) > 0
        assert elapsed_ms < 15.0, f"Cache hit took {elapsed_ms:.2f}ms (expected < 15ms)"
    assert counter["upstream_calls"] == 1

    # Router preserves Cache-Control: no-store while benefiting from RAM cache & Safe Mode generation eviction
    safe_mode = {"locked": False}
    reg = MusicCatalogRegistry()
    reg.register(prov)
    app = _make_app(tmp_path, safe_mode=safe_mode, registry=reg)
    client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 50000))

    r1 = client.get(f"/api/music/catalog/v1/youtube_music/art/{art_id}")
    assert r1.status_code == 200
    assert r1.headers["Cache-Control"] == "no-store"
    assert counter["upstream_calls"] == 1

    # Trigger Safe Mode lock -> blocked with 403 and safety_generation advances
    safe_mode["locked"] = True
    r_locked = client.get(f"/api/music/catalog/v1/youtube_music/art/{art_id}")
    assert r_locked.status_code == 403

    # Unlock Safe Mode -> previous cache generation was evicted, so upstream is re-fetched cleanly
    safe_mode["locked"] = False
    r_after_unlock = client.get(f"/api/music/catalog/v1/youtube_music/art/{art_id}")
    assert r_after_unlock.status_code == 200
    assert r_after_unlock.headers["Cache-Control"] == "no-store"
    assert counter["upstream_calls"] == 2
