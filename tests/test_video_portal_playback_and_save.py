"""Tests for generic VideoPortal streamFallback in server and safe progressive MP4 / muxed HLS saving."""
import sys
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from tests.test_video_portal_engine import _write_synthetic_portal_config


def test_select_playable_format_and_hls_master_muxed_codecs():
    from src.server.profile_hub_execution import ExecutionError
    from src.server.timeline_video_save import hls_master_has_audio_video, select_playable_format

    # Extractor progressive dict without explicit ext/acodec/vcodec
    prog_info = {
        "formats": [
            {"url": "https://cdn.portal.example/hls/master.m3u8", "format_id": "hls-1080p", "protocol": "m3u8_native"},
            {"url": "https://cdn.portal.example/mp4/clip_low.mp4", "format_id": "mp4-low"},
            {"url": "https://cdn.portal.example/mp4/clip_high.mp4", "format_id": "mp4-high"},
        ]
    }
    picked = select_playable_format(prog_info)
    assert picked is not None
    assert picked["stream_url"] == "https://cdn.portal.example/mp4/clip_high.mp4"

    # Reject video-only or audio-only even with mp4 format_id
    video_only = {
        "formats": [
            {"url": "https://cdn.portal.example/mp4/vonly.mp4", "format_id": "mp4-high", "ext": "mp4", "vcodec": "avc1", "acodec": "none"},
            {"url": "https://cdn.portal.example/mp4/aonly.mp4", "format_id": "mp4-low", "ext": "mp4", "vcodec": "none", "acodec": "mp4a.40.2"},
        ]
    }
    with pytest.raises(ExecutionError):
        select_playable_format(video_only)

    # Muxed HLS playlist declaring both video + audio codecs inline on STREAM-INF
    muxed_hls = (
        "#EXTM3U\n"
        '#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720,CODECS="avc1.4d401f,mp4a.40.2"\n'
        "hls-720p.m3u8\n"
    )
    assert hls_master_has_audio_video(muxed_hls, "https://cdn.portal.example/hls/master.m3u8") is True

    # Video-only HLS without audio codec or AUDIO group must remain rejected
    video_only_hls = (
        "#EXTM3U\n"
        '#EXT-X-STREAM-INF:BANDWIDTH=2400000,RESOLUTION=1280x720,CODECS="avc1.4d401f"\n'
        "hls-720p.m3u8\n"
    )
    assert hls_master_has_audio_video(video_only_hls, "https://cdn.portal.example/hls/master.m3u8") is False


def test_server_qualities_endpoint_uses_generic_stream_fallback(tmp_path, monkeypatch):
    cfg_path = _write_synthetic_portal_config(tmp_path)
    monkeypatch.setenv("IMAGEX_CONNECTORS_FILE", str(cfg_path))
    from src.server import server
    from src.server.connector_registry import load_connector_bundle

    load_connector_bundle(force_reload=True)

    watch_html = """
    <html><body>
      <script>
        portalPlayer.setTitle('Fallback Recovered Clip');
        portalPlayer.setPoster('https://cdn.portal.example/posters/fb1.jpg');
        portalPlayer.setHLS('https://cdn.portal.example/hls/fb1/master.m3u8');
        portalPlayer.setHD('https://cdn.portal.example/mp4/fb1_hd.mp4');
        portalPlayer.setSD('https://cdn.portal.example/mp4/fb1_sd.mp4');
      </script>
    </body></html>
    """

    class _FailingYDL:
        def __init__(self, *args, **kwargs):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def extract_info(self, url, download=False):
            raise RuntimeError("simulated yt-dlp extraction failure")

    import yt_dlp
    monkeypatch.setattr(yt_dlp, "YoutubeDL", _FailingYDL)

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/video.fb101/fallback_test":
            return httpx.Response(200, text=watch_html, headers={"content-type": "text/html"})
        return httpx.Response(404, text="not found")

    transport = httpx.MockTransport(handler)
    real_async_client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: real_async_client(transport=transport, **{k: v for k, v in kw.items() if k != "transport"}))

    client = TestClient(server.app)
    resp = client.get("/api/video-stream-qualities", params={"url": "https://portal.example/video.fb101/fallback_test"})
    assert resp.status_code == 200
    body = resp.json()
    assert body["is_hls"] is True
    assert "master.m3u8" in (body["master_hls_url"] or "")
    assert [q["height"] for q in body["qualities"]] == [720, 360]


