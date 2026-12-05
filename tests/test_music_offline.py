from pathlib import Path
import shutil
import subprocess

import pytest

from src.server.music_sources.local import InvalidAudio, _probe
from src.server.music_sources.offline import export_mp3
from tests.test_music_local_import import wave_bytes


@pytest.fixture
def tools():
    found = [shutil.which(command) for command in ("ffmpeg", "ffprobe")]
    if not all(found):
        pytest.skip("Both FFmpeg and FFprobe are required")
    return tuple(Path(path) for path in found)


def test_completed_video_to_offline_mp3(tmp_path, tools):
    ffmpeg, ffprobe = tools
    audio = tmp_path / "sample.wav"
    audio.write_bytes(wave_bytes())
    video = tmp_path / "downloaded.mp4"
    subprocess.run([str(ffmpeg), "-v", "error", "-f", "lavfi", "-i",
                    "color=size=16x16:rate=10", "-i", str(audio), "-shortest",
                    "-c:v", "mpeg4", "-c:a", "aac", str(video)], check=True)
    original = video.read_bytes()
    output = tmp_path / "offline.mp3"
    export_mp3(video, output, ffmpeg=ffmpeg, ffprobe=ffprobe,
               metadata={"title": "Título", "artist": "Artista", "album": "Álbum",
                         "release_date": "2024", "lyrics": "Linha 1\nLinha 2"})
    tags = _probe(ffprobe, output, "mp3")
    assert (tags["title"], tags["artist"], tags["album"], tags["release_date"], tags["lyrics"]) == (
        "Título", "Artista", "Álbum", "2024", "Linha 1\nLinha 2")
    assert video.read_bytes() == original
    subprocess.run([str(ffmpeg), "-v", "error", "-i", str(output), "-f", "null", "-"], check=True)
    with pytest.raises(InvalidAudio):
        export_mp3(video, output, ffmpeg=ffmpeg, ffprobe=ffprobe, metadata={"title": "No overwrite"})
    assert _probe(ffprobe, output, "mp3")["title"] == "Título"


def test_rejects_non_media(tmp_path, tools):
    ffmpeg, ffprobe = tools
    video = tmp_path / "fake.mp4"
    video.write_text("not a movie")
    with pytest.raises(InvalidAudio):
        export_mp3(video, tmp_path / "result.mp3", ffmpeg=ffmpeg, ffprobe=ffprobe, metadata={})

def test_export_route_with_local_id_and_same_origin(tmp_path, tools, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from src.server.music_router import create_music_router

    ffmpeg, ffprobe = tools
    source = tmp_path / "source.wav"
    source.write_bytes(wave_bytes())
    state = {"locked": False}
    root = tmp_path / "music"
    monkeypatch.delenv("IMAGEX_MUSICBRAINZ_USER_AGENT", raising=False)
    app = FastAPI()
    app.include_router(create_music_router(root, ffprobe, lambda: state["locked"],
                       ffmpeg_path=lambda: str(ffmpeg),
                       downloaded_video=lambda id: (source, "Música de teste") if id == "saved_1" else None))
    client = TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 51001))
    url = "/api/music/offline/videos/saved_1"
    headers = {"Origin": "http://127.0.0.1"}
    assert client.post(url).status_code == 403
    assert client.post(url, headers={**headers, "X-Forwarded-For": "203.0.113.5"}).status_code == 404
    assert client.post(url, headers={"Origin": "https://other.example"}).status_code == 403
    assert client.post(url.replace("saved_1", "stream_only"), headers=headers).status_code == 404
    result = client.post(url, headers=headers)
    assert result.status_code == 200
    assert result.headers["content-type"] == "audio/mpeg"
    assert result.headers["content-disposition"].startswith("attachment;")
    assert not list(root.glob(".export-*"))
    output = tmp_path / "download.mp3"
    output.write_bytes(result.content)
    assert _probe(ffprobe, output, "mp3")["title"] == "Música de teste"
    state["locked"] = True
    assert client.post(url, headers=headers).status_code == 403


