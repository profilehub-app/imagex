from hashlib import sha256
from io import BytesIO
from pathlib import Path
import shutil
import subprocess
import wave

import pytest

from src.server.music_library import MusicLibrary
from src.server.music_sources.local import AudioProbeUnavailable, InvalidAudio, LocalMusicImport


def wave_bytes():
    data = BytesIO()
    with wave.open(data, "wb") as wav:
        wav.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        wav.writeframes(b"\x00\x01" * 8000)
    return data.getvalue()


@pytest.fixture
def importer(tmp_path):
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        pytest.skip("FFprobe is not installed")
    return LocalMusicImport(MusicLibrary(tmp_path / "music.sqlite"), tmp_path / "blobs", ffprobe=Path(ffprobe))


def test_import_wav_deduplicates_bytes_and_preserves_edits(importer):
    data = wave_bytes()
    first = importer.import_audio("../../Audio local.wav", BytesIO(data))
    assert first["title"] == "Audio local"
    assert first["duration_ms"] == 1000
    assert first["source_id"] == sha256(data).hexdigest()
    edited = importer.library.edit_track(first["id"], title="My title")
    assert importer.import_audio("renamed.WAV", BytesIO(data)) == edited
    assert [(p.name, p.read_bytes()) for p in importer.blob_dir.iterdir()] == [(first["source_id"], data)]
    assert MusicLibrary(importer.library.database).catalogue()["tracks"] == [edited]


@pytest.mark.parametrize("ext", ["mp3", "flac"])
def test_real_encode_and_read_track_tags(importer, tmp_path, ext):
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        pytest.skip("FFmpeg is not installed")
    wav = tmp_path / "input.wav"
    wav.write_bytes(wave_bytes())
    encoded = tmp_path / ("fixture." + ext)
    subprocess.run([ffmpeg, "-nostdin", "-v", "error", "-i", str(wav),
                    "-metadata", "title=Test tone", "-metadata", "artist=Test artist",
                    "-metadata", "album=Test album", "-metadata", "album_artist=Various Artists",
                    "-metadata", "genre=Jazz", "-metadata", "date=2014",
                    "-metadata", "lyrics=First line\nSecond line", "-metadata", "track=3/9",
                    "-metadata", "disc=2/2", str(encoded)], check=True, timeout=15)
    with encoded.open("rb") as stream:
        track = importer.import_audio(encoded.name, stream)
    assert (track["title"], track["artist"], track["album"]) == ("Test tone", "Test artist", "Test album")
    assert (track["album_artist"], track["genre"], track["release_date"]) == ("Various Artists", "Jazz", "2014")
    assert track["lyrics"] == "First line\nSecond line"
    assert (track["track_number"], track["disc_number"]) == (3, 2)
    assert 900 <= track["duration_ms"] <= 1300


@pytest.mark.parametrize("name,data", [
    ("fake.mp3", b"#EXTM3U\nhttps://example.com/audio.mp3"),
    ("bad.wav", b"wrong data"),
    ("empty.wav", b""),
    ("unsupported.txt", b"text"),
])
def test_invalid_upload_never_registers_or_leaves_staging_file(importer, name, data):
    with pytest.raises(InvalidAudio):
        importer.import_audio(name, BytesIO(data))
    assert importer.library.catalogue()["tracks"] == []
    assert list(importer.blob_dir.glob("*")) == []


def test_max_size_is_enforced_before_probe(tmp_path):
    importer = LocalMusicImport(MusicLibrary(tmp_path / "music.sqlite"), tmp_path / "blobs",
                                ffprobe=tmp_path / "not-installed", max_bytes=10)
    with pytest.raises(InvalidAudio, match="size limit"):
        importer.import_audio("large.wav", BytesIO(wave_bytes()))
    assert list(importer.blob_dir.iterdir()) == []


def test_unavailable_probe_has_distinct_error_and_no_catalogue_write(tmp_path):
    importer = LocalMusicImport(MusicLibrary(tmp_path / "music.sqlite"), tmp_path / "blobs",
                                ffprobe=tmp_path / "not-installed")
    with pytest.raises(AudioProbeUnavailable):
        importer.import_audio("local.wav", BytesIO(wave_bytes()))
    assert importer.library.catalogue()["tracks"] == []
    assert list(importer.blob_dir.iterdir()) == []