def test_quality_metadata_veto_does_not_fall_back(monkeypatch):
    import yt_dlp
    from src.server import server

    veto_raised = False

    class Safety:
        def assert_url_allowed(self, *args, **kwargs):
            pass

        def is_enabled(self):
            return True

        def get_revision(self):
            return 0

        def assert_ytdlp_info_allowed(self, *args, **kwargs):
            nonlocal veto_raised
            veto_raised = True
            raise server.SafeModeBlockedError("test_veto")

    class FakeYdl:
        def __init__(self, _opts):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

        def extract_info(self, _url, download=False):
            return {"id": "test", "formats": []}

    async def fallback(*_args, **_kwargs):
        if veto_raised:
            pytest.fail("A safety veto must not invoke the fallback")
        return None

    monkeypatch.setattr(server, "get_content_safety_service", lambda: Safety())
    monkeypatch.setattr(server, "_get_video_download_headers", lambda *args: {})
    monkeypatch.setattr(server, "_resolve_video_portal_stream_fallback", fallback)
    monkeypatch.setattr(yt_dlp, "YoutubeDL", FakeYdl)
    server._qualities_cache.clear()
    response = TestClient(server.app).get(
        "/api/video-stream-qualities", params={"url": "https://portal.example/watch"}
    )
    assert response.status_code == 403
    assert response.json()["detail"]["reason"] == "test_veto"


@pytest.mark.parametrize("fmt,accepted", [
    ({"url": "https://portal.example/clip.mp4", "ext": "mp4"}, True),
    ({"url": "https://portal.example/clip.mp4", "ext": "mp4", "vcodec": "none"}, False),
    ({"url": "https://portal.example/clip.mp4", "ext": "mp4", "protocol": "http_dash_segments"}, False),
    ({"url": "https://portal.example/clip.jpg", "ext": "jpg"}, False),
    ({"url": "file:///clip.mp4", "ext": "mp4"}, False),
])
def test_unknown_height_progressive_contract(monkeypatch, fmt, accepted):
    import yt_dlp
    from src.server import progressive_probe, server

    class Safety:
        def assert_url_allowed(self, *args, **kwargs): pass
        def assert_ytdlp_info_allowed(self, *args, **kwargs): pass
        def is_enabled(self): return False
        def get_revision(self): return 0

    class FakeYdl:
        def __init__(self, _opts): pass
        def __enter__(self): return self
        def __exit__(self, *_exc): return False
        def extract_info(self, _url, download=False): return {"id": "test", "formats": [fmt]}

    async def probe(*args): return True
    async def no_fallback(*args, **kwargs): return None
    monkeypatch.setattr(server, "get_content_safety_service", lambda: Safety())
    monkeypatch.setattr(server, "_get_video_download_headers", lambda *args: {})
    monkeypatch.setattr(server, "_resolve_video_portal_stream_fallback", no_fallback)
    monkeypatch.setattr(progressive_probe, "probe_progressive_mp4", probe)
    monkeypatch.setattr(yt_dlp, "YoutubeDL", FakeYdl)
    server._qualities_cache.clear()
    response = TestClient(server.app).get("/api/video-stream-qualities", params={"url": "https://portal.example/watch"})
    assert response.status_code == 200
    body = response.json()
    assert body["qualities"] == []
    assert bool(body.get("progressive_stream_url")) is accepted
    if accepted:
        assert "clip.mp4" in body["progressive_stream_url"]


def test_probe_requires_video_track_in_mp4():
    from src.server.progressive_probe import _has_mp4_video
    def box(kind, body):
        return (len(body) + 8).to_bytes(4, "big") + kind + body
    def fixture(handler):
        return box(b"ftyp", b"isom" + b"\x00" * 8) + box(b"moov", box(b"trak", box(b"mdia", box(b"hdlr", b"\x00" * 8 + handler))))
    assert _has_mp4_video(fixture(b"vide"))
    assert not _has_mp4_video(fixture(b"soun"))
    assert not _has_mp4_video(b"<html>not media</html>")