def test_recording_lookup_requires_a_single_exact_isrc(monkeypatch):
    import httpx
    from src.server.music_sources import musicbrainz as mb

    real_client = httpx.Client
    row = {"title": "Exact title", "isrcs": ["USABC2400001"],
           "artist-credit": [{"artist": {"name": "A"}, "joinphrase": " feat. "},
                             {"name": "B", "artist": {"name": "Not the credited name"}}],
           "releases": [{"title": "Do not infer this album"}]}
    payload = {"count": 1, "recordings": [row]}
    requests = []
    def respond(request):
        requests.append(request)
        return httpx.Response(200, json=payload)
    def client(**kwargs):
        return real_client(transport=httpx.MockTransport(respond), **kwargs)
    monkeypatch.setattr(mb.httpx, "Client", client)
    monkeypatch.setattr(mb, "_not_before", 0.0)
    assert mb.lookup_recording("invalid", "ImageX-Test/1.0") == {}
    assert mb.lookup_recording("US-ABC-24-00001", "ImageX-Test/1.0") == {
        "title": "Exact title", "artist": "A feat. B"}
    assert requests[0].url.params["query"] == "isrc:USABC2400001"
    assert requests[0].headers["User-Agent"] == "ImageX-Test/1.0"
    assert mb.lookup_recording("USABC2400001", "ImageX-Test/1.0") == {}
    assert len(requests) == 1
    monkeypatch.setattr(mb, "_not_before", 0.0)
    payload["count"] = 2
    assert mb.lookup_recording("USABC2400001", "ImageX-Test/1.0") == {}

def test_fills_missing_tags_before_writing_offline_mp3(tmp_path, tools, monkeypatch):
    from src.server.music_sources import offline

    ffmpeg, ffprobe = tools
    wav = tmp_path / "source.wav"
    wav.write_bytes(wave_bytes())
    video = tmp_path / "downloaded.mp4"
    subprocess.run([str(ffmpeg), "-v", "error", "-i", str(wav), "-c:a", "aac",
                    "-movflags", "use_metadata_tags", "-metadata", "ISRC=USABC2400001",
                    "-metadata", "album=Existing album", str(video)], check=True)
    called = []
    def lookup(isrc, agent):
        called.append((isrc, agent))
        return {"title": "Matched track", "artist": "Matched artist"}
    monkeypatch.setattr(offline, "lookup_recording", lookup)
    output = tmp_path / "download.mp3"
    offline.export_mp3(video, output, ffmpeg=ffmpeg, ffprobe=ffprobe, metadata={},
                       fallback_title="Video title", musicbrainz_user_agent="ImageX-Test/1.0")
    assert called == [("USABC2400001", "ImageX-Test/1.0")]
    tags = _probe(ffprobe, output, "mp3")
    assert [tags[k] for k in ("title", "artist", "album")] == ["Matched track", "Matched artist", "Existing album"]
    called.clear()
    monkeypatch.setattr(offline, "lookup_recording", lambda *_: {})
    output = tmp_path / "fallback.mp3"
    offline.export_mp3(video, output, ffmpeg=ffmpeg, ffprobe=ffprobe, metadata={},
                       fallback_title="Video title", musicbrainz_user_agent="ImageX-Test/1.0")
    tags = _probe(ffprobe, output, "mp3")
    assert [tags[k] for k in ("title", "artist", "album")] == ["Video title", "", "Existing album"]


