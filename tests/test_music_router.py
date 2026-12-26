import shutil
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from src.server.music_library import MusicLibrary
from src.server.music_router import create_music_router
from tests.test_music_local_import import wave_bytes


def test_loopback_audio_and_safe_mode(tmp_path):
    executable = shutil.which("ffprobe")
    if not executable:
        pytest.skip("FFprobe is not installed")
    state = {"locked": False}
    app = FastAPI()
    app.include_router(create_music_router(tmp_path, Path(executable), lambda: state["locked"]))
    client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 51000))
    wav = wave_bytes()
    upload = {"Origin": "http://127.0.0.1", "X-ImageX-Filename": "sample.wav"}
    assert client.post("/api/music/tracks", headers={**upload, "Origin": "https://other.test"}, content=wav).status_code == 403
    assert client.post("/api/music/tracks", headers={"X-ImageX-Filename": "sample.wav"}, content=wav).status_code == 403
    assert client.get("/api/music/catalog", headers={"Host": "external.test"}).status_code == 404
    assert client.get("/api/music/catalog", headers={"X-Forwarded-For": "8.8.8.8"}).status_code == 404
    remote = TestClient(app, base_url="http://127.0.0.1", client=("192.0.2.5", 51000))
    assert remote.get("/api/music/catalog").status_code == 404
    res = client.post("/api/music/tracks", headers=upload, content=wav)
    assert res.status_code == 200, res.text
    track = res.json()
    assert client.get("/api/music/catalog").json()["tracks"] == [track]
    playlist_payload = {"name": "Demo", "items": [{"track_id": track["id"]}, {"track_id": track["id"]}]}
    assert client.post("/api/music/playlists", json=playlist_payload).status_code == 403
    result = client.post("/api/music/playlists", headers=upload, json=playlist_payload)
    assert result.status_code == 200, result.text
    saved = result.json()
    original = saved["entries"]
    pid = saved["playlist"]["id"]
    edited = client.post("/api/music/playlists", headers=upload, json={
        "id": pid, "name": "Renamed", "items": [{"id": e["id"], "track_id": e["track_id"]} for e in reversed(original)]
    }).json()
    assert edited["playlist"]["name"] == "Renamed"
    assert [(e["id"], e["position"]) for e in edited["entries"]] == [(original[1]["id"], 0), (original[0]["id"], 1)]
    assert client.post("/api/music/playlists", headers=upload, json={
        "id": pid, "name": "Invalid", "items": [{"id": original[0]["id"], "track_id": "a" * 32}]
    }).status_code == 422
    assert client.get("/api/music/catalog").json()["playlists"] == [edited["playlist"]]
    path = f"/api/music/tracks/{track['id']}/audio"
    partial = client.get(path, headers={"Range": "bytes=0-11"})
    assert partial.status_code == 206
    assert partial.headers["cache-control"] == "no-store"
    assert partial.headers["content-type"] == "audio/wav"
    assert partial.content == wav[:12]
    assert client.head(path).headers["content-length"] == str(len(wav))
    assert client.get("/api/music/tracks/not-an-id/audio").status_code == 404
    lyric_url = f"/api/music/tracks/{track['id']}/lyrics"
    assert track["has_lyrics"] is False
    assert client.get(lyric_url).status_code == 404
    MusicLibrary(tmp_path / "catalogue.sqlite3").edit_track(track["id"], lyrics="First line\nSecond line")
    summary = client.get("/api/music/catalog").json()["tracks"][0]
    assert summary["has_lyrics"] is True and "lyrics" not in summary
    response = client.get(lyric_url)
    assert response.json() == {"text": "First line\nSecond line"}
    assert response.headers["cache-control"] == "no-store"
    assert remote.get(lyric_url).status_code == 404
    state["locked"] = True
    assert client.get(lyric_url).status_code == 403
    assert client.get(path, headers={"Range": "bytes=0-11"}).status_code == 403
    assert client.head(path).status_code == 403
    assert client.get("/api/music/catalog").status_code == 403
    assert client.post("/api/music/tracks", headers=upload, content=wav).status_code == 403
    assert client.post("/api/music/playlists", headers=upload, json=playlist_payload).status_code == 403


