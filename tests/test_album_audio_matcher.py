"""Unit tests for deterministic album audio candidate matching (album_audio_matcher)."""
from __future__ import annotations

from src.server.music_sources.album_audio_matcher import (
    AlbumTrackCandidate,
    ExpectedAlbumTrack,
    MIN_PLAYLIST_ACCEPT_SCORE,
    clean_expected_music_video_title,
    decide_catalog_audio,
    duration_tolerance_ms,
    normalize_artist,
    normalize_text,
    normalize_title_base,
    score_album_track_candidate,
    score_playlist_audio_candidate,
    select_best_album_track_candidate,
    select_best_playlist_audio_candidate,
)


def test_catalog_video_credit_and_film_attribution_keep_version_constraints():
    from dataclasses import replace
    video = ExpectedAlbumTrack(title="Band and Guest - Song (Official Video) HD", artists=("Band",),
                               source_id="clip", source_type="MUSIC_VIDEO_TYPE_OMV")
    track = AlbumTrackCandidate(video_id="recording", title="Song (feat. Guest)", artists=("Band",),
                                  video_type="MUSIC_VIDEO_TYPE_ATV", counterpart_of="clip", from_counterpart=True)
    assert decide_catalog_audio(video, [track]).candidate == track
    for wrong in ("Song (feat. Someone)", "Song (Live) (feat. Guest)", "Song", "Song (feat. Guest) [Remix]"):
        assert not decide_catalog_audio(video, [replace(track, title=wrong)]).candidate
    film = replace(track, title='Song (From "Movie" Soundtrack)')
    single = replace(video, title="Band - Song (Official Video) HD")
    assert decide_catalog_audio(single, [film]).candidate == film
    for wrong in ('Song (From "Movie" Soundtrack) (Demo)', 'Song (Remastered)', 'Song (Radio Edit)'):
        assert not decide_catalog_audio(single, [replace(film, title=wrong)]).candidate
    assert not decide_catalog_audio(single, [replace(film, from_counterpart=False)]).candidate


def test_catalog_audio_requires_independent_binding_and_matching_version():
    from dataclasses import replace
    expected = ExpectedAlbumTrack(title="Luz (Demo)", artists=("Artista",), album_id="edition",
                                  source_id="clip", source_type="MUSIC_VIDEO_TYPE_OMV",
                                  expected_duration_ms=180000, video_duration_ms=780000,
                                  primary_artist_id="artist", explicit=True, isrc="recording")
    candidate = AlbumTrackCandidate(video_id="audio", title=expected.title, artists=expected.artists,
                                    album_id=expected.album_id, video_type="MUSIC_VIDEO_TYPE_ATV",
                                    from_counterpart=True, counterpart_of="clip", duration_ms=180000)
    assert decide_catalog_audio(expected, [candidate]).candidate == candidate
    assert decide_catalog_audio(expected, [candidate], False).status == "retryable_error"
    for change in [
        dict(video_type=None), dict(video_id="clip"), dict(album_id=None), dict(album_id="other"),
        dict(counterpart_of="other"), dict(title="Luz"), dict(version_tag="live"), dict(explicit=False),
        dict(primary_artist_id="other"), dict(isrc="other"), dict(duration_ms=expected.video_duration_ms),
    ]:
        assert decide_catalog_audio(expected, [replace(candidate, **change)]).status == "unavailable", change
    for sign in (-1, 1):
        limit = duration_tolerance_ms(expected.expected_duration_ms)
        for extra in (0, 1):
            item = replace(candidate, duration_ms=expected.expected_duration_ms + sign * (limit + extra))
            assert bool(decide_catalog_audio(expected, [item]).candidate) == (not extra)
    textual = replace(candidate, from_counterpart=False, counterpart_of=None)
    assert not decide_catalog_audio(expected, [textual]).candidate
    listed = replace(textual, listed_in_edition="edition")
    assert decide_catalog_audio(expected, [listed]).candidate
    assert decide_catalog_audio(expected, [listed, replace(candidate, video_id="other")]).reason == "ambiguous_pair"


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


