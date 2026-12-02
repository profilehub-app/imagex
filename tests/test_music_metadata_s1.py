"""Unit and router tests for Stage S1: Recording vs ReleaseEdition, XSCAPE disambiguation, and manual overrides."""
from io import BytesIO

from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image
import pytest

from src.server.music_library import MusicLibrary
from src.server.music_metadata_models import (
    MusicRecording,
    MusicReleaseEdition,
    MusicReleaseTrack,
    ObservedTrackInput,
    format_artist_credit,
    normalize_isrc,
    parse_title_and_version,
    split_track_artists,
)
from src.server.music_router import create_music_router
from src.server.music_sources.musicbrainz import (
    classify_match,
    parse_musicbrainz_release,
    score_release_candidate,
)


def _xscape_deluxe_mb_payload() -> dict:
    tracks_spec = [
        (1, "rec-01", "Love Never Felt So Good", 245000, None, "USSM11402311"),
        (2, "rec-02", "Chicago", 245000, None, "USSM11402312"),
        (3, "rec-03", "Loving You", 195000, None, "USSM11402313"),
        (4, "rec-04", "A Place with No Name", 335000, None, "USSM11402314"),
        (5, "rec-05", "Slave to the Rhythm", 255000, None, "USSM11402315"),
        (6, "rec-06", "Do You Know Where Your Children Are", 276000, None, "USSM11402316"),
        (7, "rec-07", "Blue Gangsta", 254000, None, "USSM11402317"),
        (8, "rec-08", "Xscape", 244000, None, "USSM11402318"),
        (9, "rec-09", "Love Never Felt So Good (Original Version)", 200000, None, "USSM11402319"),
        (10, "rec-10", "Chicago (Original Version)", 248000, None, "USSM11402320"),
        (11, "rec-11", "Loving You (Original Version)", 183000, None, "USSM11402321"),
        (12, "rec-12", "A Place with No Name (Original Version)", 295000, None, "USSM11402322"),
        (13, "rec-13", "Slave to the Rhythm (Original Version)", 275000, None, "USSM11402323"),
        (14, "rec-14", "Do You Know Where Your Children Are (Original Version)", 279000, None, "USSM11402324"),
        (15, "rec-15", "Blue Gangsta (Original Version)", 256000, None, "USSM11402325"),
        (16, "rec-16", "Xscape (Original Version)", 344000, None, "USSM11402326"),
        (17, "rec-17", "Love Never Felt So Good", 246000, "Michael Jackson feat. Justin Timberlake", "USSM11402327"),
    ]
    mb_tracks = []
    for pos, rid, title, length, credit, isrc in tracks_spec:
        artist_credit = [{"name": credit or "Michael Jackson", "joinphrase": ""}]
        mb_tracks.append({
            "position": pos,
            "title": title,
            "length": length,
            "artist-credit": artist_credit,
            "recording": {
                "id": rid,
                "title": title,
                "length": length,
                "isrcs": [isrc],
                "artist-credit": artist_credit,
            },
        })
    return {
        "id": "11111111-1111-1111-1111-111111111111",
        "title": "XSCAPE",
        "disambiguation": "Deluxe",
        "date": "2014-05-13",
        "artist-credit": [{"name": "Michael Jackson", "joinphrase": ""}],
        "media": [{"position": 1, "tracks": mb_tracks}],
    }


def _xscape_standard_mb_payload() -> dict:
    deluxe = _xscape_deluxe_mb_payload()
    return {
        **deluxe,
        "id": "22222222-2222-2222-2222-222222222222",
        "disambiguation": "Standard",
        "media": [{"position": 1, "tracks": deluxe["media"][0]["tracks"][:8]}],
    }


def test_parse_title_and_version_separates_original_and_strips_video_noise():
    assert parse_title_and_version("Chicago (Official Audio)") == ("Chicago", None, "studio")
    assert parse_title_and_version("Chicago (Original Version) [HD]") == (
        "Chicago",
        "Original Version",
        "original_demo",
    )
    assert parse_title_and_version("Love Never Felt So Good (feat. Justin Timberlake)") == (
        "Love Never Felt So Good",
        None,
        "studio",
    )


