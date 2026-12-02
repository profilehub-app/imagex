"""Real FFmpeg + Mutagen + Router tests for Stage S2 audio pipeline, tagging, and in-place retag."""
from io import BytesIO
from pathlib import Path
import shutil
import subprocess

from fastapi import FastAPI
from fastapi.testclient import TestClient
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
from src.server.music_sources.offline import export_audio, is_codec_supported_by_client
from src.server.music_sources.tagger import embed_tags_and_cover, read_embedded_tags

FFMPEG = shutil.which("ffmpeg")
FFPROBE = shutil.which("ffprobe")


def _make_cover_jpeg() -> bytes:
    img = Image.new("RGB", (600, 600), (190, 120, 60))
    buf = BytesIO()
    img.save(buf, format="JPEG", quality=90)
    return buf.getvalue()


def _make_audio(path: Path, codec_args: list[str]) -> Path:
    subprocess.run(
        [
            FFMPEG, "-hide_banner", "-v", "error", "-y",
            "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1.5",
            "-ac", "2", *codec_args, str(path),
        ],
        check=True,
    )
    return path


def test_client_codec_capability_matrix():
    safari_legacy = ['audio/mp4; codecs="mp4a.40.2"', "audio/mpeg"]
    modern_browser = ['audio/mp4; codecs="mp4a.40.2"', 'audio/ogg; codecs="opus"', "audio/flac", "audio/mpeg"]

    assert is_codec_supported_by_client("aac", safari_legacy) is True
    assert is_codec_supported_by_client("opus", safari_legacy) is False
    assert is_codec_supported_by_client("opus", modern_browser) is True
    assert is_codec_supported_by_client("flac", modern_browser) is True


@pytest.mark.skipif(not (FFMPEG and FFPROBE), reason="ffmpeg/ffprobe required")
def test_opus_source_original_remux_vs_transparent_aac_fallback(tmp_path):
    src_opus = _make_audio(tmp_path / "src.opus", ["-c:a", "libopus", "-b:a", "128k"])
    cover = _make_cover_jpeg()
    tags = {
        "title": "Chicago",
        "artist": "Michael Jackson",
        "album_artist": "Michael Jackson",
        "album": "XSCAPE",
        "track_number": 2,
        "total_tracks": 17,
        "disc_number": 1,
        "total_discs": 1,
        "release_date": "2014-05-13",
        "isrc": "USSM11402312",
    }

    # Client supports Opus -> stream_copy to .opus
    res_copy = export_audio(
        src_opus,
        tmp_path / "copy_out",
        ffmpeg=Path(FFMPEG),
        ffprobe=Path(FFPROBE),
        metadata=tags,
        quality="source_original",
        supported_audio_codecs=['audio/ogg; codecs="opus"', 'audio/mp4; codecs="mp4a.40.2"'],
        cover_bytes=cover,
        cover_mime="image/jpeg",
    )
    assert res_copy.output_path.suffix == ".opus"
    assert res_copy.telemetry.processing_mode == "stream_copy"
    assert res_copy.telemetry.fallback_reason is None
    assert res_copy.telemetry.saved_file is not None
    assert res_copy.telemetry.saved_file.codec == "opus"
    assert res_copy.telemetry.saved_file.is_lossless is False

    read_opus = read_embedded_tags(res_copy.output_path)
    assert read_opus["title"] == "Chicago"
    assert read_opus["album_artist"] == "Michael Jackson"
    assert read_opus["track"] == "2/17"
    assert read_opus["isrc"] == "USSM11402312"
    assert read_opus["has_cover"] is True

    # Client does NOT support Opus -> transparent fallback to AAC M4A
    res_fallback = export_audio(
        src_opus,
        tmp_path / "fallback_out",
        ffmpeg=Path(FFMPEG),
        ffprobe=Path(FFPROBE),
        metadata=tags,
        quality="source_original",
        supported_audio_codecs=['audio/mp4; codecs="mp4a.40.2"', "audio/mpeg"],
        cover_bytes=cover,
        cover_mime="image/jpeg",
    )
    assert res_fallback.output_path.suffix == ".m4a"
    assert res_fallback.telemetry.processing_mode == "transcoded_fallback"
    assert res_fallback.telemetry.fallback_reason == "opus_not_supported_on_client"
    assert res_fallback.telemetry.saved_file is not None
    assert res_fallback.telemetry.saved_file.codec == "aac"
    assert res_fallback.telemetry.saved_file.is_lossless is False

    read_m4a = read_embedded_tags(res_fallback.output_path)
    assert read_m4a["title"] == "Chicago"
    assert read_m4a["album_artist"] == "Michael Jackson"
    assert read_m4a["track"] == "2/17"
    assert read_m4a["isrc"] == "USSM11402312"
    assert read_m4a["has_cover"] is True


