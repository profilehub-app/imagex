"""Private, versioned storage for the experimental music catalogue.

This module owns metadata, release editions, recordings, and playlist order only.
It does not open audio files, fetch network resources, or expose the catalogue
before Safe Mode is integrated.
"""
from __future__ import annotations

from contextlib import closing, contextmanager
import json
from pathlib import Path
import re
import sqlite3
from time import time
from uuid import uuid4

from .music_metadata_models import (
    MusicCoverArt,
    MusicRecording,
    MusicReleaseEdition,
    MusicReleaseTrack,
    MusicSourceRef,
    ReleasePatchInput,
    TrackMetadataPatchInput,
)


_SOURCE_IDS = {
    "local": re.compile(r"[a-f0-9]{64}"),
    "youtube": re.compile(r"[A-Za-z0-9_-]{11}"),
}
_APPLICATION_ID = 0x49584D55  # IXMU
CURRENT_SCHEMA_VERSION = 5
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
_METADATA_SCHEMA = """
CREATE TABLE IF NOT EXISTS releases (
  release_id TEXT PRIMARY KEY,
  album_title TEXT NOT NULL,
  edition_label TEXT,
  album_artist TEXT NOT NULL,
  release_year INTEGER,
  release_date TEXT,
  total_tracks INTEGER,
  total_discs INTEGER NOT NULL DEFAULT 1,
  cover_json TEXT,
  match_confidence REAL NOT NULL DEFAULT 0.0,
  verification_status TEXT NOT NULL DEFAULT 'unmatched',
  manual_override_fields_json TEXT NOT NULL DEFAULT '[]',
  updated_at REAL NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS recordings (
  recording_id TEXT PRIMARY KEY,
  track_id TEXT REFERENCES tracks(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  version_tag TEXT,
  recording_type TEXT NOT NULL DEFAULT 'unknown',
  track_artists_json TEXT NOT NULL DEFAULT '[]',
  featuring_artists_json TEXT NOT NULL DEFAULT '[]',
  duration_ms INTEGER,
  recording_year INTEGER,
  isrc TEXT,
  source_ref_json TEXT,
  manual_override_fields_json TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE IF NOT EXISTS release_tracks (
  release_id TEXT NOT NULL REFERENCES releases(release_id) ON DELETE CASCADE,
  recording_id TEXT NOT NULL REFERENCES recordings(recording_id) ON DELETE CASCADE,
  disc_number INTEGER NOT NULL DEFAULT 1,
  track_number INTEGER NOT NULL,
  PRIMARY KEY (release_id, disc_number, track_number)
);
"""
_V3_SCHEMA = """
CREATE TABLE IF NOT EXISTS catalog_aliases (
  provider TEXT NOT NULL,
  kind TEXT NOT NULL,
  external_id TEXT NOT NULL,
  local_id TEXT NOT NULL,
  updated_at REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (provider, kind, external_id)
);
CREATE INDEX IF NOT EXISTS idx_catalog_aliases_local ON catalog_aliases(local_id);
CREATE TABLE IF NOT EXISTS import_jobs (
  job_id TEXT PRIMARY KEY,
  import_id TEXT NOT NULL,
  owner_scope TEXT NOT NULL,
  request_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  source_url TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'queued',
  revision INTEGER NOT NULL DEFAULT 1,
  total_hint INTEGER,
  seen INTEGER NOT NULL DEFAULT 0,
  enumeration_complete INTEGER NOT NULL DEFAULT 0,
  next_source_cursor TEXT,
  retry_after_ts REAL,
  error_code TEXT,
  created_at REAL NOT NULL DEFAULT 0,
  updated_at REAL NOT NULL DEFAULT 0,
  UNIQUE(owner_scope, request_id)
);
CREATE TABLE IF NOT EXISTS import_entries (
  job_id TEXT NOT NULL REFERENCES import_jobs(job_id) ON DELETE CASCADE,
  entry_id TEXT NOT NULL,
  origin_entry_id TEXT,
  position INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'song',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  match_status TEXT NOT NULL DEFAULT 'pending_match',
  candidates_json TEXT NOT NULL DEFAULT '[]',
  selected_ref_json TEXT,
  updated_at REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (job_id, entry_id)
);
CREATE INDEX IF NOT EXISTS idx_import_entries_pos ON import_entries(job_id, position);
CREATE TABLE IF NOT EXISTS local_music_folders (
  folder_id TEXT PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_scan_at REAL,
  track_count INTEGER NOT NULL DEFAULT 0
);
"""
_V4_SCHEMA = """
CREATE TABLE IF NOT EXISTS podcast_feeds (
  feed_id TEXT PRIMARY KEY,
  feed_url TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  publisher TEXT,
  description TEXT,
  category TEXT,
  language TEXT,
  art_url TEXT,
  art_id TEXT,
  etag TEXT,
  last_modified TEXT,
  last_fetched_at REAL,
  is_seed INTEGER NOT NULL DEFAULT 0,
  created_at REAL NOT NULL DEFAULT 0,
  updated_at REAL NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS podcast_episodes (
  episode_id TEXT PRIMARY KEY,
  feed_id TEXT NOT NULL REFERENCES podcast_feeds(feed_id) ON DELETE CASCADE,
  guid TEXT NOT NULL,
  title TEXT NOT NULL,
  published_at TEXT,
  duration_ms INTEGER,
  description TEXT,
  explicit INTEGER,
  enclosure_url TEXT NOT NULL,
  enclosure_mime TEXT,
  enclosure_bytes INTEGER,
  chapters_json TEXT NOT NULL DEFAULT '[]',
  art_url TEXT,
  art_id TEXT,
  updated_at REAL NOT NULL DEFAULT 0,
  UNIQUE(feed_id, guid)
);
CREATE INDEX IF NOT EXISTS idx_podcast_episodes_feed_pub ON podcast_episodes(feed_id, published_at DESC);
"""