def test_split_and_format_artist_credit_surgical_featuring():
    main, feat = split_track_artists("Michael Jackson feat. Justin Timberlake")
    assert main == ["Michael Jackson"]
    assert feat == ["Justin Timberlake"]
    assert format_artist_credit(main, feat) == "Michael Jackson feat. Justin Timberlake"

    solo_main, solo_feat = split_track_artists("Michael Jackson")
    assert solo_main == ["Michael Jackson"]
    assert solo_feat == []
    assert format_artist_credit(solo_main, solo_feat) == "Michael Jackson"


def test_isrc_validation_rejects_invalid_strings():
    assert normalize_isrc("us-sm1-14-02312") == "USSM11402312"
    with pytest.raises(ValueError):
        normalize_isrc("NOT-AN-ISRC")


def test_xscape_deluxe_separates_chicago_versions_and_surgical_timberlake_credit():
    deluxe = parse_musicbrainz_release(_xscape_deluxe_mb_payload())
    assert deluxe.album_artist == "Michael Jackson"
    assert deluxe.total_tracks == 17
    assert deluxe.release_year == 2014

    by_num = {t.track_number: t for t in deluxe.tracks}
    chicago_2014 = by_num[2].recording
    chicago_orig = by_num[10].recording
    assert chicago_2014 is not None and chicago_orig is not None
    assert chicago_2014.recording_id != chicago_orig.recording_id
    assert chicago_2014.title == "Chicago"
    assert chicago_2014.recording_type == "studio"
    assert chicago_orig.title == "Chicago"
    assert chicago_orig.version_tag == "Original Version"
    assert chicago_orig.recording_type == "original_demo"

    # Justin Timberlake appears ONLY on track 17, never on album_artist or tracks 1..16
    for pos in range(1, 17):
        assert by_num[pos].recording.featuring_artists == []  # type: ignore[union-attr]
    assert by_num[17].recording.featuring_artists == ["Justin Timberlake"]  # type: ignore[union-attr]


def test_scoring_prefers_xscape_deluxe_17_over_standard_8_as_verified():
    deluxe = parse_musicbrainz_release(_xscape_deluxe_mb_payload())
    standard = parse_musicbrainz_release(_xscape_standard_mb_payload())

    observed = [
        ObservedTrackInput(
            title=t.recording.title + (f" ({t.recording.version_tag})" if t.recording.version_tag else ""),
            duration_ms=t.recording.duration_ms,
            track_number=t.track_number,
        )
        for t in deluxe.tracks
        if t.recording is not None
    ]

    deluxe_scored = deluxe.model_copy(
        update={
            "match_confidence": score_release_candidate(
                deluxe,
                album_title="XSCAPE",
                album_artist="Michael Jackson",
                track_count=17,
                observed_tracks=observed,
            )
        }
    )
    standard_scored = standard.model_copy(
        update={
            "match_confidence": score_release_candidate(
                standard,
                album_title="XSCAPE",
                album_artist="Michael Jackson",
                track_count=17,
                observed_tracks=observed,
            )
        }
    )

    status, ranked = classify_match([standard_scored, deluxe_scored])
    assert status == "verified"
    assert ranked[0].release_id == deluxe.release_id
    assert ranked[0].match_confidence >= 0.95
    assert ranked[0].match_confidence - ranked[1].match_confidence >= 0.10


def test_classify_match_marks_close_tie_as_ambiguous():
    a = MusicReleaseEdition(
        release_id="mb-release:a",
        album_title="XSCAPE",
        album_artist="Michael Jackson",
        match_confidence=0.88,
    )
    b = MusicReleaseEdition(
        release_id="mb-release:b",
        album_title="XSCAPE",
        album_artist="Michael Jackson",
        match_confidence=0.84,
    )
    status, _ = classify_match([a, b])
    assert status == "ambiguous"


