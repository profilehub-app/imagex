"""Tests for Stage S3: zero-disk Range 206 streaming proxy and isolated external export."""
from io import BytesIO
from pathlib import Path
from urllib.parse import unquote
import shutil
import subprocess

from fastapi import FastAPI
from fastapi.testclient import TestClient
import httpx
from PIL import Image
import pytest

from src.server.music_library import MusicLibrary
from src.server.music_metadata_models import (
    MusicCoverArt,
    MusicRecording,
    MusicReleaseEdition,
    MusicReleaseTrack,
)
from src.server.music_router import create_music_router
from src.server.music_sources.cover_guard import validate_cover_bytes
from src.server.music_sources.local import LocalMusicImport
from src.server.music_sources.stream_proxy import (
    ResolvedAudioStream,
    StreamUnavailableError,
    validate_stream_url,
)
from src.server.music_sources.tagger import read_embedded_tags
from src.server.music_sources.telemetry import AudioStreamMetrics, build_telemetry

FFMPEG = shutil.which("ffmpeg")
FFPROBE = shutil.which("ffprobe")


def _make_cover_jpeg() -> bytes:
    img = Image.new("RGB", (600, 600), (170, 120, 75))
    buf = BytesIO()
    img.save(buf, format="JPEG", quality=90)
    return buf.getvalue()


def _make_resolved(url: str = "https://cdn.audio.example/chicago.m4a") -> ResolvedAudioStream:
    tel = build_telemetry(
        quality_profile="source_original",
        processing_mode="stream_only",
        source=AudioStreamMetrics(
            codec="aac",
            container="m4a",
            bitrate_kbps=130,
            sample_rate_hz=44100,
            channels=2,
            size_bytes=26,
            is_lossless=False,
        ),
        saved_file=None,
    )
    return ResolvedAudioStream(
        url=url,
        mime_type="audio/mp4",
        headers={"User-Agent": "ImageX-Test"},
        telemetry=tel,
    )


def test_validate_stream_url_blocks_ssrf_and_non_https():
    assert validate_stream_url("https://rr1---sn.googlevideo.com/videoplayback?id=1")
    for bad in (
        "http://cdn.example.com/audio.m4a",
        "https://127.0.0.1/audio.m4a",
        "https://localhost/audio.m4a",
        "https://10.0.0.5/audio.m4a",
        "https://user:pass@cdn.example.com/audio.m4a",
    ):
        with pytest.raises(StreamUnavailableError):
            validate_stream_url(bad)


def test_stream_zero_disk_range_206_and_retry_on_expired_url(tmp_path):
    safe_mode = {"enabled": False}
    payload_bytes = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ"
    calls = {"resolve": 0, "http": 0}

    def resolver(video_id: str) -> ResolvedAudioStream:
        calls["resolve"] += 1
        return _make_resolved(f"https://cdn.audio.example/{video_id}/attempt-{calls['resolve']}.m4a")

    def handler(request: httpx.Request) -> httpx.Response:
        calls["http"] += 1
        # Simulate expired ephemeral URL on first request -> forces 1 in-memory retry
        if calls["http"] == 1:
            return httpx.Response(403, content=b"expired")
        rng = request.headers.get("range")
        if rng == "bytes=0-9":
            return httpx.Response(
                206,
                content=payload_bytes[:10],
                headers={
                    "Content-Type": "audio/mp4",
                    "Accept-Ranges": "bytes",
                    "Content-Range": f"bytes 0-9/{len(payload_bytes)}",
                    "Content-Length": "10",
                },
            )
        return httpx.Response(
            200,
            content=payload_bytes,
            headers={
                "Content-Type": "audio/mp4",
                "Accept-Ranges": "bytes",
                "Content-Length": str(len(payload_bytes)),
            },
        )

    transport = httpx.MockTransport(handler)
    app = FastAPI()
    app.include_router(
        create_music_router(
            tmp_path,
            ffprobe=None,
            safe_mode_enabled=lambda: safe_mode["enabled"],
            stream_resolver=resolver,
            stream_client_factory=lambda: httpx.AsyncClient(transport=transport),
        )
    )
    client = TestClient(app, base_url="http://127.0.0.1:8100", client=("127.0.0.1", 50000))

    # Before streaming: tmp_path has 0 files
    assert list(tmp_path.rglob("*")) == []

    # Telemetry endpoint reports stream_only and saved_file=None
    tel_res = client.get("/api/music/stream/dQw4w9WgXcQ/telemetry")
    assert tel_res.status_code == 200
    tel_body = tel_res.json()
    assert tel_body["processing_mode"] == "stream_only"
    assert tel_body["saved_file"] is None
    assert tel_body["source"]["codec"] == "aac"
    assert tel_body["source"]["is_lossless"] is False

    # Range 206 streaming succeeds after 1 retry on 403 expiry
    calls["resolve"] = 0
    res = client.get("/api/music/stream/dQw4w9WgXcQ", headers={"Range": "bytes=0-9"})
    assert res.status_code == 206
    assert res.content == b"ABCDEFGHIJ"
    assert res.headers["content-range"] == "bytes 0-9/26"
    assert res.headers["accept-ranges"] == "bytes"
    assert res.headers["x-imagex-processing-mode"] == "stream_only"
    assert calls["resolve"] == 2

    # ZERO files written to disk during streaming!
    assert list(tmp_path.rglob("*")) == []

    # Safe Mode blocks streaming with 403
    safe_mode["enabled"] = True
    assert client.get("/api/music/stream/dQw4w9WgXcQ").status_code == 403
    assert client.get("/api/music/stream/dQw4w9WgXcQ/telemetry").status_code == 403