_V5_SCHEMA = """
CREATE TABLE IF NOT EXISTS playlist_revisions (
  playlist_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 1,
  items_json TEXT NOT NULL DEFAULT '[]',
  updated_at REAL NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS playlist_collaborators (
  playlist_id TEXT NOT NULL,
  collaborator_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'editor',
  joined_at REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (playlist_id, collaborator_id),
  FOREIGN KEY (playlist_id) REFERENCES playlist_revisions(playlist_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS playlist_invites (
  invite_code TEXT PRIMARY KEY,
  playlist_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'editor',
  created_by TEXT NOT NULL,
  expires_at REAL NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (playlist_id) REFERENCES playlist_revisions(playlist_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS playlist_activity_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  playlist_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  created_at REAL NOT NULL DEFAULT 0,
  FOREIGN KEY (playlist_id) REFERENCES playlist_revisions(playlist_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_playlist_activity_pl ON playlist_activity_log(playlist_id, id DESC);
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


def _row_to_recording(row: sqlite3.Row) -> MusicRecording:
    return MusicRecording(
        recording_id=row["recording_id"],
        track_id=row["track_id"],
        title=row["title"],
        version_tag=row["version_tag"],
        recording_type=row["recording_type"],
        track_artists=json.loads(row["track_artists_json"] or "[]"),
        featuring_artists=json.loads(row["featuring_artists_json"] or "[]"),
        duration_ms=row["duration_ms"],
        recording_year=row["recording_year"],
        isrc=row["isrc"],
        source_ref=MusicSourceRef.model_validate_json(row["source_ref_json"]) if row["source_ref_json"] else None,
        manual_override_fields=json.loads(row["manual_override_fields_json"] or "[]"),
    )


def _row_to_release(row: sqlite3.Row, tracks: list[MusicReleaseTrack]) -> MusicReleaseEdition:
    return MusicReleaseEdition(
        release_id=row["release_id"],
        album_title=row["album_title"],
        edition_label=row["edition_label"],
        album_artist=row["album_artist"],
        release_year=row["release_year"],
        release_date=row["release_date"],
        total_tracks=row["total_tracks"],
        total_discs=row["total_discs"],
        cover_art=MusicCoverArt.model_validate_json(row["cover_json"]) if row["cover_json"] else None,
        match_confidence=row["match_confidence"],
        verification_status=row["verification_status"],
        manual_override_fields=json.loads(row["manual_override_fields_json"] or "[]"),
        tracks=tracks,
    )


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
            if version > CURRENT_SCHEMA_VERSION:
                raise ValueError(f"Unsupported music library schema: {version}")
            if version == 1:
                for field in _V2_FIELDS:
                    db.execute(f"ALTER TABLE tracks ADD COLUMN {field} TEXT NOT NULL DEFAULT ''")
                version = 2
                db.execute("PRAGMA user_version = 2")
            for statement in _METADATA_SCHEMA.strip().split(";"):
                if statement.strip():
                    db.execute(statement)
            db.execute("CREATE TABLE IF NOT EXISTS saved_catalog_playlists (playlist_id TEXT PRIMARY KEY, snapshot_json TEXT NOT NULL)")
            if version == 2:
                for statement in _V3_SCHEMA.strip().split(";"):
                    if statement.strip():
                        db.execute(statement)
                version = 3
                db.execute("PRAGMA user_version = 3")
            if version == 3:
                for statement in _V4_SCHEMA.strip().split(";"):
                    if statement.strip():
                        db.execute(statement)
                version = 4
                db.execute("PRAGMA user_version = 4")
            if version == 4:
                for statement in _V5_SCHEMA.strip().split(";"):
                    if statement.strip():
                        db.execute(statement)
                version = 5
                db.execute("PRAGMA user_version = 5")
            elif version != CURRENT_SCHEMA_VERSION:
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

    def save_catalog_playlist(self, playlist_id: str, snapshot: dict) -> dict:
        with self._transaction() as db:
            db.execute(
                "INSERT INTO saved_catalog_playlists VALUES (?, ?) ON CONFLICT(playlist_id) DO NOTHING",
                (playlist_id, json.dumps(snapshot, ensure_ascii=False)),
            )
            row = db.execute("SELECT snapshot_json FROM saved_catalog_playlists WHERE playlist_id = ?", (playlist_id,)).fetchone()
            return json.loads(row["snapshot_json"])

    def list_saved_catalog_playlists(self) -> list[dict]:
        with self._transaction(write=False) as db:
            rows = db.execute("SELECT snapshot_json FROM saved_catalog_playlists ORDER BY playlist_id")
            return [json.loads(row["snapshot_json"]) for row in rows]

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

    # ---- Stage S1: Recordings, Release Editions & Manual Override Persistence ----

    def _upsert_recording_in_tx(self, db: sqlite3.Connection, recording: MusicRecording, *, manual: bool = False) -> MusicRecording:
        existing_row = db.execute(
            "SELECT * FROM recordings WHERE recording_id = ?", (recording.recording_id,)
        ).fetchone()
        if existing_row is not None and not manual:
            existing = _row_to_recording(existing_row)
            locked = set(existing.manual_override_fields)
            merged_data = recording.model_dump()
            existing_data = existing.model_dump()
            for field in locked:
                if field in existing_data:
                    merged_data[field] = existing_data[field]
            merged_data["manual_override_fields"] = sorted(locked | set(recording.manual_override_fields))
            recording = MusicRecording.model_validate(merged_data)

        db.execute(
            """INSERT INTO recordings
               (recording_id, track_id, title, version_tag, recording_type,
                track_artists_json, featuring_artists_json, duration_ms,
                recording_year, isrc, source_ref_json, manual_override_fields_json)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(recording_id) DO UPDATE SET
                 track_id = excluded.track_id,
                 title = excluded.title,
                 version_tag = excluded.version_tag,
                 recording_type = excluded.recording_type,
                 track_artists_json = excluded.track_artists_json,
                 featuring_artists_json = excluded.featuring_artists_json,
                 duration_ms = excluded.duration_ms,
                 recording_year = excluded.recording_year,
                 isrc = excluded.isrc,
                 source_ref_json = excluded.source_ref_json,
                 manual_override_fields_json = excluded.manual_override_fields_json""",
            (
                recording.recording_id,
                recording.track_id,
                recording.title,
                recording.version_tag,
                recording.recording_type,
                json.dumps(recording.track_artists),
                json.dumps(recording.featuring_artists),
                recording.duration_ms,
                recording.recording_year,
                recording.isrc,
                recording.source_ref.model_dump_json() if recording.source_ref else None,
                json.dumps(sorted(set(recording.manual_override_fields))),
            ),
        )
        return recording

    def upsert_recording(self, recording: MusicRecording, *, manual: bool = False) -> MusicRecording:
        with self._transaction() as db:
            return self._upsert_recording_in_tx(db, recording, manual=manual)

    def get_recording(self, recording_id: str) -> MusicRecording | None:
        with self._transaction(write=False) as db:
            row = db.execute("SELECT * FROM recordings WHERE recording_id = ?", (recording_id,)).fetchone()
            return _row_to_recording(row) if row is not None else None

    def upsert_release_edition(self, edition: MusicReleaseEdition, *, manual: bool = False, create_only: bool = False) -> MusicReleaseEdition:
        """Persist a release edition and its tracks, respecting manual_override_fields."""
        with self._transaction() as db:
            existing_row = db.execute(
                "SELECT * FROM releases WHERE release_id = ?", (edition.release_id,)
            ).fetchone()
            if existing_row is not None and create_only:
                if edition.cover_art is not None:
                    existing_cover_valid = False
                    if existing_row["cover_json"]:
                        try:
                            existing_cover = MusicCoverArt.model_validate_json(existing_row["cover_json"])
                            if re.fullmatch(r"[a-f0-9]{64}\.(?:jpg|png)", existing_cover.cover_id):
                                cpath = self.database.parent / "covers" / existing_cover.cover_id
                                existing_cover_valid = cpath.is_file() and cpath.stat().st_size > 0
                        except Exception:
                            existing_cover_valid = False
                    if not existing_cover_valid:
                        db.execute(
                            "UPDATE releases SET cover_json = ?, updated_at = ? WHERE release_id = ?",
                            (edition.cover_art.model_dump_json(), time(), edition.release_id),
                        )
            else:
                if existing_row is not None and not manual:
                    existing = _row_to_release(existing_row, [])
                    locked = set(existing.manual_override_fields)
                    merged_data = edition.model_dump(exclude={"tracks"})
                    existing_data = existing.model_dump(exclude={"tracks"})
                    for field in locked:
                        if field in existing_data:
                            merged_data[field] = existing_data[field]
                    if existing.verification_status == "manual":
                        merged_data["verification_status"] = "manual"
                    merged_data["manual_override_fields"] = sorted(locked | set(edition.manual_override_fields))
                    edition = MusicReleaseEdition.model_validate({**merged_data, "tracks": edition.tracks})

                db.execute(
                    """INSERT INTO releases
                       (release_id, album_title, edition_label, album_artist, release_year,
                        release_date, total_tracks, total_discs, cover_json, match_confidence,
                        verification_status, manual_override_fields_json, updated_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                       ON CONFLICT(release_id) DO UPDATE SET
                         album_title = excluded.album_title,
                         edition_label = excluded.edition_label,
                         album_artist = excluded.album_artist,
                         release_year = excluded.release_year,
                         release_date = excluded.release_date,
                         total_tracks = excluded.total_tracks,
                         total_discs = excluded.total_discs,
                         cover_json = excluded.cover_json,
                         match_confidence = excluded.match_confidence,
                         verification_status = excluded.verification_status,
                         manual_override_fields_json = excluded.manual_override_fields_json,
                         updated_at = excluded.updated_at""",
                    (
                        edition.release_id,
                        edition.album_title,
                        edition.edition_label,
                        edition.album_artist,
                        edition.release_year,
                        edition.release_date,
                        edition.total_tracks,
                        edition.total_discs,
                        edition.cover_art.model_dump_json() if edition.cover_art else None,
                        edition.match_confidence,
                        edition.verification_status,
                        json.dumps(sorted(set(edition.manual_override_fields))),
                        time(),
                    ),
                )

                if edition.tracks:
                    db.execute("DELETE FROM release_tracks WHERE release_id = ?", (edition.release_id,))
                    for rel_track in edition.tracks:
                        if rel_track.recording is not None:
                            if not create_only or not db.execute(
                                "SELECT 1 FROM recordings WHERE recording_id = ?", (rel_track.recording_id,)
                            ).fetchone():
                                self._upsert_recording_in_tx(db, rel_track.recording, manual=manual)
                        db.execute(
                            """INSERT INTO release_tracks (release_id, recording_id, disc_number, track_number)
                               VALUES (?, ?, ?, ?)""",
                            (edition.release_id, rel_track.recording_id, rel_track.disc_number, rel_track.track_number),
                        )
        return self.get_release_edition(edition.release_id)  # type: ignore[return-value]

    def get_release_edition(self, release_id: str) -> MusicReleaseEdition | None:
        with self._transaction(write=False) as db:
            row = db.execute("SELECT * FROM releases WHERE release_id = ?", (release_id,)).fetchone()
            if row is None:
                return None
            track_rows = db.execute(
                """SELECT rt.release_id, rt.recording_id, rt.disc_number, rt.track_number,
                          r.track_id, r.title, r.version_tag, r.recording_type,
                          r.track_artists_json, r.featuring_artists_json, r.duration_ms,
                          r.recording_year, r.isrc, r.source_ref_json, r.manual_override_fields_json
                   FROM release_tracks rt
                   JOIN recordings r ON r.recording_id = rt.recording_id
                   WHERE rt.release_id = ?
                   ORDER BY rt.disc_number, rt.track_number""",
                (release_id,),
            ).fetchall()
            tracks = [
                MusicReleaseTrack(
                    release_id=tr["release_id"],
                    recording_id=tr["recording_id"],
                    disc_number=tr["disc_number"],
                    track_number=tr["track_number"],
                    recording=_row_to_recording(tr),
                )
                for tr in track_rows
            ]
            if not tracks and row["album_title"]:
                fallback_rows = db.execute(
                    """SELECT id, source, source_id, title, artist, album,
                              disc_number, track_number, duration_ms, release_date
                       FROM tracks
                       WHERE LOWER(TRIM(album)) = LOWER(TRIM(?))
                       ORDER BY COALESCE(disc_number, 1), COALESCE(track_number, 9999), title COLLATE NOCASE""",
                    (row["album_title"],),
                ).fetchall()
                for idx, ft in enumerate(fallback_rows, start=1):
                    artist_str = (ft["artist"] or row["album_artist"] or "").strip()
                    artists = [a.strip() for a in artist_str.split(",") if a.strip()] or ([row["album_artist"]] if row["album_artist"] else [])
                    rec_year = None
                    if ft["release_date"] and len(str(ft["release_date"])) >= 4 and str(ft["release_date"])[:4].isdigit():
                        rec_year = int(str(ft["release_date"])[:4])
                    tracks.append(
                        MusicReleaseTrack(
                            release_id=release_id,
                            recording_id=ft["id"],
                            disc_number=ft["disc_number"] or 1,
                            track_number=ft["track_number"] or idx,
                            recording=MusicRecording(
                                recording_id=ft["id"],
                                track_id=ft["id"],
                                title=ft["title"],
                                version_tag=None,
                                recording_type="studio",
                                track_artists=artists,
                                featuring_artists=[],
                                duration_ms=ft["duration_ms"],
                                recording_year=rec_year,
                                isrc=None,
                                source_ref=MusicSourceRef(
                                    provider=ft["source"],
                                    external_id=ft["source_id"],
                                    source_url=None,
                                ),
                                manual_override_fields=[],
                            ),
                        )
                    )
            return _row_to_release(row, tracks)

    def list_release_editions(self) -> list[MusicReleaseEdition]:
        with self._transaction(write=False) as db:
            ids = [
                r["release_id"]
                for r in db.execute("SELECT release_id FROM releases ORDER BY album_title COLLATE NOCASE, release_id")
            ]
        return [ed for rid in ids if (ed := self.get_release_edition(rid)) is not None]

    def patch_release_edition(self, release_id: str, patch: ReleasePatchInput) -> MusicReleaseEdition:
        """Apply manual edits or a user-chosen candidate edition, locking edited fields."""
        if patch.apply_candidate is not None:
            cand = patch.apply_candidate.model_copy(
                update={
                    "release_id": release_id,
                    "verification_status": "manual",
                    "manual_override_fields": sorted(
                        set(patch.apply_candidate.manual_override_fields)
                        | {"album_title", "edition_label", "album_artist", "release_year", "release_date", "total_tracks"}
                    ),
                }
            )
            return self.upsert_release_edition(cand, manual=True)

        existing = self.get_release_edition(release_id)
        if existing is None:
            raise KeyError(release_id)

        updates = patch.model_dump(exclude_unset=True, exclude={"apply_candidate"})
        locked = sorted(set(existing.manual_override_fields) | set(updates.keys()))
        updated = existing.model_copy(
            update={**updates, "verification_status": "manual", "manual_override_fields": locked}
        )
        return self.upsert_release_edition(updated, manual=True)

    def set_release_cover(self, release_id: str, cover: MusicCoverArt) -> MusicReleaseEdition:
        existing = self.get_release_edition(release_id)
        if existing is None:
            raise KeyError(release_id)
        locked = sorted(set(existing.manual_override_fields) | {"cover_art"})
        updated = existing.model_copy(
            update={"cover_art": cover, "verification_status": "manual", "manual_override_fields": locked}
        )
        return self.upsert_release_edition(updated, manual=True)

    def delete_release_edition(self, release_id: str) -> bool:
        """Idempotently remove a release edition and its track links from SQLite."""
        rid = (release_id or "").strip()
        if not rid:
            return False
        with self._transaction(write=True) as db:
            db.execute("DELETE FROM release_tracks WHERE release_id = ?", (rid,))
            cur = db.execute("DELETE FROM releases WHERE release_id = ?", (rid,))
            return cur.rowcount > 0

    def find_cover_source_url(self, cover_id: str) -> str | None:
        """Find a stored remote source_url for a missing cover_id across releases."""
        cid = (cover_id or "").strip()
        if not cid:
            return None
        with self._transaction(write=False) as db:
            rows = db.execute(
                "SELECT cover_json FROM releases WHERE cover_json IS NOT NULL AND cover_json LIKE ?",
                (f"%{cid}%",),
            ).fetchall()
        for row in rows:
            try:
                data = json.loads(row["cover_json"])
            except Exception:
                continue
            if isinstance(data, dict) and data.get("cover_id") == cid:
                src_url = str(data.get("source_url") or "").strip()
                if src_url.startswith(("http://", "https://")):
                    return src_url
        return None

    def patch_recording(self, recording_id: str, patch: TrackMetadataPatchInput) -> MusicRecording:
        """Apply manual edits to a recording and optional release track position."""
        with self._transaction() as db:
            row = db.execute("SELECT * FROM recordings WHERE recording_id = ?", (recording_id,)).fetchone()
            if row is None:
                raise KeyError(recording_id)
            existing = _row_to_recording(row)
            raw_updates = patch.model_dump(exclude_unset=True)
            rel_id = raw_updates.pop("release_id", None)
            disc_num = raw_updates.pop("disc_number", None)
            track_num = raw_updates.pop("track_number", None)

            locked = sorted(set(existing.manual_override_fields) | set(raw_updates.keys()))
            updated = existing.model_copy(update={**raw_updates, "manual_override_fields": locked})
            self._upsert_recording_in_tx(db, updated, manual=True)

            if rel_id and track_num is not None:
                db.execute(
                    "DELETE FROM release_tracks WHERE release_id = ? AND recording_id = ?",
                    (rel_id, recording_id),
                )
                db.execute(
                    """INSERT OR REPLACE INTO release_tracks (release_id, recording_id, disc_number, track_number)
                       VALUES (?, ?, ?, ?)""",
                    (rel_id, recording_id, disc_num or 1, track_num),
                )
            return updated

    def replace_local_blob(self, track_id: str, new_source_id: str, **changes) -> tuple[dict, str, bool]:
        """Atomically update a local track's content hash after in-place re-tagging.

        Returns (updated_track, old_source_id, old_blob_still_referenced).
        """
        if not isinstance(new_source_id, str) or not _SOURCE_IDS["local"].fullmatch(new_source_id):
            raise ValueError("Invalid local audio digest")
        data = _metadata(changes, partial=True) if changes else {}
        with self._transaction() as db:
            row = db.execute("SELECT * FROM tracks WHERE id = ? AND source = 'local'", (track_id,)).fetchone()
            if row is None:
                raise KeyError(track_id)
            old_source_id = row["source_id"]
            if new_source_id != old_source_id:
                collision = db.execute(
                    "SELECT id FROM tracks WHERE source = 'local' AND source_id = ? AND id != ?",
                    (new_source_id, track_id),
                ).fetchone()
                if collision is not None:
                    raise ValueError("Retagged audio matches an existing track digest")
            updates = {"source_id": new_source_id, **data}
            fields = ", ".join(f"{field} = ?" for field in updates)
            db.execute(f"UPDATE tracks SET {fields} WHERE id = ?", (*updates.values(), track_id))
            still_used = bool(
                db.execute(
                    "SELECT 1 FROM tracks WHERE source = 'local' AND source_id = ?",
                    (old_source_id,),
                ).fetchone()
            )
            updated = dict(db.execute("SELECT * FROM tracks WHERE id = ?", (track_id,)).fetchone())
            return updated, old_source_id, still_used

    def find_track_release_context(self, track_id: str) -> tuple[str | None, str | None]:
        """Resolve linked (recording_id, release_id) for a local track when already associated."""
        with self._transaction(write=False) as db:
            rec_row = db.execute(
                "SELECT recording_id FROM recordings WHERE track_id = ? LIMIT 1",
                (track_id,),
            ).fetchone()
            if rec_row is None:
                return None, None
            recording_id = rec_row["recording_id"]
            rel_row = db.execute(
                "SELECT release_id FROM release_tracks WHERE recording_id = ? LIMIT 1",
                (recording_id,),
            ).fetchone()
            release_id = rel_row["release_id"] if rel_row is not None else None
            return recording_id, release_id

    # ---- Schema v3: Catalog Aliases & Local Music Folders ----

    def set_catalog_alias(self, provider: str, kind: str, external_id: str, local_id: str) -> dict:
        now = time()
        with self._transaction() as db:
            db.execute(
                """INSERT INTO catalog_aliases (provider, kind, external_id, local_id, updated_at)
                   VALUES (?, ?, ?, ?, ?)
                   ON CONFLICT(provider, kind, external_id)
                   DO UPDATE SET local_id = excluded.local_id, updated_at = excluded.updated_at""",
                (provider, kind, external_id, local_id, now),
            )
            return {
                "provider": provider,
                "kind": kind,
                "external_id": external_id,
                "local_id": local_id,
                "updated_at": now,
            }

    def get_catalog_alias(self, provider: str, kind: str, external_id: str) -> str | None:
        with self._transaction(write=False) as db:
            row = db.execute(
                "SELECT local_id FROM catalog_aliases WHERE provider = ? AND kind = ? AND external_id = ?",
                (provider, kind, external_id),
            ).fetchone()
            return str(row["local_id"]) if row is not None else None

    def find_aliases_for_local_id(self, local_id: str) -> list[dict]:
        with self._transaction(write=False) as db:
            rows = db.execute(
                "SELECT provider, kind, external_id, local_id, updated_at FROM catalog_aliases WHERE local_id = ?",
                (local_id,),
            ).fetchall()
            return [dict(r) for r in rows]

    def list_local_folders(self) -> list[dict]:
        with self._transaction(write=False) as db:
            rows = db.execute(
                "SELECT folder_id, path, enabled, last_scan_at, track_count FROM local_music_folders ORDER BY path ASC"
            ).fetchall()
            return [
                {
                    "folder_id": r["folder_id"],
                    "path": r["path"],
                    "enabled": bool(r["enabled"]),
                    "last_scan_at": r["last_scan_at"],
                    "track_count": int(r["track_count"] or 0),
                }
                for r in rows
            ]

    def get_local_folder(self, folder_id: str) -> dict | None:
        with self._transaction(write=False) as db:
            r = db.execute(
                "SELECT folder_id, path, enabled, last_scan_at, track_count FROM local_music_folders WHERE folder_id = ?",
                (folder_id,),
            ).fetchone()
            if r is None:
                return None
            return {
                "folder_id": r["folder_id"],
                "path": r["path"],
                "enabled": bool(r["enabled"]),
                "last_scan_at": r["last_scan_at"],
                "track_count": int(r["track_count"] or 0),
            }

    def add_local_folder(self, folder_path: str) -> dict:
        norm = str(folder_path).strip()
        if not norm:
            raise ValueError("folder_path_required")
        with self._transaction() as db:
            existing = db.execute(
                "SELECT folder_id, path, enabled, last_scan_at, track_count FROM local_music_folders WHERE path = ?",
                (norm,),
            ).fetchone()
            if existing is not None:
                return {
                    "folder_id": existing["folder_id"],
                    "path": existing["path"],
                    "enabled": bool(existing["enabled"]),
                    "last_scan_at": existing["last_scan_at"],
                    "track_count": int(existing["track_count"] or 0),
                }
            fid = uuid4().hex
            db.execute(
                "INSERT INTO local_music_folders (folder_id, path, enabled, last_scan_at, track_count) VALUES (?, ?, 1, NULL, 0)",
                (fid, norm),
            )
            return {
                "folder_id": fid,
                "path": norm,
                "enabled": True,
                "last_scan_at": None,
                "track_count": 0,
            }

    def update_local_folder(
        self,
        folder_id: str,
        *,
        enabled: bool | None = None,
        last_scan_at: float | None = None,
        track_count: int | None = None,
    ) -> dict:
        with self._transaction() as db:
            row = db.execute(
                "SELECT folder_id, path, enabled, last_scan_at, track_count FROM local_music_folders WHERE folder_id = ?",
                (folder_id,),
            ).fetchone()
            if row is None:
                raise KeyError(folder_id)
            new_enabled = int(enabled) if enabled is not None else int(row["enabled"])
            new_scan = last_scan_at if last_scan_at is not None else row["last_scan_at"]
            new_count = int(track_count) if track_count is not None else int(row["track_count"] or 0)
            db.execute(
                "UPDATE local_music_folders SET enabled = ?, last_scan_at = ?, track_count = ? WHERE folder_id = ?",
                (new_enabled, new_scan, new_count, folder_id),
            )
            return {
                "folder_id": folder_id,
                "path": row["path"],
                "enabled": bool(new_enabled),
                "last_scan_at": new_scan,
                "track_count": new_count,
            }

    def delete_local_folder(self, folder_id: str) -> bool:
        with self._transaction() as db:
            cur = db.execute("DELETE FROM local_music_folders WHERE folder_id = ?", (folder_id,))
            return cur.rowcount > 0

    # ---- Schema v4: Podcasts RSS Feeds & Episodes (Phase 7 / F3 / P1) ----

    def upsert_podcast_feed(
        self,
        *,
        feed_id: str,
        feed_url: str,
        title: str,
        publisher: str | None = None,
        description: str | None = None,
        category: str | None = None,
        language: str | None = None,
        art_url: str | None = None,
        art_id: str | None = None,
        etag: str | None = None,
        last_modified: str | None = None,
        last_fetched_at: float | None = None,
        is_seed: bool = False,
    ) -> dict:
        now = time()
        with self._transaction() as db:
            existing = db.execute(
                "SELECT feed_id, created_at, is_seed FROM podcast_feeds WHERE feed_id = ? OR feed_url = ?",
                (feed_id, feed_url),
            ).fetchone()
            target_id = existing["feed_id"] if existing is not None else feed_id
            created = existing["created_at"] if existing is not None else now
            seed_flag = int(bool(is_seed) or (bool(existing["is_seed"]) if existing is not None else False))
            if existing is not None:
                db.execute(
                    """UPDATE podcast_feeds
                       SET feed_url = ?, title = ?, publisher = ?, description = ?, category = ?,
                           language = ?, art_url = ?, art_id = ?, etag = ?, last_modified = ?,
                           last_fetched_at = ?, is_seed = ?, updated_at = ?
                       WHERE feed_id = ?""",
                    (
                        feed_url,
                        title.strip()[:300],
                        (publisher or "").strip()[:200] or None,
                        (description or "").strip()[:4000] or None,
                        (category or "").strip()[:120] or None,
                        (language or "").strip()[:32] or None,
                        art_url,
                        art_id,
                        etag,
                        last_modified,
                        last_fetched_at,
                        seed_flag,
                        now,
                        target_id,
                    ),
                )
            else:
                db.execute(
                    """INSERT INTO podcast_feeds
                       (feed_id, feed_url, title, publisher, description, category, language,
                        art_url, art_id, etag, last_modified, last_fetched_at, is_seed, created_at, updated_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        target_id,
                        feed_url,
                        title.strip()[:300],
                        (publisher or "").strip()[:200] or None,
                        (description or "").strip()[:4000] or None,
                        (category or "").strip()[:120] or None,
                        (language or "").strip()[:32] or None,
                        art_url,
                        art_id,
                        etag,
                        last_modified,
                        last_fetched_at,
                        seed_flag,
                        created,
                        now,
                    ),
                )
            row = db.execute("SELECT * FROM podcast_feeds WHERE feed_id = ?", (target_id,)).fetchone()
            return dict(row)

    def touch_podcast_feed_headers(
        self,
        feed_id: str,
        *,
        etag: str | None = None,
        last_modified: str | None = None,
        last_fetched_at: float | None = None,
    ) -> dict | None:
        now = time()
        with self._transaction() as db:
            row = db.execute("SELECT * FROM podcast_feeds WHERE feed_id = ?", (feed_id,)).fetchone()
            if row is None:
                return None
            db.execute(
                """UPDATE podcast_feeds
                   SET etag = ?, last_modified = ?, last_fetched_at = ?, updated_at = ?
                   WHERE feed_id = ?""",
                (
                    etag if etag is not None else row["etag"],
                    last_modified if last_modified is not None else row["last_modified"],
                    last_fetched_at if last_fetched_at is not None else now,
                    now,
                    feed_id,
                ),
            )
            updated = db.execute("SELECT * FROM podcast_feeds WHERE feed_id = ?", (feed_id,)).fetchone()
            return dict(updated) if updated else None

    def get_podcast_feed(self, feed_id: str) -> dict | None:
        with self._transaction(write=False) as db:
            row = db.execute("SELECT * FROM podcast_feeds WHERE feed_id = ?", (feed_id,)).fetchone()
            return dict(row) if row is not None else None

    def get_podcast_feed_by_url(self, feed_url: str) -> dict | None:
        with self._transaction(write=False) as db:
            row = db.execute("SELECT * FROM podcast_feeds WHERE feed_url = ?", (feed_url,)).fetchone()
            return dict(row) if row is not None else None

    def list_podcast_feeds(self) -> list[dict]:
        with self._transaction(write=False) as db:
            rows = db.execute(
                "SELECT * FROM podcast_feeds ORDER BY updated_at DESC, title ASC"
            ).fetchall()
            return [dict(r) for r in rows]

    def upsert_podcast_episodes(self, feed_id: str, episodes: list[dict]) -> list[dict]:
        """Upsert episodes keyed by (feed_id, guid).

        Preserves stable `episode_id` even if the enclosure URL changes for an existing GUID.
        """
        now = time()
        saved: list[dict] = []
        with self._transaction() as db:
            for ep in episodes:
                guid = str(ep["guid"]).strip()
                existing = db.execute(
                    "SELECT episode_id FROM podcast_episodes WHERE feed_id = ? AND guid = ?",
                    (feed_id, guid),
                ).fetchone()
                ep_id = existing["episode_id"] if existing is not None else str(ep["episode_id"])
                explicit_val = ep.get("explicit")
                explicit_int = None if explicit_val is None else (1 if explicit_val else 0)
                chapters_json = json.dumps(ep.get("chapters") or [], ensure_ascii=False)
                if existing is not None:
                    db.execute(
                        """UPDATE podcast_episodes
                           SET title = ?, published_at = ?, duration_ms = ?, description = ?,
                               explicit = ?, enclosure_url = ?, enclosure_mime = ?, enclosure_bytes = ?,
                               chapters_json = ?, art_url = ?, art_id = ?, updated_at = ?
                           WHERE episode_id = ?""",
                        (
                            str(ep["title"]).strip()[:300],
                            ep.get("published_at"),
                            ep.get("duration_ms"),
                            (ep.get("description") or "").strip()[:8000] or None,
                            explicit_int,
                            str(ep["enclosure_url"]).strip(),
                            ep.get("enclosure_mime"),
                            ep.get("enclosure_bytes"),
                            chapters_json,
                            ep.get("art_url"),
                            ep.get("art_id"),
                            now,
                            ep_id,
                        ),
                    )
                else:
                    db.execute(
                        """INSERT INTO podcast_episodes
                           (episode_id, feed_id, guid, title, published_at, duration_ms, description,
                            explicit, enclosure_url, enclosure_mime, enclosure_bytes, chapters_json,
                            art_url, art_id, updated_at)
                           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                        (
                            ep_id,
                            feed_id,
                            guid,
                            str(ep["title"]).strip()[:300],
                            ep.get("published_at"),
                            ep.get("duration_ms"),
                            (ep.get("description") or "").strip()[:8000] or None,
                            explicit_int,
                            str(ep["enclosure_url"]).strip(),
                            ep.get("enclosure_mime"),
                            ep.get("enclosure_bytes"),
                            chapters_json,
                            ep.get("art_url"),
                            ep.get("art_id"),
                            now,
                        ),
                    )
                row = db.execute("SELECT * FROM podcast_episodes WHERE episode_id = ?", (ep_id,)).fetchone()
                if row is not None:
                    saved.append(dict(row))
        return saved

    def get_podcast_episode(self, episode_id: str) -> dict | None:
        with self._transaction(write=False) as db:
            row = db.execute("SELECT * FROM podcast_episodes WHERE episode_id = ?", (episode_id,)).fetchone()
            return dict(row) if row is not None else None

    def list_podcast_episodes(self, feed_id: str, *, limit: int = 200, offset: int = 0) -> list[dict]:
        with self._transaction(write=False) as db:
            rows = db.execute(
                """SELECT * FROM podcast_episodes
                   WHERE feed_id = ?
                   ORDER BY COALESCE(published_at, '') DESC, updated_at DESC, episode_id ASC
                   LIMIT ? OFFSET ?""",
                (feed_id, int(limit), int(offset)),
            ).fetchall()
            return [dict(r) for r in rows]

    def search_podcasts_and_episodes(
        self,
        query: str,
        *,
        include_podcasts: bool = True,
        include_episodes: bool = True,
        limit: int = 50,
    ) -> tuple[list[dict], list[dict]]:
        tokens = [t for t in re.split(r"\s+", (query or "").strip().lower()) if t]
        if not tokens:
            return [], []
        podcasts: list[dict] = []
        episodes: list[dict] = []
        with self._transaction(write=False) as db:
            if include_podcasts:
                all_feeds = db.execute("SELECT * FROM podcast_feeds ORDER BY updated_at DESC").fetchall()
                for row in all_feeds:
                    hay = " ".join(
                        str(row[col] or "") for col in ("title", "publisher", "description", "category")
                    ).lower()
                    if all(tok in hay for tok in tokens):
                        podcasts.append(dict(row))
                        if len(podcasts) >= limit:
                            break
            if include_episodes:
                all_eps = db.execute(
                    """SELECT e.*, f.title AS feed_title, f.publisher AS feed_publisher
                       FROM podcast_episodes e
                       JOIN podcast_feeds f ON f.feed_id = e.feed_id
                       ORDER BY COALESCE(e.published_at, '') DESC, e.updated_at DESC"""
                ).fetchall()
                for row in all_eps:
                    hay = " ".join(
                        str(row[col] or "")
                        for col in ("title", "description", "feed_title", "feed_publisher")
                    ).lower()
                    if all(tok in hay for tok in tokens):
                        episodes.append(dict(row))
                        if len(episodes) >= limit:
                            break
        return podcasts, episodes