@pytest.mark.skipif(not (FFMPEG and FFPROBE), reason="ffmpeg/ffprobe required")
def test_mutagen_embeds_and_reads_tags_and_cover_across_mp3_m4a_opus(tmp_path):
    cover = _make_cover_jpeg()
    tags = {
        "title": "Love Never Felt So Good",
        "artist": "Michael Jackson feat. Justin Timberlake",
        "album_artist": "Michael Jackson",
        "album": "XSCAPE",
        "track_number": 17,
        "total_tracks": 17,
        "disc_number": 1,
        "total_discs": 1,
        "release_date": "2014",
        "isrc": "USSM11402327",
    }
    cases = [
        (_make_audio(tmp_path / "t.mp3", ["-c:a", "libmp3lame", "-q:a", "4"]), "mp3"),
        (_make_audio(tmp_path / "t.m4a", ["-c:a", "aac", "-b:a", "128k"]), "m4a"),
        (_make_audio(tmp_path / "t.opus", ["-c:a", "libopus", "-b:a", "96k"]), "opus"),
    ]
    for audio_path, expected_fmt in cases:
        fmt = embed_tags_and_cover(audio_path, tags, cover_bytes=cover, cover_mime="image/jpeg")
        assert fmt == expected_fmt
        read = read_embedded_tags(audio_path)
        assert read["title"] == "Love Never Felt So Good"
        assert read["artist"] == "Michael Jackson feat. Justin Timberlake"
        assert read["album_artist"] == "Michael Jackson"
        assert read["album"] == "XSCAPE"
        assert read["track"] == "17/17"
        assert read["disc"] == "1/1"
        assert read["isrc"] == "USSM11402327"
        assert read["has_cover"] is True
        assert read["cover_mime"] == "image/jpeg"


@pytest.mark.skipif(not (FFMPEG and FFPROBE), reason="ffmpeg/ffprobe required")
def test_local_import_m4a_opus_serving_and_in_place_retag_route(tmp_path):
    safe_mode = {"enabled": False}
    app = FastAPI()
    app.include_router(
        create_music_router(
            tmp_path,
            ffprobe=Path(FFPROBE),
            safe_mode_enabled=lambda: safe_mode["enabled"],
            ffmpeg_path=lambda: FFMPEG,
        )
    )
    client = TestClient(app, base_url="http://127.0.0.1:8100", client=("127.0.0.1", 50000))
    origin = {"Origin": "http://127.0.0.1:8100"}

    # Import M4A and Opus locally
    m4a_file = _make_audio(tmp_path / "chicago.m4a", ["-c:a", "aac", "-b:a", "128k"])
    opus_file = _make_audio(tmp_path / "xscape.opus", ["-c:a", "libopus", "-b:a", "96k"])

    lib = MusicLibrary(tmp_path / "catalogue.sqlite3")
    importer = LocalMusicImport(lib, tmp_path / "blobs", ffprobe=Path(FFPROBE))
    with m4a_file.open("rb") as f:
        m4a_track = importer.import_audio("chicago.m4a", f)
    with opus_file.open("rb") as f:
        opus_track = importer.import_audio("xscape.opus", f)

    # Audio route serves accurate MIME for .m4a and .opus
    res_m4a = client.get(f"/api/music/tracks/{m4a_track['id']}/audio")
    assert res_m4a.status_code == 200
    assert res_m4a.headers["content-type"] == "audio/mp4"

    res_opus = client.get(f"/api/music/tracks/{opus_track['id']}/audio")
    assert res_opus.status_code == 200
    assert res_opus.headers["content-type"] == "audio/ogg"

    # Put m4a_track in a playlist, seed a release edition + cover, then retag in-place
    pl = lib.save_local_playlist("Favoritas", [{"track_id": m4a_track["id"]}])
    validated_cover = validate_cover_bytes(_make_cover_jpeg())
    covers_dir = tmp_path / "covers"
    covers_dir.mkdir(parents=True, exist_ok=True)
    cover_id = f"{validated_cover.sha256}.jpg"
    (covers_dir / cover_id).write_bytes(validated_cover.image_bytes)

    rec = MusicRecording(
        recording_id="mbid:chicago-2014",
        track_id=m4a_track["id"],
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

    res_retag = client.post(
        "/api/music/metadata/retag",
        json={
            "track_id": m4a_track["id"],
            "recording_id": "mbid:chicago-2014",
            "release_id": "mb-release:xscape-deluxe",
        },
        headers=origin,
    )
    assert res_retag.status_code == 200
    body = res_retag.json()
    assert body["reencoded"] is False
    assert body["has_cover"] is True
    assert body["track"]["id"] == m4a_track["id"]
    assert body["track"]["album_artist"] == "Michael Jackson"
    assert body["track"]["track_number"] == 2

    # Verify the new blob on disk has the embedded cover + tags and playlist still points to same track ID
    updated_blob = tmp_path / "blobs" / body["track"]["source_id"]
    assert updated_blob.is_file()
    tags_back = read_embedded_tags(updated_blob, format_hint="m4a")
    assert tags_back["title"] == "Chicago"
    assert tags_back["album_artist"] == "Michael Jackson"
    assert tags_back["track"] == "2/17"
    assert tags_back["isrc"] == "USSM11402312"
    assert tags_back["has_cover"] is True

    cat = lib.catalogue()
    assert any(e["playlist_id"] == pl["playlist"]["id"] and e["track_id"] == m4a_track["id"] for e in cat["entries"])

    # Safe Mode blocks retag with 403
    safe_mode["enabled"] = True
    assert client.post(
        "/api/music/metadata/retag",
        json={"track_id": m4a_track["id"]},
        headers=origin,
    ).status_code == 403