def test_stream_blocks_ssrf_resolved_url(tmp_path):
    app = FastAPI()
    app.include_router(
        create_music_router(
            tmp_path,
            ffprobe=None,
            safe_mode_enabled=lambda: False,
            stream_resolver=lambda vid: _make_resolved("http://127.0.0.1:8080/internal"),
        )
    )
    client = TestClient(app, base_url="http://127.0.0.1:8100", client=("127.0.0.1", 50000))
    res = client.get("/api/music/stream/dQw4w9WgXcQ")
    assert res.status_code == 502
    assert list(tmp_path.rglob("*")) == []


@pytest.mark.skipif(not (FFMPEG and FFPROBE), reason="ffmpeg/ffprobe required")
def test_stream_prefers_local_offline_blob_and_isolated_export_cleans_staging(tmp_path):
    safe_mode = {"enabled": False}
    remote_called = {"count": 0}

    def fail_if_remote_called(vid: str):
        remote_called["count"] += 1
        raise AssertionError("Should not call remote resolver for local offline track")

    app = FastAPI()
    app.include_router(
        create_music_router(
            tmp_path,
            ffprobe=Path(FFPROBE),
            safe_mode_enabled=lambda: safe_mode["enabled"],
            ffmpeg_path=lambda: FFMPEG,
            stream_resolver=fail_if_remote_called,
        )
    )
    client = TestClient(app, base_url="http://127.0.0.1:8100", client=("127.0.0.1", 50000))
    origin = {"Origin": "http://127.0.0.1:8100"}

    # Generate and import a local AAC M4A track
    src_m4a = tmp_path / "chicago_src.m4a"
    subprocess.run(
        [
            FFMPEG, "-hide_banner", "-v", "error", "-y",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=1.5",
            "-ac", "2", "-c:a", "aac", "-b:a", "128k", str(src_m4a),
        ],
        check=True,
    )
    lib = MusicLibrary(tmp_path / "catalogue.sqlite3")
    importer = LocalMusicImport(lib, tmp_path / "blobs", ffprobe=Path(FFPROBE))
    with src_m4a.open("rb") as f:
        track = importer.import_audio("chicago.m4a", f)
    original_digest = track["source_id"]

    # Stream endpoint with local track_id serves local blob without hitting remote resolver
    local_stream = client.get(f"/api/music/stream/{track['id']}")
    assert local_stream.status_code == 200
    assert local_stream.headers["x-imagex-playback-source"] == "local_offline"
    assert local_stream.headers["content-type"] == "audio/mp4"
    assert remote_called["count"] == 0

    # Seed XSCAPE Deluxe edition + cover for isolated export
    validated_cover = validate_cover_bytes(_make_cover_jpeg())
    covers_dir = tmp_path / "covers"
    covers_dir.mkdir(parents=True, exist_ok=True)
    cover_id = f"{validated_cover.sha256}.jpg"
    (covers_dir / cover_id).write_bytes(validated_cover.image_bytes)

    rec = MusicRecording(
        recording_id="mbid:chicago-2014",
        track_id=track["id"],
        title="Chicago",
        recording_type="studio",
        track_artists=["Michael Jackson"],
        featuring_artists=[],
        isrc="USSM11402312",
    )
    edition = MusicReleaseEdition(
        release_id="mb-release:xscape-deluxe",
        album_title="XSCAPE",
        edition_label="Deluxe",
        album_artist="Michael Jackson",
        release_year=2014,
        release_date="2014-05-13",
        total_tracks=17,
        total_discs=1,
        cover_art=MusicCoverArt(
            cover_id=cover_id,
            source="manual_upload",
            mime_type="image/jpeg",
            width=validated_cover.width,
            height=validated_cover.height,
            byte_size=len(validated_cover.image_bytes),
            sha256=validated_cover.sha256,
        ),
        tracks=[
            MusicReleaseTrack(
                release_id="mb-release:xscape-deluxe",
                recording_id="mbid:chicago-2014",
                disc_number=1,
                track_number=2,
                recording=rec,
            )
        ],
    )
    lib.upsert_release_edition(edition)

    # Export without Origin -> 403
    assert client.post("/api/music/export", json={"track_id": track["id"]}).status_code == 403

    # Export in source_original with release + recording metadata
    res_orig = client.post(
        "/api/music/export",
        json={
            "track_id": track["id"],
            "quality": "source_original",
            "recording_id": "mbid:chicago-2014",
            "release_id": "mb-release:xscape-deluxe",
        },
        headers=origin,
    )
    assert res_orig.status_code == 200
    assert "02 - Chicago.m4a" in unquote(res_orig.headers["content-disposition"])
    assert res_orig.headers["x-imagex-processing-mode"] == "stream_copy"
    assert res_orig.headers["x-imagex-saved-lossless"] == "false"

    exported_file = tmp_path / "verify_exported.m4a"
    exported_file.write_bytes(res_orig.content)
    read_back = read_embedded_tags(exported_file)
    assert read_back["title"] == "Chicago"
    assert read_back["album_artist"] == "Michael Jackson"
    assert read_back["track"] == "2/17"
    assert read_back["isrc"] == "USSM11402312"
    assert read_back["has_cover"] is True

    # Export in compact MP3 does not mutate the original local blob
    res_mp3 = client.post(
        "/api/music/export",
        json={
            "track_id": track["id"],
            "quality": "compact",
            "recording_id": "mbid:chicago-2014",
            "release_id": "mb-release:xscape-deluxe",
        },
        headers=origin,
    )
    assert res_mp3.status_code == 200
    assert "02 - Chicago.mp3" in unquote(res_mp3.headers["content-disposition"])
    assert res_mp3.headers["x-imagex-processing-mode"] == "transcoded"
    assert lib.find_track(track["id"])["source_id"] == original_digest  # type: ignore[index]

    # Confirm zero leftover .export-* temporary directories
    leftovers = [p for p in tmp_path.iterdir() if p.name.startswith(".export-")]
    assert leftovers == []

    # Safe Mode blocks export with 403
    safe_mode["enabled"] = True
    assert client.post(
        "/api/music/export",
        json={"track_id": track["id"]},
        headers=origin,
    ).status_code == 403


