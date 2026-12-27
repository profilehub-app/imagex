from hashlib import sha256
from io import BytesIO

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from src.server.music_router import create_music_router
from src.server.music_sources.cover_guard import (
    CoverRejectedError,
    MAX_INPUT_BYTES,
    is_trusted_cover_host,
    validate_cover_url,
)


def _make_image_bytes(fmt: str, size: tuple[int, int] = (64, 64), color: str = "navy") -> bytes:
    buf = BytesIO()
    Image.new("RGB", size, color).save(buf, format=fmt)
    return buf.getvalue()


def _make_avif_stub() -> bytes:
    return b"\x00\x00\x00\x1cftypavif\x00\x00\x00\x00mif1avif" + b"\x00" * 32


def _make_app(tmp_path, *, safe_mode_fn=lambda: False, desktop_host: bool = True) -> FastAPI:
    app = FastAPI()
    app.include_router(create_music_router(tmp_path, None, safe_mode_fn, desktop_host=desktop_host))
    return app


def _patch_async_client(monkeypatch, handler):
    real_async_client = httpx.AsyncClient
    captured_kwargs = []

    def factory(**kwargs):
        captured_kwargs.append(kwargs)
        return real_async_client(transport=httpx.MockTransport(handler), **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", factory)
    return captured_kwargs


def test_cover_guard_accepts_spotify_cover_hosts_and_keeps_blocks():
    trusted = [
        "https://i.scdn.co/image/ab67616d0000b2730123456789abcdef01234567",
        "https://mosaic.scdn.co/640/ab67616d00001e02aaaa",
        "https://lineup-images.scdn.co/ab67706c0000da84bbbb",
        "https://seeded-session-images.scdn.co/v1/img/artist/abc/en",
        "https://newjams-images.scdn.co/v3/discover-weekly/xyz/image",
        "https://t.scdn.co/images/3099b3803ad9496896c43f22fe9be8c4.png",
        "https://image-cdn-fa.spotifycdn.com/image/ab67706c0000da84cccc",
        "https://image-cdn-ak.spotifycdn.com/image/ab67706c0000da84dddd",
    ]
    for url in trusted:
        assert validate_cover_url(url, require_trusted_host=True) == url

    assert is_trusted_cover_host("image-cdn-fa.spotifycdn.com")
    assert not is_trusted_cover_host("spotifycdn.com")
    assert not is_trusted_cover_host("image-cdn-fa.spotifycdn.com.evil.example")
    assert not is_trusted_cover_host("sub.domain.spotifycdn.com")

    blocked = [
        "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
        "https://img.youtube.com/vi/dQw4w9WgXcQ/0.jpg",
        "http://i.scdn.co/image/ab67616d0000b273",
        "https://127.0.0.1/image/abc.jpg",
        "https://10.0.0.1/image/abc.jpg",
        "https://192.168.1.25/image/abc.jpg",
        "https://evil.example/cover.jpg",
    ]
    for url in blocked:
        with pytest.raises(CoverRejectedError):
            validate_cover_url(url, require_trusted_host=True)


@pytest.mark.parametrize(
    "cover_url,payload,content_type,expected_mime,expected_ext",
    [
        (
            "https://i.scdn.co/image/ab67616d0000b2730123456789abcdef01234567",
            _make_image_bytes("JPEG"),
            "image/jpeg",
            "image/jpeg",
            "jpg",
        ),
        (
            "https://image-cdn-fa.spotifycdn.com/image/ab67706c0000da84cccc",
            _make_image_bytes("PNG"),
            "image/png",
            "image/png",
            "png",
        ),
        (
            "https://mosaic.scdn.co/640/ab67616d00001e02aaaa",
            _make_image_bytes("WEBP"),
            "image/webp",
            "image/webp",
            "webp",
        ),
        (
            "https://t.scdn.co/images/sample-avif",
            _make_avif_stub(),
            "image/avif",
            "image/avif",
            "avif",
        ),
    ],
)
def test_external_cover_proxy_accepts_spotify_cdns_and_caches_on_disk(
    tmp_path, monkeypatch, cover_url, payload, content_type, expected_mime, expected_ext
):
    calls = []

    def handler(request):
        calls.append(str(request.url))
        return httpx.Response(200, content=payload, headers={"Content-Type": content_type})

    client_kwargs = _patch_async_client(monkeypatch, handler)
    app = _make_app(tmp_path)

    with TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 51000)) as client:
        first = client.get("/api/music/metadata/external-cover", params={"url": cover_url})
        second = client.get("/api/music/metadata/external-cover", params={"url": cover_url})

    assert first.status_code == 200
    assert first.content == payload
    assert first.headers["content-type"] == expected_mime
    assert first.headers["cache-control"] == "private, max-age=86400"
    assert first.headers["x-content-type-options"] == "nosniff"

    assert second.status_code == 200
    assert second.content == payload
    assert second.headers["content-type"] == expected_mime
    assert second.headers["cache-control"] == "private, max-age=86400"
    assert second.headers["x-content-type-options"] == "nosniff"

    assert calls == [cover_url]
    assert client_kwargs[0]["follow_redirects"] is False
    assert client_kwargs[0]["trust_env"] is False
    assert client_kwargs[0]["timeout"] == 8.0

    digest = sha256(cover_url.encode("utf-8")).hexdigest()
    cached_file = tmp_path / "covers" / "ext_cache" / f"{digest}.{expected_ext}"
    assert cached_file.is_file()
    assert cached_file.read_bytes() == payload


