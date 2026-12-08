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