def test_sqlite_persists_editions_and_protects_manual_override_fields(tmp_path):
    lib = MusicLibrary(tmp_path / "catalogue.sqlite3")
    deluxe = parse_musicbrainz_release(_xscape_deluxe_mb_payload())
    saved = lib.upsert_release_edition(deluxe)
    assert len(saved.tracks) == 17

    # User manually edits edition_label and track 2 title
    patched_rel = lib.patch_release_edition(
        deluxe.release_id,
        patch=__import__("src.server.music_metadata_models", fromlist=["ReleasePatchInput"]).ReleasePatchInput(
            edition_label="Deluxe (Edição Física)"
        ),
    )
    assert patched_rel.verification_status == "manual"
    assert "edition_label" in patched_rel.manual_override_fields

    # Automatic re-enrichment must NOT overwrite manual_override_fields
    re_enriched = lib.upsert_release_edition(deluxe, manual=False)
    assert re_enriched.edition_label == "Deluxe (Edição Física)"
    assert re_enriched.verification_status == "manual"


def test_metadata_router_endpoints_safe_mode_origin_and_cover_upload(tmp_path):
    safe_mode = {"enabled": False}
    deluxe = parse_musicbrainz_release(_xscape_deluxe_mb_payload())

    def fake_search(**kwargs):
        return "verified", [deluxe.model_copy(update={"match_confidence": 0.98, "verification_status": "verified"})]

    app = FastAPI()
    app.include_router(
        create_music_router(
            tmp_path,
            ffprobe=None,
            safe_mode_enabled=lambda: safe_mode["enabled"],
            metadata_search_editions=fake_search,
        )
    )
    client = TestClient(app, base_url="http://127.0.0.1:8100", client=("127.0.0.1", 50000))
    origin = {"Origin": "http://127.0.0.1:8100"}

    # Seed release
    lib = MusicLibrary(tmp_path / "catalogue.sqlite3")
    lib.upsert_release_edition(deluxe)

    # Search editions works with valid Origin
    res = client.post(
        "/api/music/metadata/search-editions",
        json={"album_title": "XSCAPE", "album_artist": "Michael Jackson", "track_count": 17},
        headers=origin,
    )
    assert res.status_code == 200
    assert res.json()["verification_status"] == "verified"

    # PATCH without Origin MUST be blocked (403 CSRF guard)
    res_no_origin = client.patch(
        f"/api/music/metadata/release/{deluxe.release_id}",
        json={"edition_label": "Deluxe Remastered"},
    )
    assert res_no_origin.status_code == 403

    # PATCH with valid Origin succeeds and locks field
    res_patch = client.patch(
        f"/api/music/metadata/release/{deluxe.release_id}",
        json={"edition_label": "Deluxe Remastered"},
        headers=origin,
    )
    assert res_patch.status_code == 200
    assert res_patch.json()["edition_label"] == "Deluxe Remastered"
    assert res_patch.json()["verification_status"] == "manual"

    # Upload square cover succeeds and serves via GET /metadata/covers/{cover_id}
    img = Image.new("RGB", (600, 600), (160, 110, 70))
    buf = BytesIO()
    img.save(buf, format="JPEG")
    res_cover = client.post(
        f"/api/music/metadata/release/{deluxe.release_id}/cover",
        files={"file": ("cover.jpg", buf.getvalue(), "image/jpeg")},
        headers=origin,
    )
    assert res_cover.status_code == 200
    cover_id = res_cover.json()["cover_art"]["cover_id"]
    assert client.get(f"/api/music/metadata/covers/{cover_id}").status_code == 200

    # Safe Mode blocks metadata & cover endpoints with 403
    safe_mode["enabled"] = True
    assert client.get(f"/api/music/metadata/covers/{cover_id}").status_code == 403
    assert client.get("/api/music/metadata/releases").status_code == 403