@pytest.mark.parametrize(
    "bad_url",
    [
        "",
        "https://i.ytimg.com/vi/abc123def45/hqdefault.jpg",
        "https://127.0.0.1/cover.jpg",
        "https://10.0.0.5/cover.jpg",
        "https://192.168.1.10/cover.jpg",
        "http://i.scdn.co/image/ab67616d0000b273",
        "https://untrusted.example/cover.jpg",
        "https://image-cdn-fa.spotifycdn.com.evil.example/cover.jpg",
    ],
)
def test_external_cover_proxy_rejects_disallowed_urls_without_fetching(tmp_path, monkeypatch, bad_url):
    calls = []

    def handler(request):
        calls.append(str(request.url))
        return httpx.Response(200, content=_make_image_bytes("JPEG"), headers={"Content-Type": "image/jpeg"})

    _patch_async_client(monkeypatch, handler)
    app = _make_app(tmp_path)

    with TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 51000)) as client:
        res = client.get("/api/music/metadata/external-cover", params={"url": bad_url})

    assert res.status_code == 422
    assert calls == []


@pytest.mark.parametrize(
    "body,content_type",
    [
        (b"<!DOCTYPE html><html><body>Access denied</body></html>", "text/html"),
        (b"<!DOCTYPE html><html><body>Spoofed</body></html>", "image/jpeg"),
        (b'{"error":"blocked_by_waf"}', "application/json"),
        (b'<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>', "image/svg+xml"),
        (b"short", "image/jpeg"),
    ],
)
def test_external_cover_proxy_rejects_invalid_image_payloads_with_502(
    tmp_path, monkeypatch, body, content_type
):
    cover_url = "https://i.scdn.co/image/ab67616d0000b273badpayload0000"

    def handler(request):
        return httpx.Response(200, content=body, headers={"Content-Type": content_type})

    _patch_async_client(monkeypatch, handler)
    app = _make_app(tmp_path)

    with TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 51000)) as client:
        res = client.get("/api/music/metadata/external-cover", params={"url": cover_url})

    assert res.status_code == 502
    ext_cache = tmp_path / "covers" / "ext_cache"
    assert not ext_cache.exists() or list(ext_cache.iterdir()) == []


