"""Unit tests for deterministic album audio candidate matching (album_audio_matcher)."""
from __future__ import annotations

from src.server.music_sources.album_audio_matcher import (
    AlbumTrackCandidate,
    ExpectedAlbumTrack,
    duration_tolerance_ms,
    normalize_artist,
    normalize_text,
    normalize_title_base,
    score_album_track_candidate,
    select_best_album_track_candidate,
)


def _invincible_expected(**overrides) -> ExpectedAlbumTrack:
    base = dict(
        title="You Rock My World",
        artists=("Michael Jackson",),
        album_id="MPREb_invincible",
        album_title="Invincible",
        expected_duration_ms=339_000,  # 5:39 album audio
    )
    base.update(overrides)
    return ExpectedAlbumTrack(**base)


def test_normalization_helpers() -> None:
    assert normalize_text("Café del Mar — Deluxe") == "cafe del mar deluxe"
    assert normalize_artist("Michael Jackson - Topic") == "michael jackson"
    assert normalize_artist("Daft Punk feat. Pharrell Williams") == "daft punk"
    assert normalize_title_base("You Rock My World (feat. Chris Tucker)") == "you rock my world"
    assert normalize_title_base("You Rock My World ft. Chris Tucker") == "you rock my world"
    assert normalize_title_base("You Rock My World [Official Audio]") == "you rock my world"
    assert duration_tolerance_ms(339_000) == 10_170
    assert duration_tolerance_ms(60_000) == 5_000


def test_you_rock_my_world_accepts_album_atv_and_rejects_omv_and_radio_edit() -> None:
    expected = _invincible_expected()

    atv_album = AlbumTrackCandidate(
        video_id="atv53900001",
        title="You Rock My World",
        artists=("Michael Jackson - Topic",),
        video_type="MUSIC_VIDEO_TYPE_ATV",
        album_id="MPREb_invincible",
        album_title="Invincible",
        duration_ms=339_000,
    )
    omv_1332 = AlbumTrackCandidate(
        video_id="1-7ABIM2qdU",
        title="You Rock My World (Official Video)",
        artists=("Michael Jackson",),
        video_type="MUSIC_VIDEO_TYPE_OMV",
        album_id="MPREb_invincible",
        album_title="Invincible",
        duration_ms=812_000,  # 13:32 short film OMV
    )
    mislabeled_long_atv = AlbumTrackCandidate(
        video_id="long8120001",
        title="You Rock My World",
        artists=("Michael Jackson",),
        video_type="MUSIC_VIDEO_TYPE_ATV",
        album_id="MPREb_invincible",
        album_title="Invincible",
        duration_ms=812_000,
    )
    radio_edit_425 = AlbumTrackCandidate(
        video_id="rad26500001",
        title="You Rock My World (Radio Edit)",
        artists=("Michael Jackson",),
        video_type="MUSIC_VIDEO_TYPE_ATV",
        album_id="MPREb_invincible",
        album_title="Invincible",
        duration_ms=265_000,  # 4:25
    )

    res_atv = score_album_track_candidate(expected, atv_album)
    assert res_atv.accepted is True
    assert res_atv.score == 100

    res_omv = score_album_track_candidate(expected, omv_1332)
    assert res_omv.accepted is False
    assert res_omv.reject_reason == "rejected_video_type:MUSIC_VIDEO_TYPE_OMV"

    res_long = score_album_track_candidate(expected, mislabeled_long_atv)
    assert res_long.accepted is False
    assert res_long.reject_reason == "duration_mismatch"

    res_radio = score_album_track_candidate(expected, radio_edit_425)
    assert res_radio.accepted is False
    assert res_radio.reject_reason == "negative_term:radio edit"

    picked = select_best_album_track_candidate(
        expected, [omv_1332, radio_edit_425, mislabeled_long_atv, atv_album]
    )
    assert picked is not None
    assert picked[0].video_id == "atv53900001"


def test_rejects_cover_karaoke_and_divergent_editions() -> None:
    expected = _invincible_expected()
    for bad_title, expected_term in (
        ("You Rock My World (Karaoke Version)", "karaoke"),
        ("You Rock My World (Acoustic Cover)", "cover"),
        ("You Rock My World (Tribute)", "tribute"),
        ("You Rock My World (Sped Up)", "sped up"),
        ("You Rock My World (Slowed + Reverb)", "slowed"),
        ("You Rock My World (8D Audio)", "8d"),
        ("You Rock My World (Live)", "live"),
        ("You Rock My World (Remix)", "remix"),
        ("You Rock My World (Instrumental)", "instrumental"),
        ("You Rock My World (Short Film)", "short film"),
    ):
        cand = AlbumTrackCandidate(
            video_id="bad12345678",
            title=bad_title,
            artists=("Michael Jackson",),
            video_type="MUSIC_VIDEO_TYPE_ATV",
            album_id="MPREb_invincible",
            album_title="Invincible",
            duration_ms=339_000,
        )
        res = score_album_track_candidate(expected, cand)
        assert res.accepted is False
        assert res.reject_reason == f"negative_term:{expected_term}"


