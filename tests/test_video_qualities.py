import pytest
from fastapi.testclient import TestClient
from src.server.server import app

client = TestClient(app)

def test_video_qualities_hls():
    resp = client.get("/api/video-stream-qualities?url=https://example.com/stream/master.m3u8")
    assert resp.status_code == 200
    data = resp.json()
    assert data["is_hls"] is True
    assert data["qualities"] == []

def test_video_qualities_invalid():
    resp = client.get("/api/video-stream-qualities?url=invalid-url")
    assert resp.status_code == 200
    data = resp.json()
    assert data["is_hls"] is False
    assert data["qualities"] == []

def test_proxy_video_stream_with_height_param(monkeypatch):
    import httpx
    # Verify proxy_video_stream accepts height without 422 Unprocessable Entity
    async def mock_send(self, req, **kwargs):
        return httpx.Response(200, headers={"content-type": "video/mp4", "content-length": "100"}, content=b"fake video data")

    monkeypatch.setattr(httpx.AsyncClient, "send", mock_send)
    resp = client.get("/api/proxy-video-stream?url=https://example.com/video.mp4&height=720")
    assert resp.status_code == 200
    assert resp.headers["content-type"] == "video/mp4"

def test_video_qualities_multires_extraction(monkeypatch):
    import yt_dlp
    import http.cookiejar
    fake_info = {
        "formats": [
            {"format_id": "234", "manifest_url": "https://manifest.googlevideo.com/api/manifest/hls_variant/master.m3u8", "vcodec": "none", "acodec": "none"},
            {"format_id": "270", "height": 1080, "vcodec": "avc1", "ext": "mp4", "tbr": 4000, "url": "https://example.com/1080.m3u8"},
            {"format_id": "232", "height": 720, "vcodec": "avc1", "ext": "mp4", "tbr": 2000, "url": "https://example.com/720.m3u8"},
            {"format_id": "231", "height": 480, "vcodec": "avc1", "ext": "mp4", "tbr": 1000, "url": "https://example.com/480.m3u8"},
            {"format_id": "18", "height": 360, "vcodec": "avc1", "acodec": "mp4a", "ext": "mp4", "tbr": 500, "url": "https://example.com/360.mp4"},
        ]
    }
    class MockYDL:
        def __init__(self, *args, **kwargs):
            self.cookiejar = http.cookiejar.CookieJar()
        def __enter__(self):
            return self
        def __exit__(self, *args):
            pass
        def extract_info(self, url, download=False):
            return fake_info

    monkeypatch.setattr(yt_dlp, "YoutubeDL", MockYDL)
    resp = client.get("/api/video-stream-qualities?url=https://www.youtube.com/watch?v=mocktestvideo")
    assert resp.status_code == 200
    data = resp.json()
    assert data["is_hls"] is True
    assert "master_hls_url" in data and data["master_hls_url"] is not None
    assert "/api/proxy-video-stream?url=" in data["master_hls_url"]
    heights = [q["height"] for q in data["qualities"]]
    assert heights == [1080, 720, 480, 360]
    assert data["qualities"][0]["label"] == "1080p HD"
    assert data["qualities"][1]["label"] == "720p HD"
    assert data["qualities"][2]["label"] == "480p"
    assert data["qualities"][3]["label"] == "360p"


def test_video_qualities_hls_with_watch_referer_reextracts(monkeypatch):
    import http.cookiejar
    import yt_dlp
    from src.server import server

    server._qualities_cache.clear()
    calls = []

    class MockYDL:
        def __init__(self, *args, **kwargs):
            self.cookiejar = http.cookiejar.CookieJar()
        def __enter__(self):
            return self
        def __exit__(self, *args):
            pass
        def extract_info(self, url, download=False):
            calls.append(url)
            return {
                "manifest_url": "https://cdn.example/hls/fresh/master.m3u8",
                "formats": [
                    {"format_id": "hls-720", "height": 720, "ext": "mp4", "vcodec": "avc1", "acodec": "mp4a",
                     "url": "https://cdn.example/hls/fresh/720.m3u8"},
                ],
            }

    monkeypatch.setattr(yt_dlp, "YoutubeDL", MockYDL)
    resp = client.get(
        "/api/video-stream-qualities",
        params={"url": "https://cdn.example/hls/expired/master.m3u8", "referer": "https://portal.example/watch/123", "_t": "retry1"},
    )
    assert resp.status_code == 200
    data = resp.json()
    assert calls == ["https://portal.example/watch/123"]
    assert data["is_hls"] is True
    assert data["master_hls_url"]
    assert len(data["qualities"]) == 1


def test_video_qualities_coalesces_concurrent_requests(monkeypatch):
    import asyncio
    import http.cookiejar
    import json
    import time
    import yt_dlp
    from src.server import server

    server._qualities_cache.clear()
    calls = []

    class SlowMockYDL:
        def __init__(self, *args, **kwargs):
            self.cookiejar = http.cookiejar.CookieJar()
        def __enter__(self):
            return self
        def __exit__(self, *args):
            pass
        def extract_info(self, url, download=False):
            calls.append(url)
            time.sleep(0.15)
            return {
                "formats": [
                    {"format_id": "mp4-720", "height": 720, "ext": "mp4", "vcodec": "avc1", "acodec": "mp4a",
                     "url": "https://cdn.example/video/720.mp4"},
                ],
            }

    monkeypatch.setattr(yt_dlp, "YoutubeDL", SlowMockYDL)

    async def run_both():
        r1, r2 = await asyncio.gather(
            server.get_video_stream_qualities(url="https://portal.example/watch/coalesce-1", referer=None, _t=None),
            server.get_video_stream_qualities(url="https://portal.example/watch/coalesce-1", referer=None, _t=None),
        )
        return json.loads(r1.body), json.loads(r2.body)

    d1, d2 = asyncio.run(run_both())
    assert len(calls) == 1
    assert d1["qualities"] == d2["qualities"]
    assert len(d1["qualities"]) == 1
