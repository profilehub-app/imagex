"""Private, versioned storage for the experimental music catalogue.

This module owns metadata and playlist order only. It does not open audio files,
fetch network resources, or expose the catalogue before Safe Mode is integrated.
"""
from __future__ import annotations

from contextlib import closing, contextmanager
from pathlib import Path
import re
import sqlite3
from uuid import uuid4


_SOURCE_IDS = {
    "local": re.compile(r"[a-f0-9]{64}"),
    "youtube": re.compile(r"[A-Za-z0-9_-]{11}"),
}
_APPLICATION_ID = 0x49584D55  # IXMU
_TEXT_FIELDS = ("title", "artist", "album", "album_artist", "genre", "release_date")
_V2_FIELDS = ("album_artist", "genre", "release_date", "lyrics")
_METADATA = ("title", "artist", "album", "disc_number", "track_number", "duration_ms", *_V2_FIELDS)
_SCHEMA = """
CREATE TABLE IF NOT EXISTS tracks (
  id TEXT PRIMARY KEY, source TEXT NOT NULL, source_id TEXT NOT NULL,
  title TEXT NOT NULL, artist TEXT NOT NULL, album TEXT NOT NULL,
  disc_number INTEGER, track_number INTEGER, duration_ms INTEGER,
  UNIQUE (source, source_id)
);
CREATE TABLE IF NOT EXISTS playlists (
  id TEXT PRIMARY KEY, name TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS entries (
  id TEXT PRIMARY KEY,
  playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  track_id TEXT NOT NULL REFERENCES tracks(id),
  position INTEGER NOT NULL,
  UNIQUE (playlist_id, position)
);
"""


def _metadata(values: dict, *, partial: bool = False) -> dict:
    if set(values) - set(_METADATA):
        raise ValueError("Unknown music metadata field")
    defaults = {"artist": "", "album": "", "disc_number": None,
                "track_number": None, "duration_ms": None, **dict.fromkeys(_V2_FIELDS, "")}
    result = dict(values) if partial else {**defaults, **values}
    if not partial and "title" not in result:
        raise ValueError("title is required")
    for name, value in result.items():
        if name in (*_TEXT_FIELDS, "lyrics"):
            if not isinstance(value, str) or len(value.strip()) > (16_000 if name == "lyrics" else 300):
                raise ValueError(f"Invalid {name}")
            result[name] = value.strip()
            if name == "title" and not result[name]:
                raise ValueError("title is required")
        elif value is not None:
            upper = 86_400_000 if name == "duration_ms" else 9999
            if type(value) is not int or not 1 <= value <= upper:
                raise ValueError(f"Invalid {name}")
    return result