def test_clean_expected_music_video_title_strips_video_wrappers_and_preserves_editions() -> None:
    assert clean_expected_music_video_title("Thinking Out Loud (Official Music Video)") == "Thinking Out Loud"
    assert clean_expected_music_video_title("Someone Like You (Official HD Video)") == "Someone Like You"
    assert clean_expected_music_video_title("Set Fire to the Rain [Official 4K Video]") == "Set Fire to the Rain"
    assert clean_expected_music_video_title("Evidências (Clipe Oficial)") == "Evidências"
    assert clean_expected_music_video_title("Despacito (Video Oficial)") == "Despacito"
    assert clean_expected_music_video_title("Hotel California (Live) [Official Video]") == "Hotel California (Live)"
    assert clean_expected_music_video_title("Layla (Acoustic)") == "Layla (Acoustic)"
    assert clean_expected_music_video_title("Blinding Lights (Remix)") == "Blinding Lights (Remix)"
    assert clean_expected_music_video_title("Bohemian Rhapsody (Remastered)") == "Bohemian Rhapsody (Remastered)"
    assert clean_expected_music_video_title("Dreams (Radio Edit)") == "Dreams (Radio Edit)"
    assert clean_expected_music_video_title("Bad Guy (Deluxe)") == "Bad Guy (Deluxe)"
    assert clean_expected_music_video_title("Shape of You - Official Music Video") == "Shape of You"
    assert clean_expected_music_video_title("Evidências | Clipe Oficial") == "Evidências"


def test_playlist_audio_matcher_accepts_thinking_out_loud_atv_with_omv_duration_delta() -> None:
    for raw_title in ("Thinking Out Loud", "Thinking Out Loud (Official Music Video)"):
        expected = ExpectedAlbumTrack(
            title=raw_title,
            artists=("Ed Sheeran",),
            expected_duration_ms=297_000,  # 4:57 OMV
        )
        atv_official = AlbumTrackCandidate(
            video_id="AtvEdTol001",
            title="Thinking Out Loud",
            artists=("Ed Sheeran",),
            video_type="MUSIC_VIDEO_TYPE_ATV",
            album_id="MPREb_ed_x_album",
            album_title="x (Deluxe Edition)",
            duration_ms=281_000,  # 4:41 ATV (16s shorter than OMV)
        )
        omv_self = AlbumTrackCandidate(
            video_id="lp-EO5I60KA",
            title="Thinking Out Loud (Official Music Video)",
            artists=("Ed Sheeran",),
            video_type="MUSIC_VIDEO_TYPE_OMV",
            duration_ms=297_000,
        )
        picked = select_best_playlist_audio_candidate(expected, [omv_self, atv_official], source_is_omv=True)
        assert picked is not None
        cand, res = picked
        assert cand.video_id == "AtvEdTol001"
        assert res.accepted is True
        assert res.score >= MIN_PLAYLIST_ACCEPT_SCORE


def test_playlist_audio_matcher_rejects_non_atv_negative_editions_mismatches_and_gross_duration() -> None:
    expected = ExpectedAlbumTrack(
        title="Thinking Out Loud (Official Music Video)",
        artists=("Ed Sheeran",),
        expected_duration_ms=297_000,
    )

    # Non-ATV types rejected
    for vtype in ("MUSIC_VIDEO_TYPE_OMV", "MUSIC_VIDEO_TYPE_UGC", "MUSIC_VIDEO_TYPE_SHORT", "MUSIC_VIDEO_TYPE_LIVE", None):
        cand = AlbumTrackCandidate(
            video_id="BadType0001",
            title="Thinking Out Loud",
            artists=("Ed Sheeran",),
            video_type=vtype,
            album_id="MPREb_ed_x",
            duration_ms=281_000,
        )
        res = score_playlist_audio_candidate(expected, cand, source_is_omv=True)
        assert res.accepted is False

    # Negative edition/variant terms rejected when not expected
    for bad_title, term in (
        ("Thinking Out Loud (Live)", "live"),
        ("Thinking Out Loud (Remix)", "remix"),
        ("Thinking Out Loud (Cover)", "cover"),
        ("Thinking Out Loud (Karaoke)", "karaoke"),
        ("Thinking Out Loud (Sped Up)", "sped up"),
        ("Thinking Out Loud (Acoustic)", "acoustic"),
        ("Thinking Out Loud (Unplugged)", "unplugged"),
        ("Thinking Out Loud (Parody)", "parody"),
        ("Thinking Out Loud (Nightcore)", "nightcore"),
        ("Thinking Out Loud (Demo)", "demo"),
        ("Thinking Out Loud (Official Music Video)", "official music video"),
    ):
        cand = AlbumTrackCandidate(
            video_id="BadTerm0001",
            title=bad_title,
            artists=("Ed Sheeran",),
            video_type="MUSIC_VIDEO_TYPE_ATV",
            album_id="MPREb_ed_x",
            duration_ms=281_000,
        )
        res = score_playlist_audio_candidate(expected, cand, source_is_omv=True)
        assert res.accepted is False
        assert res.reject_reason == f"negative_term:{term}"

    # Artist mismatch & empty artist rejected
    for bad_artists in ((), ("Adele",)):
        cand = AlbumTrackCandidate(
            video_id="BadArt00001",
            title="Thinking Out Loud",
            artists=bad_artists,
            video_type="MUSIC_VIDEO_TYPE_ATV",
            album_id="MPREb_ed_x",
            duration_ms=281_000,
        )
        res = score_playlist_audio_candidate(expected, cand, source_is_omv=True)
        assert res.accepted is False
        assert res.reject_reason == "artist_mismatch"

    # Empty expected artists rejected
    res_no_exp_artist = score_playlist_audio_candidate(
        ExpectedAlbumTrack(title="Thinking Out Loud", artists=(), expected_duration_ms=297_000),
        AlbumTrackCandidate(
            video_id="AtvEdTol001",
            title="Thinking Out Loud",
            artists=("Ed Sheeran",),
            video_type="MUSIC_VIDEO_TYPE_ATV",
            album_id="MPREb_ed_x",
            duration_ms=281_000,
        ),
        source_is_omv=True,
    )
    assert res_no_exp_artist.accepted is False
    assert res_no_exp_artist.reject_reason == "artist_mismatch"

    # Title mismatch rejected
    res_bad_title = score_playlist_audio_candidate(
        expected,
        AlbumTrackCandidate(
            video_id="BadTit00001",
            title="Photograph",
            artists=("Ed Sheeran",),
            video_type="MUSIC_VIDEO_TYPE_ATV",
            album_id="MPREb_ed_x",
            duration_ms=281_000,
        ),
        source_is_omv=True,
    )
    assert res_bad_title.accepted is False
    assert res_bad_title.reject_reason == "title_mismatch"

    # Gross duration mismatch rejected for OMV (ratio < 0.55 or > 1.65)
    for bad_dur in (120_000, 520_000):
        res_bad_dur = score_playlist_audio_candidate(
            expected,
            AlbumTrackCandidate(
                video_id="BadDur00001",
                title="Thinking Out Loud",
                artists=("Ed Sheeran",),
                video_type="MUSIC_VIDEO_TYPE_ATV",
                album_id="MPREb_ed_x",
                duration_ms=bad_dur,
            ),
            source_is_omv=True,
        )
        assert res_bad_dur.accepted is False
        assert res_bad_dur.reject_reason == "duration_mismatch"


