"""Phase 11 (U7) Backend Tests: LRC/SYLT lyrics parser, legacy /lyrics guard, .m4b & chapters."""
from __future__ import annotations

from hashlib import sha256
import json
from pathlib import Path
from unittest.mock import MagicMock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
from mutagen.id3 import ID3, SYLT

from src.server.music_library import MusicLibrary
from src.server.music_router import create_music_router
from src.server.music_sources.local import LocalMusicImport, probe_audiobook_chapters
from src.server.music_sources.lyrics_parser import extract_embedded_lyrics, parse_lrc
from src.server.music_sources.tagger import detect_audio_format

LOCAL_HEADERS = {"origin": "http://localhost"}


def _make_app(tmp_path: Path, ffprobe: Path | None = None) -> FastAPI:
    app = FastAPI()
    router = create_music_router(tmp_path, ffprobe or (tmp_path / "ffprobe"), lambda: False)
    app.include_router(router)
    return app


def test_parse_lrc_multi_timestamp_offset_and_plain_fallback() -> None:
    lrc = """
[ar:Test Artist]
[ti:Test Song]
[offset:500]
[00:01.00]Line one
[00:05.50][00:15.25]Chorus line
"""
    parsed = parse_lrc(lrc)
    assert parsed["synced"] is True
    assert parsed["format"] == "lrc"
    assert len(parsed["lines"]) == 3
    assert parsed["lines"][0] == {"start_ms": 500, "text": "Line one"}
    assert parsed["lines"][1] == {"start_ms": 5000, "text": "Chorus line"}
    assert parsed["lines"][2] == {"start_ms": 14750, "text": "Chorus line"}

    plain = parse_lrc("First line\nSecond line")
    assert plain["synced"] is False
    assert plain["format"] == "plain"
    assert plain["lines"] == [
        {"start_ms": None, "text": "First line"},
        {"start_ms": None, "text": "Second line"},
    ]


def test_extract_embedded_sylt_from_mp3(tmp_path: Path) -> None:
    mp3 = tmp_path / "synced.mp3"
    mp3.write_bytes(b"\xff\xfb\x90\x00" + b"\x00" * 512)
    tags = ID3()
    tags.add(
        SYLT(
            encoding=3,
            lang="eng",
            format=2,
            type=1,
            desc="sync",
            text=[("Hello world", 1200), ("Second bar", 4500)],
        )
    )
    tags.save(str(mp3), v2_version=3)

    res = extract_embedded_lyrics(mp3)
    assert res["synced"] is True
    assert res["format"] == "sylt"
    assert res["lines"] == [
        {"start_ms": 1200, "text": "Hello world"},
        {"start_ms": 4500, "text": "Second bar"},
    ]


def test_lyrics_endpoint_preserves_legacy_and_supports_structured(tmp_path: Path) -> None:
    lib = MusicLibrary(tmp_path / "catalogue.sqlite3")
    blob_dir = tmp_path / "blobs"
    blob_dir.mkdir(parents=True, exist_ok=True)
    raw = b"fake-audio"
    digest = sha256(raw).hexdigest()
    (blob_dir / digest).write_bytes(raw)

    lrc_text = "[00:02.00]Wake up\n[00:06.50]Keep moving"
    track = lib.add_track("local", digest, title="Track LRC", lyrics=lrc_text)
    empty_track = lib.add_track("local", sha256(b"empty").hexdigest(), title="No Lyrics", lyrics="")

    app = _make_app(tmp_path)
    client = TestClient(app, base_url="http://localhost", client=("127.0.0.1", 50000))

    # Legacy behavior MUST remain exact {"text": ...}
    r_legacy = client.get(f"/api/music/tracks/{track['id']}/lyrics")
    assert r_legacy.status_code == 200
    assert r_legacy.json() == {"text": lrc_text}

    r_missing = client.get(f"/api/music/tracks/{empty_track['id']}/lyrics")
    assert r_missing.status_code == 404
    assert r_missing.json()["detail"] == "lyrics_not_available"

    # Structured mode parses LRC cleanly
    r_struct = client.get(f"/api/music/tracks/{track['id']}/lyrics?format=structured")
    assert r_struct.status_code == 200
    data = r_struct.json()
    assert data["synced"] is True
    assert data["format"] == "lrc"
    assert len(data["lines"]) == 2
    assert data["lines"][0]["start_ms"] == 2000


def test_m4b_support_and_chapters_endpoint(tmp_path: Path) -> None:
    fake_m4b = tmp_path / "book.m4b"
    fake_m4b.write_bytes(b"\x00\x00\x00\x18ftypM4B " + b"\x00" * 64)
    assert detect_audio_format(fake_m4b) == "m4a"

    # probe_audiobook_chapters parses ffprobe chapter JSON
    ffprobe_payload = json.dumps(
        {
            "chapters": [
                {"id": 0, "start_time": "0.000", "end_time": "120.500", "tags": {"title": "Intro"}},
                {"id": 1, "start_time": "120.500", "end_time": "400.000", "tags": {"title": "Chapter 1"}},
            ]
        }
    ).encode("utf-8")
    with patch(
        "src.server.music_sources.local.subprocess.run",
        return_value=MagicMock(returncode=0, stdout=ffprobe_payload),
    ):
        chapters = probe_audiobook_chapters(tmp_path / "ffprobe", fake_m4b)
    assert len(chapters) == 2
    assert chapters[0]["title"] == "Intro"
    assert chapters[1]["start_ms"] == 120500

    # Router accepts .m4b upload with 500 MiB limit and exposes GET /tracks/{id}/chapters
    app = _make_app(tmp_path)
    client = TestClient(app, base_url="http://localhost", client=("127.0.0.1", 50000))
    with (
        patch("src.server.music_sources.local._probe", return_value={
            "title": "Dune",
            "artist": "Frank Herbert",
            "album": "Dune",
            "album_artist": "Frank Herbert",
            "genre": "Audiobook",
            "release_date": "1965",
            "lyrics": "",
            "track_number": None,
            "disc_number": None,
            "duration_ms": 400000,
        }),
        patch(
            "src.server.music_router.probe_audiobook_chapters",
            return_value=[{"chapter_id": "ch_1", "index": 1, "title": "Intro", "start_ms": 0, "end_ms": 120500}],
        ),
    ):
        up = client.post(
            "/api/music/tracks",
            content=fake_m4b.read_bytes(),
            headers={**LOCAL_HEADERS, "x-imagex-filename": "Dune.m4b"},
        )
        assert up.status_code == 200
        track_id = up.json()["id"]

        ch_res = client.get(f"/api/music/tracks/{track_id}/chapters")
        assert ch_res.status_code == 200
        assert ch_res.json()["chapters"][0]["title"] == "Intro"