class MusicLibrary:
    """A standalone DB, injected by callers. Never reads existing Profile Hub files."""

    def __init__(self, database: Path):
        self.database = Path(database)
        self.database.parent.mkdir(parents=True, exist_ok=True)
        with self._transaction() as db:
            version = db.execute("PRAGMA user_version").fetchone()[0]
            owner = db.execute("PRAGMA application_id").fetchone()[0]
            if owner == 0 and version == 0:
                if db.execute("SELECT 1 FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'").fetchone():
                    raise ValueError("Not an ImageX music catalogue")
                db.execute(f"PRAGMA application_id = {_APPLICATION_ID}")
                for statement in _SCHEMA.strip().split(";"):
                    if statement.strip():
                        db.execute(statement)
                version = 1
                db.execute("PRAGMA user_version = 1")
            elif owner != _APPLICATION_ID:
                raise ValueError("Not an ImageX music catalogue")
            if version == 1:
                for field in _V2_FIELDS:
                    db.execute(f"ALTER TABLE tracks ADD COLUMN {field} TEXT NOT NULL DEFAULT ''")
                db.execute("PRAGMA user_version = 2")
            elif version != 2:
                raise ValueError(f"Unsupported music library schema: {version}")

    @contextmanager
    def _transaction(self, *, write: bool = True):
        with closing(sqlite3.connect(self.database, timeout=5)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA foreign_keys = ON")
            db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield db

    def add_track(self, source: str, source_id: str, **metadata) -> dict:
        """Idempotent import; an existing record keeps its user edits."""
        pattern = _SOURCE_IDS.get(source) if isinstance(source, str) else None
        if pattern is None or not isinstance(source_id, str) or not pattern.fullmatch(source_id):
            raise ValueError("Invalid music source identity")
        data = _metadata(metadata)
        with self._transaction() as db:
            db.execute(
                """INSERT INTO tracks
                   (id, source, source_id, title, artist, album, disc_number, track_number, duration_ms,
                    album_artist, genre, release_date, lyrics)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(source, source_id) DO NOTHING""",
                (uuid4().hex, source, source_id, *(data[field] for field in _METADATA)),
            )
            return dict(db.execute(
                "SELECT * FROM tracks WHERE source = ? AND source_id = ?", (source, source_id)
            ).fetchone())

    def edit_track(self, track_id: str, **changes) -> dict:
        data = _metadata(changes, partial=True)
        with self._transaction() as db:
            if data:
                fields = ", ".join(f"{field} = ?" for field in data)
                db.execute(f"UPDATE tracks SET {fields} WHERE id = ?", (*data.values(), track_id))
            row = db.execute("SELECT * FROM tracks WHERE id = ?", (track_id,)).fetchone()
            if row is None:
                raise KeyError(track_id)
            return dict(row)

    def create_playlist(self, name: str) -> dict:
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 120:
            raise ValueError("Invalid playlist name")
        name = name.strip()
        playlist_id = uuid4().hex
        with self._transaction() as db:
            db.execute("INSERT INTO playlists VALUES (?, ?)", (playlist_id, name))
        return {"id": playlist_id, "name": name}

    def add_entry(self, playlist_id: str, track_id: str) -> dict:
        with self._transaction() as db:
            if not db.execute("SELECT id FROM playlists WHERE id = ?", (playlist_id,)).fetchone():
                raise KeyError(playlist_id)
            if not db.execute("SELECT id FROM tracks WHERE id = ?", (track_id,)).fetchone():
                raise KeyError(track_id)
            position = db.execute(
                "SELECT COALESCE(MAX(position) + 1, 0) FROM entries WHERE playlist_id = ?",
                (playlist_id,),
            ).fetchone()[0]
            entry = {"id": uuid4().hex, "playlist_id": playlist_id, "track_id": track_id, "position": position}
            db.execute("INSERT INTO entries VALUES (?, ?, ?, ?)", tuple(entry.values()))
            return entry

    def reorder(self, playlist_id: str, entry_ids: list[str]) -> None:
        with self._transaction() as db:
            if not db.execute("SELECT id FROM playlists WHERE id = ?", (playlist_id,)).fetchone():
                raise KeyError(playlist_id)
            current = db.execute(
                "SELECT id, track_id FROM entries WHERE playlist_id = ?", (playlist_id,)
            ).fetchall()
            by_id = {row["id"]: row["track_id"] for row in current}
            if len(entry_ids) != len(by_id) or set(entry_ids) != set(by_id):
                raise ValueError("Expected each entry in this playlist exactly once")
            db.execute("DELETE FROM entries WHERE playlist_id = ?", (playlist_id,))
            db.executemany(
                "INSERT INTO entries VALUES (?, ?, ?, ?)",
                [(entry_id, playlist_id, by_id[entry_id], pos) for pos, entry_id in enumerate(entry_ids)],
            )

    def save_local_playlist(self, name: str, items: list[dict], playlist_id: str | None = None) -> dict:
        """Save name and all ordered entries together, retaining occurrence IDs."""
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 120 or len(items) > 500:
            raise ValueError("Invalid playlist")
        name = name.strip()
        target_id = playlist_id or uuid4().hex
        with self._transaction() as db:
            if playlist_id and not db.execute(
                "SELECT 1 FROM playlists WHERE id = ?", (target_id,)
            ).fetchone():
                raise KeyError(target_id)
            previous = {
                row["id"]: row["track_id"] for row in db.execute(
                    "SELECT id, track_id FROM entries WHERE playlist_id = ?", (target_id,)
                )
            }
            entries = []
            seen = set()
            for position, item in enumerate(items):
                track = item["track_id"]
                existing = item.get("id")
                if existing and (existing in seen or previous.get(existing) != track):
                    raise ValueError("Invalid existing playlist entry")
                if not db.execute("SELECT 1 FROM tracks WHERE id = ? AND source = 'local'", (track,)).fetchone():
                    raise ValueError("Not a local track")
                entry_id = existing or uuid4().hex
                seen.add(entry_id)
                entries.append({"id": entry_id, "playlist_id": target_id, "track_id": track, "position": position})
            if playlist_id:
                db.execute("UPDATE playlists SET name = ? WHERE id = ?", (name, target_id))
                db.execute("DELETE FROM entries WHERE playlist_id = ?", (target_id,))
            else:
                db.execute("INSERT INTO playlists (id, name) VALUES (?, ?)", (target_id, name))
            db.executemany("INSERT INTO entries VALUES (?, ?, ?, ?)", [tuple(e.values()) for e in entries])
        return {"playlist": {"id": target_id, "name": name}, "entries": entries}

    def find_track(self, track_id: str) -> dict | None:
        with self._transaction(write=False) as db:
            row = db.execute("SELECT * FROM tracks WHERE id = ?", (track_id,)).fetchone()
            return dict(row) if row is not None else None

    def catalogue(self) -> dict:
        with self._transaction(write=False) as db:
            tracks = db.execute("SELECT * FROM tracks ORDER BY title COLLATE NOCASE, id")
            playlists = db.execute("SELECT * FROM playlists ORDER BY name COLLATE NOCASE, id")
            entries = db.execute("SELECT * FROM entries ORDER BY playlist_id, position")
            return {"tracks": list(map(dict, tracks)), "playlists": list(map(dict, playlists)),
                    "entries": list(map(dict, entries))}
