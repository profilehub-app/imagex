"""Tests for MusicImportService & Spotify/YouTube pagination (Phase 6 / F2)."""
from __future__ import annotations

import json
from pathlib import Path

import pytest

from src.server.music_import_service import (
    ImportRevisionConflictError,
    ImportSourceNotPublicError,
    MusicImportService,
)
from src.server.music_library import MusicLibrary
from src.server.music_metadata_models import MusicRecording, MusicReleaseEdition, MusicReleaseTrack
from src.server.music_sources.spotify_import import (
    SpotifySourceNotPublicError,
    extract_spotify_embed_data,
    parse_spotify_link,
)


def _seed_xscape_lib(tmp_path: Path) -> MusicLibrary:
    lib = MusicLibrary(tmp_path / "catalogue.sqlite3")
    t1 = lib.add_track("local", "1" * 64, title="Chicago", artist="Michael Jackson", album="XSCAPE", duration_ms=245000)
    t2 = lib.add_track("local", "2" * 64, title="Chicago (Original Version)", artist="Michael Jackson", album="XSCAPE", duration_ms=253000)
    rel = MusicReleaseEdition(
        release_id="rel_xscape",
        album_title="XSCAPE",
        edition_label="Deluxe",
        album_artist="Michael Jackson",
        release_year=2014,
        tracks=[
            MusicReleaseTrack(
                release_id="rel_xscape",
                recording_id="rec_chicago_2014",
                disc_number=1,
                track_number=2,
                recording=MusicRecording(
                    recording_id="rec_chicago_2014",
                    track_id=t1["id"],
                    title="Chicago",
                    version_tag=None,
                    track_artists=["Michael Jackson"],
                    duration_ms=245000,
                ),
            ),
            MusicReleaseTrack(
                release_id="rel_xscape",
                recording_id="rec_chicago_orig",
                disc_number=1,
                track_number=10,
                recording=MusicRecording(
                    recording_id="rec_chicago_orig",
                    track_id=t2["id"],
                    title="Chicago",
                    version_tag="Original Version",
                    track_artists=["Michael Jackson"],
                    duration_ms=253000,
                ),
            ),
        ],
    )
    lib.upsert_release_edition(rel)
    return lib


def test_youtube_205_entries_full_pagination_and_duplicates(tmp_path: Path) -> None:
    lib = MusicLibrary(tmp_path / "cat.sqlite3")

    # Simulate a 205-track YouTube playlist with duplicate video IDs at positions 1 and 205
    total = 205

    def _fake_yt_page(list_id: str, *, offset: int = 0, batch_size: int = 50):
        end = min(total, offset + batch_size)
        rows = []
        for idx in range(offset, end):
            pos = idx + 1
            vid = "DupVid12345" if pos in (1, 205) else f"Vid{pos:08d}"
            rows.append({
                "origin_entry_id": f"yt_{pos}_{vid}",
                "position": pos,
                "kind": "song",
                "video_id": vid,
                "title": f"Track {pos}",
                "artists": ["Artist"],
                "duration_ms": 200000,
            })
        has_more = end < total
        return {
            "playlist_id": list_id,
            "title": "Big 205 Playlist",
            "items": rows,
            "has_more": has_more,
            "next_offset": end if has_more else None,
            "total_hint": total,
        }

    svc = MusicImportService(lambda: lib, youtube_page_fn=_fake_yt_page)
    prv = svc.detect_provider_and_preview("loopback:dev1", "https://music.youtube.com/playlist?list=PLbig205list")
    assert prv["provider"] == "youtube_music"
    assert len(prv["items"]) == 50

    # Start job (idempotent on same request_id)
    started = svc.start_job("loopback:dev1", prv["preview_id"], "req_idemp_1")
    started_dup = svc.start_job("loopback:dev1", prv["preview_id"], "req_idemp_1")
    assert started["job_id"] == started_dup["job_id"]
    assert started["state"] == "completed"

    # Paginate all 205 entries through get_job
    collected = []
    cursor = None
    while True:
        page = svc.get_job("loopback:dev1", started["job_id"], cursor=cursor, limit=50)
        collected.extend(page["items"])
        cursor = page["next_cursor"]
        if not cursor:
            break

    assert len(collected) == 205
    assert collected[0]["position"] == 1
    assert collected[-1]["position"] == 205
    # Duplicates at 1 and 205 keep distinct entry_ids
    assert collected[0]["entry_id"] != collected[-1]["entry_id"]