def test_desktop_pairing_toggle_gates_second_client_without_enabling_by_default(tmp_path, monkeypatch):
    monkeypatch.delenv("IMAGEX_MUSIC_LAN_TOKEN", raising=False)
    app = FastAPI()
    app.include_router(create_music_router(tmp_path, None, lambda: False, desktop_host=True))
    base_url = "http://127.0.0.1"
    settings = "/api/music/lan/access"
    releases = "/api/music/metadata/releases"
    with TestClient(app, base_url=base_url, client=("127.0.0.1", 51000)) as desktop:
        with TestClient(app, base_url=base_url, client=("127.0.0.2", 51001)) as guest:
            assert guest.get(releases).status_code == 200
            assert desktop.put(settings, headers={"Origin": base_url}, json={"requires_pairing": True}).status_code == 200
            assert guest.get(releases).status_code == 401
            assert desktop.get(releases).status_code == 200
            assert desktop.put(settings, headers={"Origin": base_url}, json={"requires_pairing": False}).status_code == 200
            assert guest.get(releases).status_code == 200


@pytest.mark.parametrize("approved_redirect", [True, False])
def test_cover_recovery_checks_redirect_destination_before_fetch(tmp_path, monkeypatch, approved_redirect):
    from io import BytesIO

    import httpx
    from PIL import Image

    cover_id = "a" * 64 + ".png"
    source = "https://coverartarchive.org/original"
    target = "/asset" if approved_redirect else "https://unapproved.example/asset"
    monkeypatch.setattr(MusicLibrary, "find_cover_source_url", lambda self, key: source)
    encoded = BytesIO()
    Image.new("RGB", (600, 600), "navy").save(encoded, format="PNG")
    requests = []

    def serve_cover(request):
        requests.append(str(request.url))
        if request.url.path == "/original":
            return httpx.Response(302, headers={"Location": target})
        return httpx.Response(200, content=encoded.getvalue())

    client = httpx.Client
    monkeypatch.setattr(httpx, "Client", lambda **kw: client(transport=httpx.MockTransport(serve_cover), **kw))
    app = FastAPI()
    app.include_router(create_music_router(tmp_path, None, lambda: False, desktop_host=True))
    with TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 51000)) as desktop:
        result = desktop.get(f"/api/music/metadata/covers/{cover_id}")

    assert result.status_code == (200 if approved_redirect else 404)
    assert requests == ([source, "https://coverartarchive.org/asset"] if approved_redirect else [source])
    assert (tmp_path / "covers" / cover_id).is_file() == approved_redirect