def test_youtube_offline_route_persists_audio_and_playlist(tmp_path, tools, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from src.server.music_router import create_music_router

    ffmpeg, ffprobe = tools
    lock = {"enabled": False}
    used = []
    data = tmp_path / "music"
    def acquire(id, stage, *, cancelled):
        used.append(id)
        assert not cancelled()
        if id == "Unavailable":
            raise RuntimeError("unavailable")
        source = stage / "source.wav"
        source.write_bytes(wave_bytes())
        return source, {"title": "Verified title", "artist": "Verified artist", "album": "Verified album"}, "Video title"
    monkeypatch.delenv("IMAGEX_MUSICBRAINZ_USER_AGENT", raising=False)
    app = FastAPI()
    app.include_router(create_music_router(data, ffprobe, lambda: lock["enabled"],
                       ffmpeg_path=lambda: str(ffmpeg), youtube_audio=acquire))
    with TestClient(app, base_url="http://127.0.0.1", client=("127.0.0.1", 51001)) as client:
        path = "/api/music/youtube/offline"
        origin = {"Origin": "http://127.0.0.1"}
        youtube = {"url": "https://music.youtube.com/watch?v=YE7VzlLtp-4"}
        assert client.post(path, json=youtube).status_code == 403
        assert client.post(path, json={"url": "https://youtube.com.example/watch?v=YE7VzlLtp-4"}, headers=origin).status_code == 422
        assert client.post(path, json={"url": "https://youtube.com/watch?v=Unavailable"}, headers=origin).status_code == 502
        assert client.post(path, json={**youtube, "quality": "unknown"}, headers=origin).status_code == 422
        result = client.post(path, json={**youtube, "quality": "compact"}, headers=origin)
        assert result.status_code == 200, result.text
        t = result.json()
        assert t["title"] == "Verified title"
        assert t["artist"] == "Verified artist"
        assert used == ["Unavailable", "YE7VzlLtp-4"]
        row = {"track_id": t["id"]}
        playlist = client.post("/api/music/playlists", json={"name": "Verified album", "items": [row, row]}, headers=origin)
        assert playlist.status_code == 200, playlist.text
        assert [r["track_id"] for r in playlist.json()["entries"]] == [t["id"], t["id"]]
        media = f'/api/music/tracks/{t["id"]}/audio'
        attachment = client.get(media + "?attachment=true")
        assert attachment.status_code == 200 and "Verified%20title.mp3" in attachment.headers["content-disposition"]
        result_file = tmp_path / "offline.mp3"
        result_file.write_bytes(attachment.content)
        assert _probe(ffprobe, result_file, "mp3")["album"] == "Verified album"
        bitrate = subprocess.check_output([str(ffprobe), "-v", "error", "-select_streams", "a:0",
            "-show_entries", "stream=bit_rate", "-of", "csv=p=0", str(result_file)], text=True)
        assert bitrate.strip() == "128000"
        assert not list(data.glob(".youtube-*"))
        lock["enabled"] = True
        assert client.post(path, json=youtube, headers=origin).status_code == 403
        assert client.get(media).status_code == 403


def test_device_audio_and_shared_album_survive_independent_reopen(tmp_path, tools, monkeypatch):
    from hashlib import sha256
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from src.server.music_router import create_music_router

    ffmpeg, ffprobe = tools
    root = tmp_path / "music"
    locked = False
    fetched = []
    external = ["YE7VzlLtp-4", "7YcW25PHnAA", "PcfgP1_CzZQ"]

    def acquire(video_id, stage, *, cancelled):
        assert not cancelled()
        fetched.append(video_id)
        source = stage / "source.wav"
        source.write_bytes(wave_bytes())
        return source, {"title": "Fixture"}, "Fixture"

    def app_client():
        instance = FastAPI()
        instance.include_router(create_music_router(root, ffprobe, lambda: locked,
                                ffmpeg_path=lambda: str(ffmpeg), youtube_audio=acquire))
        return TestClient(instance, base_url="http://127.0.0.1", client=("127.0.0.1", 51001))

    monkeypatch.delenv("IMAGEX_MUSICBRAINZ_USER_AGENT", raising=False)
    headers = {"Origin": "http://127.0.0.1"}
    release_id = "catalog:youtube_music:fixture-album"
    edition = {
        "release_id": release_id, "album_title": "Fixture album", "album_artist": "Fixture artist",
        "tracks": [{
            "release_id": release_id, "track_number": i + 1, "recording_id": f"rec:youtube_music:{video_id}",
            "recording": {"recording_id": f"rec:youtube_music:{video_id}", "title": f"Track {i + 1}",
                          "source_ref": {"provider": "youtube_music", "external_id": video_id}},
        } for i, video_id in enumerate(external)],
    }
    playlist = {"playlist_id": "catalog-playlist:youtube_music:fixture", "name": "Fixture playlist",
                "tracks": [{"recording": track["recording"], "release_id": release_id} for track in reversed(edition["tracks"])]}
    with app_client() as client:
        assert client.put("/api/music/metadata/library-albums", json=edition).status_code == 403
        saved = client.put("/api/music/metadata/library-albums", json=edition, headers=headers)
        assert saved.status_code == 200, saved.text
        assert client.put("/api/music/playlists/saved-catalog", json=playlist, headers=headers).status_code == 200
        assert fetched == []
        response = client.post(f"/api/music/catalog/v1/youtube_music/songs/{external[0]}/offline",
                               json={"device_only": True, "quality": "compact"}, headers=headers)
        assert response.status_code == 200, response.text
        assert response.headers["X-ImageX-Audio-SHA256"] == sha256(response.content).hexdigest()
        fixture = tmp_path / "device.mp3"
        fixture.write_bytes(response.content)
        subprocess.run([str(ffmpeg), "-v", "error", "-xerror", "-i", str(fixture), "-f", "null", "-"], check=True)
        assert not list((root / "blobs").glob("*"))
        assert not list(root.glob(".youtube-*"))
    with app_client() as client:
        colliding = dict(edition, album_title="Stale retry", tracks=edition["tracks"][:1])
        assert client.put("/api/music/metadata/library-albums", json=colliding, headers=headers).status_code == 200
        releases = client.get("/api/music/metadata/releases").json()["releases"]
        assert len(releases) == 1
        assert releases[0]["album_title"] == "Fixture album"
        assert [track["recording"]["source_ref"]["external_id"] for track in releases[0]["tracks"]] == external
        assert all(track["recording"]["track_id"] is None for track in releases[0]["tracks"])
        stale_playlist = dict(playlist, tracks=playlist["tracks"][:1])
        assert client.put("/api/music/playlists/saved-catalog", json=stale_playlist, headers=headers).status_code == 200
        shared = client.get("/api/music/playlists/saved-catalog").json()["playlists"]
        assert [track["recording"]["source_ref"]["external_id"] for track in shared[0]["tracks"]] == external[::-1]
        locked = True
        assert client.get("/api/music/metadata/releases").status_code == 403
        assert client.post(f"/api/music/catalog/v1/youtube_music/songs/{external[0]}/offline",
                           json={"device_only": True}, headers=headers).status_code == 403
    assert fetched == [external[0]]

@pytest.mark.parametrize("quality", ["balanced", "high"])
def test_vbr_preset_writes_playable_mp3(tmp_path, tools, quality):
    ffmpeg, ffprobe = tools
    source = tmp_path / "source.wav"
    source.write_bytes(wave_bytes())
    output = tmp_path / (quality + ".mp3")
    export_mp3(source, output, ffmpeg=ffmpeg, ffprobe=ffprobe,
               metadata={"title": quality}, quality=quality)
    assert _probe(ffprobe, output, "mp3")["title"] == quality
    subprocess.run([str(ffmpeg), "-v", "error", "-xerror", "-i", str(output), "-f", "null", "-"], check=True)


def test_youtube_audio_tags_do_not_treat_upload_date_or_position_as_music_metadata():
    from src.server.resilient_downloader import _youtube_music_tags
    assert _youtube_music_tags({"upload_date": "20200101", "playlist_index": 2, "uploader": "Channel"}) == {}
    assert _youtube_music_tags({"track": "Chicago", "artist": "Michael Jackson", "release_date": "20140509",
                                "track_number": 2, "disc_number": 1}) == {
        "title": "Chicago", "artist": "Michael Jackson", "release_date": "2014-05-09",
        "track_number": 2, "disc_number": 1}
    assert _youtube_music_tags({"release_date": "20140230", "release_year": 2014}) == {"release_date": "2014"}