def test_spotify_partial_window_and_chicago_version_matching(tmp_path: Path) -> None:
    lib = _seed_xscape_lib(tmp_path)

    # 1. Embed HTML with 2 rows out of trackCount=100 -> strictly marked access='partial', enumeration_complete=False
    embed_payload = {
        "props": {
            "pageProps": {
                "state": {
                    "data": {
                        "entity": {
                            "name": "MJ XSCAPE Test",
                            "trackCount": 100,
                            "trackList": [
                                {"title": "Chicago", "subtitle": "Michael Jackson", "duration": 245000, "uri": "spotify:track:aaa"},
                                {"title": "Chicago (Original Version)", "subtitle": "Michael Jackson", "duration": 253000, "uri": "spotify:track:bbb"},
                                {"title": "Chicago (Live Demo)", "subtitle": "Michael Jackson", "duration": 250000, "uri": "spotify:track:ccc"},
                            ],
                        }
                    }
                }
            }
        }
    }
    html = f'<html><script id="__NEXT_DATA__">{json.dumps(embed_payload)}</script></html>'
    parsed = extract_spotify_embed_data(html, entity_kind="playlist", entity_id="37i9dQZF1DXcBWIGoYBM5M")
    assert parsed["access"] == "partial"
    assert parsed["enumeration_complete"] is False

    svc = MusicImportService(lambda: lib, spotify_fetch_fn=lambda url: parsed)
    prv = svc.detect_provider_and_preview("loopback:dev1", "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M")
    started = svc.start_job("loopback:dev1", prv["preview_id"], "req_sp_1")
    job = svc.get_job("loopback:dev1", started["job_id"])

    assert job["enumeration_complete"] is False
    assert job["state"] == "partial"
    e1, e2, e3 = job["items"]
    # Exact match: Chicago -> rec_chicago_2014; Chicago (Original Version) -> rec_chicago_orig
    assert e1["match_status"] == "matched"
    assert e1["selected_ref"]["id"] == "rec_chicago_2014"
    assert e2["match_status"] == "matched"
    assert e2["selected_ref"]["id"] == "rec_chicago_orig"
    # Divergent version (Live Demo) -> review, NOT falsely cross-matched!
    assert e3["match_status"] == "review"
    assert e3["selected_ref"] is None

    # Patch entry with optimistic concurrency
    patched = svc.patch_entry(
        "loopback:dev1",
        started["job_id"],
        e3["entry_id"],
        selected_ref={"provider": "device", "kind": "song", "id": "rec_chicago_orig"},
        expected_revision=1,
    )
    assert patched["revision"] == 2
    assert patched["match_status"] == "matched"

    # Stale expected_revision=1 -> 409 ImportRevisionConflictError
    with pytest.raises(ImportRevisionConflictError) as exc_info:
        svc.patch_entry(
            "loopback:dev1",
            started["job_id"],
            e3["entry_id"],
            selected_ref=None,
            expected_revision=1,
        )
    assert exc_info.value.status_code == 409


def test_spotify_private_and_link_parser(tmp_path: Path) -> None:
    assert parse_spotify_link("https://open.spotify.com/intl-pt/playlist/37i9dQZF1DXcBWIGoYBM5M?si=123") == (
        "playlist",
        "37i9dQZF1DXcBWIGoYBM5M",
    )
    lib = MusicLibrary(tmp_path / "cat.sqlite3")
    svc = MusicImportService(
        lambda: lib,
        spotify_fetch_fn=lambda url: (_ for _ in ()).throw(SpotifySourceNotPublicError("source_not_public")),
    )
    with pytest.raises(ImportSourceNotPublicError) as exc_info:
        svc.detect_provider_and_preview("loopback:dev1", "https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M")
    assert exc_info.value.status_code == 403
    assert exc_info.value.detail == "source_not_public"


def test_sync_public_source_reuses_persistent_delta_alias_cache(tmp_path: Path) -> None:
    from src.server.music_import_service import _save_ytm_match_cache

    lib = MusicLibrary(tmp_path / "cat.sqlite3")
    _save_ytm_match_cache(
        lib,
        {
            "spotify:track:AAA111": {
                "video_id": "LGFHNitBATw",
                "cover_url": "https://i.scdn.co/image/test_cover_1",
            }
        },
        now=1700000000.0,
    )

    def fake_spotify(_url: str) -> dict:
        return {
            "provider": "spotify",
            "entity_kind": "playlist",
            "entity_id": "4U0as2Of9TBrrQW0nriVVf",
            "title": "For the GYM bros",
            "description": "Updated gym mix",
            "cover_url": "https://image-cdn-ak.spotifycdn.com/image/playlist_cover",
            "total_hint": 2,
            "access": "public",
            "enumeration_complete": True,
            "items": [
                {
                    "origin_entry_id": "spotify:track:AAA111",
                    "position": 1,
                    "kind": "song",
                    "title": "Nada Sem Pero",
                    "raw_title": "Nada Sem Pero",
                    "version_tag": None,
                    "artists": ["Eternxlkz"],
                    "duration_ms": 152452,
                    "cover_url": "https://i.scdn.co/image/test_cover_1",
                },
                {
                    "origin_entry_id": "spotify:track:BBB222",
                    "position": 2,
                    "kind": "song",
                    "title": "New Unseen Song",
                    "raw_title": "New Unseen Song",
                    "version_tag": None,
                    "artists": ["Artist Two"],
                    "duration_ms": 180000,
                    "cover_url": "https://i.scdn.co/image/test_cover_2",
                },
            ],
        }

    svc = MusicImportService(lambda: lib, spotify_fetch_fn=fake_spotify)
    synced = svc.sync_public_source(
        "loopback:dev1",
        "https://open.spotify.com/playlist/4U0as2Of9TBrrQW0nriVVf",
    )
    assert synced["title"] == "For the GYM bros"
    assert synced["description"] == "Updated gym mix"
    assert synced["cover_url"] == "https://image-cdn-ak.spotifycdn.com/image/playlist_cover"
    assert synced["cached_hits"] == 1
    assert synced["matched"] == 1
    assert synced["items"][0]["selected_ref"] == {
        "provider": "youtube_music",
        "kind": "song",
        "id": "LGFHNitBATw",
    }
    assert synced["items"][0]["match_status"] == "matched"
    assert synced["items"][1]["match_status"] == "pending_match"
