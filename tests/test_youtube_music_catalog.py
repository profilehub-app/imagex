"""Unit tests for YoutubeMusicCatalogProvider (Phase 2 / C2)."""
from __future__ import annotations

import asyncio
import io
from pathlib import Path

from PIL import Image
import pytest

from src.server.music_catalog_engine import Ctx, PageSpec
from src.server.music_library import MusicLibrary
from src.server.music_metadata_models import MusicRecording, MusicReleaseEdition, MusicReleaseTrack, MusicSourceRef
from src.server.music_sources.youtube_music_catalog import (
    CANONICAL_MOOD_SLUGS,
    YoutubeMusicCatalogProvider,
    reencode_editorial_art,
    validate_editorial_art_url,
)


def _seed_library(tmp_path: Path) -> MusicLibrary:
    lib = MusicLibrary(tmp_path / "catalogue.sqlite3")
    t1 = lib.add_track("local", "a" * 64, title="Chicago", artist="Michael Jackson", album="XSCAPE", duration_ms=245000)
    t2 = lib.add_track(
        "local",
        "b" * 64,
        title="Chicago (Original Version)",
        artist="Michael Jackson",
        album="XSCAPE",
        duration_ms=253000,
    )
    rel = MusicReleaseEdition(
        release_id="local-release:xscape_deluxe",
        album_title="XSCAPE",
        edition_label="Deluxe",
        album_artist="Michael Jackson",
        release_year=2014,
        release_date="2014-05-13",
        total_tracks=17,
        total_discs=1,
        verification_status="verified",
        tracks=[
            MusicReleaseTrack(
                release_id="local-release:xscape_deluxe",
                recording_id="rec_chicago_2014",
                disc_number=1,
                track_number=2,
                recording=MusicRecording(
                    recording_id="rec_chicago_2014",
                    track_id=t1["id"],
                    title="Chicago",
                    track_artists=["Michael Jackson"],
                    duration_ms=245000,
                ),
            ),
            MusicReleaseTrack(
                release_id="local-release:xscape_deluxe",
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
                    source_ref=MusicSourceRef(provider="youtube", external_id="dQw4w9WgXcQ", source_url=None),
                ),
            ),
        ],
    )
    lib.upsert_release_edition(rel)
    return lib