def test_unknown_height_mp4_proxy_range_and_decode(tmp_path, monkeypatch):
    import shutil
    import subprocess
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from src.server import progressive_probe, server
    from src.server.content_safety_service import ContentSafetyService

    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        pytest.skip("ffmpeg is not available")
    clip = tmp_path / "clip.mp4"
    subprocess.run([ffmpeg, "-loglevel", "error", "-f", "lavfi", "-i", "color=size=320x180:rate=10", "-t", "1", "-c:v", "libx264", "-movflags", "+faststart", str(clip)], check=True)
    payload = clip.read_bytes()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args): pass
        def do_GET(self):
            if self.path == "/watch":
                body = b'<video controls src="/clip.mp4"></video>'
                self.send_response(200)
                self.send_header("Content-Type", "text/html")
            else:
                body = payload
                requested = self.headers.get("Range", "")
                if requested.startswith("bytes=0-"):
                    end = min(int(requested[8:]), len(body) - 1)
                    body = body[:end + 1]
                    self.send_response(206)
                    self.send_header("Content-Range", f"bytes 0-{end}/{len(payload)}")
                else:
                    self.send_response(200)
                self.send_header("Content-Type", "video/mp4")
                self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            try: self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError): pass

    origin = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=origin.serve_forever, daemon=True)
    thread.start()
    base = f"http://127.0.0.1:{origin.server_port}"

    safety = ContentSafetyService(tmp_path / "safety.json")
    monkeypatch.setenv("IMAGEX_TEST_ALLOW_LOCALHOST", "1")
    monkeypatch.setattr(server, "get_content_safety_service", lambda: safety)
    monkeypatch.setattr(progressive_probe, "get_content_safety_service", lambda: safety)
    monkeypatch.setattr(server, "_get_video_download_headers", lambda *args: {})
    server._qualities_cache.clear()
    try:
        client = TestClient(server.app)
        page = base + "/watch"
        response = client.get("/api/video-stream-qualities", params={"url": page, "referer": page})
        assert response.status_code == 200
        stream = response.json()["progressive_stream_url"]
        partial = client.get(stream, headers={"Range": "bytes=0-127"})
        assert partial.status_code == 206 and partial.content == payload[:128]
        complete = client.get(stream)
        assert complete.status_code == 200 and complete.content == payload
        received = tmp_path / "received.mp4"
        received.write_bytes(complete.content)
        subprocess.run([ffmpeg, "-loglevel", "error", "-i", str(received), "-frames:v", "1", "-f", "null", "-"], check=True)
    finally:
        origin.shutdown()
        origin.server_close()
        thread.join(timeout=5)


def test_progressive_resolution_rechecks_safety_after_probe(monkeypatch):
    import yt_dlp
    from src.server import progressive_probe, server

    class Safety:
        enabled = False
        def assert_url_allowed(self, *args, **kwargs): pass
        def is_enabled(self): return self.enabled
        def get_revision(self): return int(self.enabled)
        def assert_ytdlp_info_allowed(self, *args, **kwargs):
            if self.enabled:
                raise server.SafeModeBlockedError("test_veto")

    class FakeYdl:
        def __init__(self, _opts): pass
        def __enter__(self): return self
        def __exit__(self, *_exc): return False
        def extract_info(self, _url, download=False):
            return {"id": "test", "formats": [{"url": "https://portal.example/clip.mp4", "ext": "mp4"}]}

    safety = Safety()
    async def probe(*args):
        safety.enabled = True
        return True
    monkeypatch.setattr(server, "get_content_safety_service", lambda: safety)
    monkeypatch.setattr(server, "_get_video_download_headers", lambda *args: {})
    monkeypatch.setattr(progressive_probe, "probe_progressive_mp4", probe)
    monkeypatch.setattr(yt_dlp, "YoutubeDL", FakeYdl)
    server._qualities_cache.clear()
    response = TestClient(server.app).get("/api/video-stream-qualities", params={"url": "https://portal.example/watch"})
    assert response.status_code == 403
    assert response.json()["detail"]["reason"] == "test_veto"