def test_update_recording_source_and_patch_endpoint(tmp_path):
    from src.server.music_metadata_models import (
        MusicRecording,
        MusicReleaseEdition,
        MusicReleaseTrack,
        MusicSourceRef,
    )

    state = {"locked": False}
    app = FastAPI()
    app.include_router(create_music_router(tmp_path, None, lambda: state["locked"]))
    lib = MusicLibrary(tmp_path / "catalogue.sqlite3")
    lib.upsert_release_edition(
        MusicReleaseEdition(
            release_id="catalog:youtube_music:MPREb_invincible",
            album_title="Invincible",
            album_artist="Michael Jackson",
            tracks=[
                MusicReleaseTrack(
                    release_id="catalog:youtube_music:MPREb_invincible",
                    recording_id="rec:youtube_music:1-7ABIM2qdU",
                    disc_number=1,
                    track_number=1,
                    recording=MusicRecording(
                        recording_id="rec:youtube_music:1-7ABIM2qdU",
                        title="You Rock My World",
                        track_artists=["Michael Jackson"],
                        duration_ms=812_000,
                        source_ref=MusicSourceRef(provider="youtube_music", external_id="1-7ABIM2qdU"),
                    ),
                )
            ],
        )
    )

    with lib._transaction(write=False) as db:
        before_updated_at = db.execute(
            "SELECT updated_at FROM releases WHERE release_id = ?",
            ("catalog:youtube_music:MPREb_invincible",),
        ).fetchone()["updated_at"]

    client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 51000))
    headers = {"Origin": "http://127.0.0.1"}

    # Extra unknown field is rejected (extra="forbid")
    bad = client.patch(
        "/api/music/metadata/recordings/rec:youtube_music:1-7ABIM2qdU/source",
        headers=headers,
        json={
            "source_ref": {"provider": "youtube_music", "external_id": "AtvYrMW1234"},
            "unexpected_field": True,
        },
    )
    assert bad.status_code == 422

    # Unknown recording returns 404
    missing = client.patch(
        "/api/music/metadata/recordings/rec_does_not_exist/source",
        headers=headers,
        json={"source_ref": {"provider": "youtube_music", "external_id": "AtvYrMW1234"}},
    )
    assert missing.status_code == 404

    # Valid patch updates source_ref, duration_ms, and release updated_at
    ok = client.patch(
        "/api/music/metadata/recordings/rec:youtube_music:1-7ABIM2qdU/source",
        headers=headers,
        json={
            "source_ref": {"provider": "youtube_music", "external_id": "AtvYrMW1234"},
            "duration_ms": 339_000,
            "release_id": "catalog:youtube_music:MPREb_invincible",
        },
    )
    assert ok.status_code == 200, ok.text
    body = ok.json()
    assert body["recording_id"] == "rec:youtube_music:1-7ABIM2qdU"
    assert body["title"] == "You Rock My World"
    assert body["duration_ms"] == 339_000
    assert body["source_ref"]["external_id"] == "AtvYrMW1234"

    with lib._transaction(write=False) as db:
        after_updated_at = db.execute(
            "SELECT updated_at FROM releases WHERE release_id = ?",
            ("catalog:youtube_music:MPREb_invincible",),
        ).fetchone()["updated_at"]
    assert after_updated_at >= before_updated_at

    # Safe Mode blocks the PATCH endpoint via guard(request)
    state["locked"] = True
    locked_res = client.patch(
        "/api/music/metadata/recordings/rec:youtube_music:1-7ABIM2qdU/source",
        headers=headers,
        json={"duration_ms": 340_000},
    )
    assert locked_res.status_code == 403


def test_device_only_emits_duration_header_without_altering_telemetry(tmp_path, monkeypatch):
    from src.server import music_router as mr
    from src.server.music_sources.offline import ExportResult
    from src.server.music_sources.telemetry import AudioStreamMetrics, AudioTelemetry

    def fake_youtube_audio(video_id, staging, **_kwargs):
        src = staging / f"{video_id}.m4a"
        src.write_bytes(b"fake-audio-bytes")
        return src, {"title": "You Rock My World"}, "You Rock My World"

    def fake_export_audio(source, output_dir, **kwargs):
        out = output_dir / "offline.m4a"
        out.write_bytes(b"exported-m4a-bytes")
        metrics = AudioStreamMetrics(
            container="m4a",
            codec="aac",
            bitrate_kbps=128,
            sample_rate_hz=44100,
            channels=2,
            bitrate_mode="cbr",
        )
        telemetry = AudioTelemetry(
            quality_profile="source_original",
            processing_mode="stream_copy",
            source=metrics,
            saved_file=metrics,
        )
        return ExportResult(output_path=out, telemetry=telemetry, duration_ms=339_000)

    monkeypatch.setattr(mr, "export_audio", fake_export_audio)

    app = FastAPI()
    app.include_router(
        create_music_router(
            tmp_path,
            Path("/usr/bin/ffprobe"),
            lambda: False,
            ffmpeg_path=lambda: Path("/usr/bin/ffmpeg"),
            youtube_audio=fake_youtube_audio,
        )
    )
    client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 51000))
    resp = client.post(
        "/api/music/catalog/v1/youtube_music/songs/AtvYrMW1234/offline",
        headers={"Origin": "http://127.0.0.1"},
        json={"quality": "source_original", "device_only": True},
    )
    assert resp.status_code == 200, resp.text
    assert resp.headers.get("x-imagex-audio-duration-ms") == "339000"
    assert resp.headers.get("x-imagex-audio-sha256")
    # AudioTelemetry schema (extra="forbid") remains completely intact
    parsed_telemetry = AudioTelemetry.model_validate_json(resp.headers["x-imagex-audio-telemetry"])
    assert parsed_telemetry.processing_mode == "stream_copy"