def test_home_and_explore_fallback_without_api_key(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("IMAGEX_YOUTUBE_DATA_API_KEY", raising=False)
    lib = _seed_library(tmp_path)
    prov = YoutubeMusicCatalogProvider(lambda: lib, enable_live_remote=False)
    ctx = Ctx(locale="pt-BR", market="BR")

    async def _run() -> None:
        home = await prov.home(ctx, PageSpec())
        assert home.partial is True
        assert any(i.code == "catalog_provider_unavailable" for i in home.issues)
        shelf_ids = [s.id for s in home.data.items]
        assert "local_releases" in shelf_ids
        assert "local_tracks" in shelf_ids

        explore = await prov.explore(ctx, PageSpec())
        assert explore.partial is True
        moods_shelf = next(s for s in explore.data.items if s.id == "canonical_moods")
        assert {m.ref.id for m in moods_shelf.items} == CANONICAL_MOOD_SLUGS
        assert len(moods_shelf.items) == 12

    asyncio.run(_run())


def test_search_merges_local_and_filters_remote_evidence(tmp_path: Path) -> None:
    lib = _seed_library(tmp_path)

    def _fake_search(q: str, limit: int):
        return [
            {
                "id": "AbCdEfGhIjK",
                "title": "Slave to the Rhythm",
                "artist": "Michael Jackson",
                "video_type": "MUSIC_VIDEO_TYPE_ATV",
                "duration": 255,
            },
            {
                "id": "ShOrT123456",
                "title": "MJ Short Clip",
                "artist": "Random Fan",
                "is_short": True,
                "duration": 20,
            },
            {
                "id": "UgC12345678",
                "title": "Cover Video",
                "artist": "User Channel",
                "is_user_video": True,
                "duration": 180,
            },
        ]

    prov = YoutubeMusicCatalogProvider(lambda: lib, search_extractor=_fake_search)
    ctx = Ctx(locale="en-US", market="US")

    async def _run() -> None:
        res = await prov.search(ctx, "Michael Jackson", "songs", PageSpec(limit=20))
        titles = [s.title for s in res.data.items]
        assert "Chicago" in titles
        assert "Slave to the Rhythm" in titles
        assert "MJ Short Clip" not in titles
        assert "Cover Video" not in titles

        # Remote song cannot export until linked to a local track (§9.4)
        remote_song = next(s for s in res.data.items if s.ref.id == "AbCdEfGhIjK")
        assert remote_song.can_stream is True
        assert remote_song.can_save_offline is True
        assert remote_song.can_export is False

        # Album detail preserves XSCAPE tracks 2 and 10
        alb = await prov.album(ctx, "local-release:xscape_deluxe", PageSpec())
        assert [r.track_number for r in alb.data.tracks.items] == [2, 10]
        assert alb.data.tracks.items[1].song.version_tag == "Original Version"

    asyncio.run(_run())


def test_playlist_mixed_classification_and_song_actions(tmp_path: Path) -> None:
    lib = _seed_library(tmp_path)
    local_track_id = lib.catalogue()["tracks"][0]["id"]

    def _fake_preview(list_id: str):
        return {
            "playlist_id": list_id,
            "title": "Mixed Public List",
            "complete": True,
            "items": [
                {"playlist_item_id": "p1", "position": 0, "video_id": "TrackOne123", "video_title": "Good Track", "channel_name": "Artist A"},
                {"playlist_item_id": "p2", "position": 1, "video_id": "ShortTwo123", "video_title": "Bad Short", "channel_name": "User", "is_short": True},
                {"playlist_item_id": "p3", "position": 2, "video_id": "TrackOne123", "video_title": "Good Track", "channel_name": "Artist A"},
            ],
        }

    prov = YoutubeMusicCatalogProvider(lambda: lib, playlist_preview_fn=_fake_preview)
    ctx = Ctx(locale="pt-BR", market="BR")

    async def _run() -> None:
        pl = await prov.playlist(ctx, "PLmixed12345", PageSpec())
        assert [e.position for e in pl.data.entries.items] == [1, 3]
        assert pl.data.entries.items[0].entry_id != pl.data.entries.items[1].entry_id
        assert pl.data.playlist.track_count is None
        assert any(i.code == "catalog_mixed_collection_filtered" for i in pl.issues)

    asyncio.run(_run())

    # Song actions: remote vs local
    remote_actions = prov.resolve_song_actions("TrackOne123")
    assert remote_actions.stream_path == "/api/music/stream/TrackOne123"
    assert remote_actions.export_path is None
    assert remote_actions.open_at_source == "https://music.youtube.com/watch?v=TrackOne123"

    local_actions = prov.resolve_song_actions(local_track_id)
    assert local_actions.stream_path == f"/api/music/tracks/{local_track_id}/audio"
    assert local_actions.export_path == f"/api/music/catalog/v1/youtube_music/songs/{local_track_id}/export"


def test_editorial_art_validation_and_reencoding() -> None:
    # Disallowed host & IP literals rejected
    with pytest.raises(ValueError):
        validate_editorial_art_url("https://127.0.0.1/secret.jpg")
    with pytest.raises(ValueError):
        validate_editorial_art_url("https://evil.example.com/banner.jpg")
    with pytest.raises(ValueError):
        validate_editorial_art_url("http://lh3.googleusercontent.com/insecure.jpg")

    # Valid small PNG re-encodes cleanly
    buf = io.BytesIO()
    Image.new("RGB", (64, 64), color=(10, 20, 30)).save(buf, format="PNG")
    out_bytes, mime = reencode_editorial_art(buf.getvalue())
    assert mime == "image/png"
    assert len(out_bytes) > 0

    # Invalid image bytes rejected
    with pytest.raises(ValueError):
        reencode_editorial_art(b"not an image at all")