def test_accepts_feat_variations_and_counterpart_scoring() -> None:
    expected = _invincible_expected(
        title="You Rock My World (feat. Chris Tucker)",
        expected_duration_ms=None,
    )
    cand = AlbumTrackCandidate(
        video_id="atv53900002",
        title="You Rock My World",
        artists=("Michael Jackson - Topic",),
        video_type="MUSIC_VIDEO_TYPE_ATV",
        album_id="MPREb_invincible",
        album_title="Invincible",
        duration_ms=339_000,
        from_counterpart=True,
    )
    res = score_album_track_candidate(expected, cand)
    assert res.accepted is True
    assert res.score == 90  # 45 (album_id) + 30 (album_title) + 15 (from_counterpart)


def test_duration_tolerance_and_score_threshold() -> None:
    expected = _invincible_expected()
    tol = duration_tolerance_ms(339_000)  # 10170ms

    within_tol = AlbumTrackCandidate(
        video_id="tol12345678",
        title="You Rock My World",
        artists=("Michael Jackson",),
        video_type="MUSIC_VIDEO_TYPE_ATV",
        album_id="MPREb_invincible",
        album_title="Invincible",
        duration_ms=339_000 + tol,
    )
    res_ok = score_album_track_candidate(expected, within_tol)
    assert res_ok.accepted is True
    assert res_ok.score == 90  # 45 + 30 + 15

    outside_tol = AlbumTrackCandidate(
        video_id="out12345678",
        title="You Rock My World",
        artists=("Michael Jackson",),
        video_type="MUSIC_VIDEO_TYPE_ATV",
        album_id="MPREb_invincible",
        album_title="Invincible",
        duration_ms=339_000 + tol + 1,
    )
    res_fail = score_album_track_candidate(expected, outside_tol)
    assert res_fail.accepted is False
    assert res_fail.reject_reason == "duration_mismatch"

    # Without album_id/album_title match, score is below 70 even with exact duration
    unrelated_album = AlbumTrackCandidate(
        video_id="comp1234567",
        title="You Rock My World",
        artists=("Michael Jackson",),
        video_type="MUSIC_VIDEO_TYPE_ATV",
        album_id="MPREb_other_compilation",
        album_title="Greatest Hits",
        duration_ms=339_000,
    )
    res_low = score_album_track_candidate(expected, unrelated_album)
    assert res_low.accepted is False
    assert res_low.score == 25
    assert res_low.reject_reason == "score_below_threshold"


def test_no_atv_candidates_returns_none() -> None:
    expected = _invincible_expected()
    candidates = [
        AlbumTrackCandidate(
            video_id="omv12345678",
            title="You Rock My World",
            artists=("Michael Jackson",),
            video_type="MUSIC_VIDEO_TYPE_OMV",
            album_id="MPREb_invincible",
            album_title="Invincible",
            duration_ms=339_000,
        ),
        AlbumTrackCandidate(
            video_id="ugc12345678",
            title="You Rock My World",
            artists=("Michael Jackson",),
            video_type="MUSIC_VIDEO_TYPE_UGC",
            album_id="MPREb_invincible",
            album_title="Invincible",
            duration_ms=339_000,
        ),
        AlbumTrackCandidate(
            video_id="sht12345678",
            title="You Rock My World",
            artists=("Michael Jackson",),
            video_type="MUSIC_VIDEO_TYPE_SHORT",
            album_id="MPREb_invincible",
            album_title="Invincible",
            duration_ms=339_000,
        ),
        AlbumTrackCandidate(
            video_id="liv12345678",
            title="You Rock My World",
            artists=("Michael Jackson",),
            video_type="MUSIC_VIDEO_TYPE_LIVE",
            album_id="MPREb_invincible",
            album_title="Invincible",
            duration_ms=339_000,
        ),
    ]
    assert select_best_album_track_candidate(expected, candidates) is None


def test_accepts_album_version_suffix_on_official_atv() -> None:
    expected = ExpectedAlbumTrack(
        title="You Rock My World",
        artists=["Michael Jackson"],
        album_id="MPREb_invincible2001",
        album_title="Invincible",
        expected_duration_ms=339_000,
    )
    cand = AlbumTrackCandidate(
        video_id="ATVAlbVer01",
        video_type="MUSIC_VIDEO_TYPE_ATV",
        title="You Rock My World (Album Version)",
        artists=["Michael Jackson"],
        album_id="MPREb_invincible2001",
        album_title="Invincible",
        duration_ms=339_000,
    )
    res = score_album_track_candidate(expected, cand)
    assert res.accepted is True
    assert res.title_similarity >= 0.99


def test_accepts_counterpart_atv_without_album_id_when_omv_duration_untrusted() -> None:
    expected = ExpectedAlbumTrack(
        title="You Rock My World",
        artists=["Michael Jackson"],
        album_id="MPREb_invincible2001",
        album_title="Invincible",
        expected_duration_ms=None,
    )
    cand = AlbumTrackCandidate(
        video_id="ATVCounter1",
        video_type="MUSIC_VIDEO_TYPE_ATV",
        title="You Rock My World",
        artists=["Michael Jackson"],
        album_id=None,
        album_title="Invincible",
        duration_ms=339_000,
        from_counterpart=True,
    )
    res = score_album_track_candidate(expected, cand)
    assert res.accepted is True
    assert res.score >= 70