def test_catalog_playlist_snapshot_rejects_overflow_without_truncation():
    from pydantic import ValidationError
    from src.server.music_router import CatalogPlaylistSnapshot

    track = {"recording": {"recording_id": "recording", "title": "Track"}}
    payload = {"playlist_id": "catalog-playlist:provider:id", "name": "List", "tracks": [track] * 2000}
    assert len(CatalogPlaylistSnapshot.model_validate(payload).tracks) == 2000
    payload["tracks"].append(track)
    with pytest.raises(ValidationError) as error:
        CatalogPlaylistSnapshot.model_validate(payload)
    assert error.value.errors()[0]["type"] == "too_long"


def test_catalog_playlist_track_accepts_only_same_origin_catalog_art():
    from pydantic import ValidationError
    from src.server.music_router import CatalogPlaylistTrack

    base = {"recording": {"recording_id": "recording", "title": "Track"}, "release_id": None}
    art = "/api/music/catalog/v1/youtube_music/art/ea_123"
    assert CatalogPlaylistTrack.model_validate({**base, "art_path": art}).model_dump()["art_path"] == art
    assert CatalogPlaylistTrack.model_validate(base).art_path is None
    for unsafe in ("https://example.com/art", "//example.com/art", "/api/music/catalog/v1/youtube_music/art/../other"):
        with pytest.raises(ValidationError):
            CatalogPlaylistTrack.model_validate({**base, "art_path": unsafe})


def test_stream_telemetry_populates_3_tuple_compatible_with_probe_cache(tmp_path, monkeypatch):
    import httpx
    from src.server.music_sources import stream_proxy
    from src.server.music_sources.stream_proxy import ResolvedAudioStream
    from src.server.music_sources.telemetry import AudioStreamMetrics, build_telemetry

    payload = b"0123456789ABCDEF"
    resolved = ResolvedAudioStream(
        resolved_id="abc12345678",
        url="https://rr1---sn-test.googlevideo.com/videoplayback?id=1",
        mime_type="audio/mp4",
        telemetry=build_telemetry(
            quality_profile="source_original",
            processing_mode="stream_only",
            source=AudioStreamMetrics(codec="aac", container="m4a", bitrate_kbps=128),
            saved_file=None,
        ),
        duration_ms=10_000,
        headers={},
    )
    monkeypatch.setattr(stream_proxy, "validate_stream_url", lambda u: u)

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            206,
            content=payload[:2],
            headers={
                "Accept-Ranges": "bytes",
                "Content-Type": "audio/mp4",
                "Content-Length": "2",
                "Content-Range": f"bytes 0-1/{len(payload)}",
            },
        )

    app = FastAPI()
    app.include_router(
        create_music_router(
            tmp_path,
            ffprobe=None,
            safe_mode_enabled=lambda: False,
            stream_resolver=lambda _item_id: resolved,
            stream_client_factory=lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler)),
        )
    )
    client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 51000))

    # Etapa 3 (A.3): telemetry is cache-only -> 204 on cold cache miss, 200 once stream is cached.
    tel_cold = client.get("/api/music/stream/abc12345678/telemetry")
    assert tel_cold.status_code == 204
    probe = client.get("/api/music/stream/abc12345678", headers={"Range": "bytes=0-1"})
    assert probe.status_code == 206
    assert probe.content == b"01"
    assert probe.headers["cache-control"] == "private, max-age=300"
    assert "vary" not in probe.headers  # CORSMiddleware owns Vary: Origin in server.py
    tel_warm = client.get("/api/music/stream/abc12345678/telemetry")
    assert tel_warm.status_code == 200