def test_external_cover_proxy_validates_redirects_and_size_limit(tmp_path, monkeypatch):
    jpeg = _make_image_bytes("JPEG")
    start_ok = "https://i.scdn.co/image/redirect-ok"
    target_ok = "https://mosaic.scdn.co/640/final-ok"
    start_bad = "https://i.scdn.co/image/redirect-bad"
    start_loop = "https://i.scdn.co/image/redirect-loop"
    start_big = "https://i.scdn.co/image/too-big"

    def handler(request):
        url = str(request.url)
        if url == start_ok:
            return httpx.Response(302, headers={"Location": target_ok})
        if url == target_ok:
            return httpx.Response(200, content=jpeg, headers={"Content-Type": "image/jpeg"})
        if url == start_bad:
            return httpx.Response(302, headers={"Location": "https://evil.example/cover.jpg"})
        if url.startswith(start_loop):
            step = int(request.url.params.get("step", "0"))
            return httpx.Response(302, headers={"Location": f"{start_loop}?step={step + 1}"})
        if url == start_big:
            return httpx.Response(
                200,
                content=b"\xff\xd8\xff" + b"\x00" * (MAX_INPUT_BYTES + 16),
                headers={"Content-Type": "image/jpeg"},
            )
        return httpx.Response(404)

    _patch_async_client(monkeypatch, handler)
    app = _make_app(tmp_path)

    with TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 51000)) as client:
        assert client.get("/api/music/metadata/external-cover", params={"url": start_ok}).status_code == 200
        assert client.get("/api/music/metadata/external-cover", params={"url": start_bad}).status_code == 422
        assert client.get("/api/music/metadata/external-cover", params={"url": start_loop}).status_code == 502
        assert client.get("/api/music/metadata/external-cover", params={"url": start_big}).status_code == 502


def test_external_cover_proxy_blocks_in_safe_mode_and_requires_pairing(tmp_path, monkeypatch):
    state = {"locked": False}
    jpeg = _make_image_bytes("JPEG")
    cover_url = "https://i.scdn.co/image/safe-mode-check"
    calls = []

    def handler(request):
        calls.append(str(request.url))
        if request.url.path.endswith("mid-fetch"):
            state["locked"] = True
        return httpx.Response(200, content=jpeg, headers={"Content-Type": "image/jpeg"})

    _patch_async_client(monkeypatch, handler)
    app = _make_app(tmp_path, safe_mode_fn=lambda: state["locked"], desktop_host=True)

    with TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 51000)) as client:
        # Warm cache while Safe Mode is off
        assert client.get("/api/music/metadata/external-cover", params={"url": cover_url}).status_code == 200
        assert len(calls) == 1

        # Flip Safe Mode on mid-fetch -> 403 and no cache write
        mid_url = "https://i.scdn.co/image/mid-fetch"
        mid_res = client.get("/api/music/metadata/external-cover", params={"url": mid_url})
        assert mid_res.status_code == 403
        mid_digest = sha256(mid_url.encode("utf-8")).hexdigest()
        assert not (tmp_path / "covers" / "ext_cache" / f"{mid_digest}.jpg").exists()

        # Already cached cover is also blocked while Safe Mode is on
        blocked = client.get("/api/music/metadata/external-cover", params={"url": cover_url})
        assert blocked.status_code == 403

        # Turn Safe Mode off and enable LAN pairing -> second client gets 401 until paired
        state["locked"] = False
        assert client.put(
            "/api/music/lan/access",
            headers={"Origin": "http://127.0.0.1"},
            json={"requires_pairing": True},
        ).status_code == 200
        pair_token = client.post(
            "/api/music/lan/pairing-code",
            headers={"Origin": "http://127.0.0.1"},
        ).json()["token"]

        with TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.2", 51001)) as guest:
            assert guest.get("/api/music/metadata/external-cover", params={"url": cover_url}).status_code == 401
            assert guest.post(
                "/api/music/lan/pair",
                headers={"Origin": "http://127.0.0.1"},
                json={"token": pair_token},
            ).status_code == 200
            paired = guest.get("/api/music/metadata/external-cover", params={"url": cover_url})
            assert paired.status_code == 200
            assert paired.content == jpeg