def test_stream_validates_every_redirect_hop_before_connecting(tmp_path):
    """Regression test: unsafe 30x redirect targets MUST be rejected before any connection."""
    visited: list[str] = []

    def malicious_redirect_handler(request: httpx.Request) -> httpx.Response:
        visited.append(str(request.url))
        if request.url.host == "cdn.audio.example":
            return httpx.Response(302, headers={"Location": "http://127.0.0.1:8080/internal-secret"})
        raise AssertionError(f"Proxy connected to unsafe redirect target: {request.url}")

    transport = httpx.MockTransport(malicious_redirect_handler)
    app = FastAPI()
    app.include_router(
        create_music_router(
            tmp_path,
            ffprobe=None,
            safe_mode_enabled=lambda: False,
            stream_resolver=lambda vid: _make_resolved("https://cdn.audio.example/start.m4a"),
            stream_client_factory=lambda: httpx.AsyncClient(transport=transport),
        )
    )
    client = TestClient(app, base_url="http://127.0.0.1:8100", client=("127.0.0.1", 50000))
    res = client.get("/api/music/stream/dQw4w9WgXcQ")
    assert res.status_code == 502
    # Must have connected ONLY to the initial public URL, NEVER to 127.0.0.1
    assert visited == ["https://cdn.audio.example/start.m4a"]
    assert list(tmp_path.rglob("*")) == []


def test_stream_follows_valid_https_redirect_hop(tmp_path):
    visited: list[str] = []

    def safe_redirect_handler(request: httpx.Request) -> httpx.Response:
        visited.append(str(request.url))
        if request.url.host == "cdn.audio.example":
            return httpx.Response(302, headers={"Location": "https://edge2.audio.example/final.m4a"})
        return httpx.Response(
            200,
            content=b"SAFE_AUDIO_BYTES",
            headers={"Content-Type": "audio/mp4", "Accept-Ranges": "bytes", "Content-Length": "16"},
        )

    transport = httpx.MockTransport(safe_redirect_handler)
    app = FastAPI()
    app.include_router(
        create_music_router(
            tmp_path,
            ffprobe=None,
            safe_mode_enabled=lambda: False,
            stream_resolver=lambda vid: _make_resolved("https://cdn.audio.example/start.m4a"),
            stream_client_factory=lambda: httpx.AsyncClient(transport=transport),
        )
    )
    client = TestClient(app, base_url="http://127.0.0.1:8100", client=("127.0.0.1", 50000))
    res = client.get("/api/music/stream/dQw4w9WgXcQ")
    assert res.status_code == 200
    assert res.content == b"SAFE_AUDIO_BYTES"
    assert visited == [
        "https://cdn.audio.example/start.m4a",
        "https://edge2.audio.example/final.m4a",
    ]