def test_playlist_audio_matcher_preserves_explicit_live_and_acoustic_editions() -> None:
    exp_live = ExpectedAlbumTrack(
        title="Hotel California (Live) [Official Video]",
        artists=("Eagles",),
        expected_duration_ms=430_000,
    )
    cand_live = AlbumTrackCandidate(
        video_id="AtvLive0001",
        title="Hotel California (Live)",
        artists=("Eagles",),
        video_type="MUSIC_VIDEO_TYPE_ATV",
        album_id="MPREb_eagles_live",
        duration_ms=425_000,
    )
    res_live = score_playlist_audio_candidate(exp_live, cand_live, source_is_omv=True)
    assert res_live.accepted is True
    assert res_live.score >= MIN_PLAYLIST_ACCEPT_SCORE

    exp_acoustic = ExpectedAlbumTrack(
        title="Layla (Acoustic)",
        artists=("Eric Clapton",),
        expected_duration_ms=289_000,
    )
    cand_acoustic = AlbumTrackCandidate(
        video_id="AtvAcou0001",
        title="Layla (Acoustic)",
        artists=("Eric Clapton",),
        video_type="MUSIC_VIDEO_TYPE_ATV",
        album_id="MPREb_clapton_unplugged",
        duration_ms=289_000,
    )
    res_acoustic = score_playlist_audio_candidate(exp_acoustic, cand_acoustic, source_is_omv=True)
    assert res_acoustic.accepted is True
    assert res_acoustic.score >= MIN_PLAYLIST_ACCEPT_SCORE


def test_playlist_audio_matcher_rejects_studio_atv_when_long_title_requires_edition() -> None:
    expected_live = ExpectedAlbumTrack(
        title="I Will Always Love You (From The Bodyguard) (Live) - Official Video",
        artists=("Whitney Houston",),
        expected_duration_ms=273_000,
    )
    studio_atv = AlbumTrackCandidate(
        video_id="AtvStudio01",
        title="I Will Always Love You (From The Bodyguard)",
        artists=("Whitney Houston",),
        video_type="MUSIC_VIDEO_TYPE_ATV",
        album_id="MPREb_bodyguard",
        duration_ms=271_000,
    )
    res = score_playlist_audio_candidate(expected_live, studio_atv, source_is_omv=True)
    assert res.accepted is False
    assert res.reject_reason == "missing_required_edition:live"
