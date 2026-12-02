from concurrent.futures import ThreadPoolExecutor
import sqlite3

import pytest

from src.server.music_library import MusicLibrary


def test_reopen_preserves_order_and_intentional_repeats(tmp_path):
    path = tmp_path / "music.sqlite"
    library = MusicLibrary(path)
    a = library.add_track("local", "a" * 64, title="First", artist="Artist", album="Edition", track_number=4)
    b = library.add_track("youtube", "abcdefghijk", title="Second")
    playlist = library.create_playlist("Favorites")
    first = library.add_entry(playlist["id"], a["id"])
    second = library.add_entry(playlist["id"], b["id"])
    repeated = library.add_entry(playlist["id"], a["id"])
    library.reorder(playlist["id"], [repeated["id"], first["id"], second["id"]])
    result = MusicLibrary(path).catalogue()
    assert result["tracks"] == [a, b]
    assert result["playlists"] == [playlist]
    assert [row["id"] for row in result["entries"]] == [repeated["id"], first["id"], second["id"]]
    assert [row["track_id"] for row in result["entries"]] == [a["id"], a["id"], b["id"]]
    assert [row["position"] for row in result["entries"]] == [0, 1, 2]


def test_reimport_keeps_identity_and_manual_edits(tmp_path):
    library = MusicLibrary(tmp_path / "music.sqlite")
    track = library.add_track("youtube", "abcdefghijk", title="Original", artist="Previous")
    edited = library.edit_track(track["id"], title="Corrected", artist="", disc_number=2)
    assert library.add_track("youtube", "abcdefghijk", title="New upstream") == edited
    assert edited["title"] == "Corrected"
    assert edited["artist"] == ""


def test_rejects_foreign_entries_without_changing_any_playlist(tmp_path):
    library = MusicLibrary(tmp_path / "music.sqlite")
    track = library.add_track("local", "1" * 64, title="Track")
    p = library.create_playlist("P")["id"]
    q = library.create_playlist("Q")["id"]
    a = library.add_entry(p, track["id"])["id"]
    b = library.add_entry(p, track["id"])["id"]
    other = library.add_entry(q, track["id"])["id"]
    before = library.catalogue()
    for invalid in ([b], [a, a], [b, other]):
        with pytest.raises(ValueError):
            library.reorder(p, invalid)
    with pytest.raises(KeyError):
        library.reorder("missing", [])
    with pytest.raises(KeyError):
        library.add_entry(p, "missing")
    assert library.catalogue() == before


def test_failed_insert_rolls_back_reorder(tmp_path):
    path = tmp_path / "music.sqlite"
    library = MusicLibrary(path)
    p = library.create_playlist("P")["id"]
    track = library.add_track("local", "1" * 64, title="Track")["id"]
    first = library.add_entry(p, track)["id"]
    second = library.add_entry(p, track)["id"]
    before = library.catalogue()
    with sqlite3.connect(path) as db:
        db.execute("""CREATE TRIGGER fail_insert BEFORE INSERT ON entries
                      BEGIN SELECT RAISE(ABORT, 'test failure'); END""")
    with pytest.raises(sqlite3.IntegrityError):
        library.reorder(p, [second, first])
    assert library.catalogue() == before


def test_concurrent_append_is_serialized(tmp_path):
    library = MusicLibrary(tmp_path / "music.sqlite")
    p = library.create_playlist("P")["id"]
    track = library.add_track("local", "1" * 64, title="Track")["id"]
    with ThreadPoolExecutor(max_workers=5) as executor:
        results = list(executor.map(lambda _: library.add_entry(p, track), range(18)))
    assert sorted(e["position"] for e in results) == list(range(18))
    assert len({e["id"] for e in results}) == 18


@pytest.mark.parametrize("source,source_id,metadata", [
    ("local", "../outside.mp3", {"title": "Track"}),
    ("youtube", "https://example.com", {"title": "Track"}),
    ("other", "abcdefghijk", {"title": "Track"}),
    ("local", "1" * 64, {"title": " "}),
    ("local", "1" * 64, {"title": "Track", "track_number": True}),
    ("local", "1" * 64, {"title": "Track", "path": "audio.mp3"}),
])
def test_rejects_invalid_source_or_metadata(tmp_path, source, source_id, metadata):
    library = MusicLibrary(tmp_path / "music.sqlite")
    with pytest.raises(ValueError):
        library.add_track(source, source_id, **metadata)
    assert library.catalogue()["tracks"] == []


def test_refuses_unrelated_and_future_databases(tmp_path):
    unrelated = tmp_path / "other.sqlite"
    with sqlite3.connect(unrelated) as db:
        db.execute("CREATE TABLE unrelated (id TEXT)")
    with pytest.raises(ValueError, match="Not an ImageX"):
        MusicLibrary(unrelated)
    with sqlite3.connect(unrelated) as db:
        assert db.execute("SELECT name FROM sqlite_master").fetchall() == [("unrelated",)]
    future = tmp_path / "music.sqlite"
    MusicLibrary(future)
    with sqlite3.connect(future) as db:
        db.execute("PRAGMA user_version = 99")
    with pytest.raises(ValueError, match="Unsupported"):
        MusicLibrary(future)


def test_v1_catalogue_migrates_without_losing_playlist_or_edits(tmp_path):
    path = tmp_path / "v1.sqlite"
    old = MusicLibrary(path)
    track = old.add_track("local", "1" * 64, title="Edited title")
    playlist = old.create_playlist("Keep me")
    entry = old.add_entry(playlist["id"], track["id"])
    with sqlite3.connect(path) as db:
        for field in ("album_artist", "genre", "release_date", "lyrics"):
            db.execute(f"ALTER TABLE tracks DROP COLUMN {field}")
        db.execute("PRAGMA user_version = 1")
    current = MusicLibrary(path)
    assert current.find_track(track["id"]) == track
    assert current.catalogue()["entries"] == [entry]
    assert current.add_track("local", "1" * 64, title="Metadata from disk") == track
    with sqlite3.connect(path) as db:
        from src.server.music_library import CURRENT_SCHEMA_VERSION
        assert db.execute("PRAGMA user_version").fetchone()[0] == CURRENT_SCHEMA_VERSION
