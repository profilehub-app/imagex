"""Deterministic album audio candidate matcher and scorer.

Validates whether an InnerTube track candidate is a faithful official album
audio track (MUSIC_VIDEO_TYPE_ATV) rather than an official music video (OMV),
radio edit, cover, karaoke, live recording, remix, or UGC upload.
"""
from __future__ import annotations

from dataclasses import dataclass
from difflib import SequenceMatcher
import re
from typing import Sequence
import unicodedata

MIN_ARTIST_SIMILARITY = 0.85
MIN_TITLE_SIMILARITY = 0.88
MIN_ACCEPT_SCORE = 70
MIN_PLAYLIST_ACCEPT_SCORE = 75

_NEGATIVE_VIDEO_TYPES = frozenset({
    "MUSIC_VIDEO_TYPE_OMV",
    "MUSIC_VIDEO_TYPE_UGC",
    "MUSIC_VIDEO_TYPE_SHORT",
    "MUSIC_VIDEO_TYPE_LIVE",
})

_NEGATIVE_TITLE_TERMS: tuple[str, ...] = (
    "official music video",
    "music video",
    "short film",
    "karaoke",
    "cover",
    "tribute",
    "sped up",
    "slowed",
    "reverb",
    "8d",
    "reaction",
    "radio edit",
    "single edit",
    "short version",
    "live",
    "remix",
    "instrumental",
)

_NEGATIVE_TERM_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = tuple(
    (term, re.compile(rf"(?<!\w){re.escape(term)}(?!\w)"))
    for term in _NEGATIVE_TITLE_TERMS
)

_PLAYLIST_EXTRA_NEGATIVE_TERMS: tuple[str, ...] = (
    "acoustic",
    "unplugged",
    "parody",
    "nightcore",
    "demo",
)

_PLAYLIST_NEGATIVE_TERM_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = _NEGATIVE_TERM_PATTERNS + tuple(
    (term, re.compile(rf"(?<!\w){re.escape(term)}(?!\w)"))
    for term in _PLAYLIST_EXTRA_NEGATIVE_TERMS
)

_PLAYLIST_REQUIRED_EDITION_TERMS: tuple[str, ...] = (
    "live",
    "remix",
    "acoustic",
    "unplugged",
    "instrumental",
    "radio edit",
)

_PLAYLIST_REQUIRED_EDITION_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = tuple(
    (term, re.compile(rf"(?<!\w){re.escape(term)}(?!\w)"))
    for term in _PLAYLIST_REQUIRED_EDITION_TERMS
)

_TOPIC_SUFFIX_RE = re.compile(r"\s*-\s*topic\s*$", re.IGNORECASE)
_FEAT_PAREN_RE = re.compile(
    r"\s*[\(\[]\s*(?:feat\.?|ft\.?|featuring)\s+[^)\]]+[\)\]]",
    re.IGNORECASE,
)
_FEAT_INLINE_RE = re.compile(
    r"\s+(?:feat\.?|ft\.?|featuring)\s+.*$",
    re.IGNORECASE,
)
_OFFICIAL_AUDIO_NOISE_RE = re.compile(
    r"\s*[\(\[]\s*(?:official\s+audio|audio\s+only|audio|album\s+version)\s*[\)\]]\s*$",
    re.IGNORECASE,
)
_OFFICIAL_VIDEO_WRAPPER_RE = re.compile(
    r"\s*[\(\[]\s*(?:"
    r"official\s+(?:(?:hd|4k|uhd)\s+)?(?:music\s+)?video"
    r"|official\s+music\s+(?:hd|4k|uhd)\s+video"
    r"|music\s+video"
    r"|v[ií]deo\s+oficial"
    r"|clipe\s+oficial"
    r"|videoclipe\s+oficial"
    r")\s*[\)\]]",
    re.IGNORECASE,
)
_OFFICIAL_VIDEO_SUFFIX_RE = re.compile(
    r"\s*[-–—|]\s*(?:"
    r"official\s+(?:(?:hd|4k|uhd)\s+)?(?:music\s+)?video"
    r"|official\s+music\s+(?:hd|4k|uhd)\s+video"
    r"|music\s+video"
    r"|v[ií]deo\s+oficial"
    r"|clipe\s+oficial"
    r"|videoclipe\s+oficial"
    r")\s*$",
    re.IGNORECASE,
)
_NON_ALNUM_RE = re.compile(r"[^a-z0-9]+")


def _strip_accents_lower(text: str) -> str:
    nfkd = unicodedata.normalize("NFKD", text or "")
    no_marks = "".join(c for c in nfkd if unicodedata.category(c) != "Mn")
    return no_marks.lower()


def normalize_text(text: str) -> str:
    """Normalize text via NFKD (without combining marks), lowercase, collapsed alnum spaces."""
    folded = _strip_accents_lower(text)
    return _NON_ALNUM_RE.sub(" ", folded).strip()


def normalize_artist(name: str) -> str:
    """Normalize an artist credit, stripping ' - Topic' and trailing 'feat. ...'."""
    folded = _strip_accents_lower(name)
    folded = _TOPIC_SUFFIX_RE.sub("", folded)
    folded = _FEAT_PAREN_RE.sub("", folded)
    folded = _FEAT_INLINE_RE.sub("", folded)
    return _NON_ALNUM_RE.sub(" ", folded).strip()


def normalize_title_base(title: str) -> str:
    """Normalize a track title to its base form, stripping (feat. ...), ft. ..., and audio tags."""
    folded = _strip_accents_lower(title)
    prev = None
    while prev != folded:
        prev = folded
        folded = _OFFICIAL_AUDIO_NOISE_RE.sub("", folded).strip()
        folded = _FEAT_PAREN_RE.sub("", folded).strip()
    folded = _FEAT_INLINE_RE.sub("", folded).strip()
    return _NON_ALNUM_RE.sub(" ", folded).strip()


def clean_expected_music_video_title(title: str) -> str:
    """Strip official video wrapper suffixes from an expected OMV title while preserving musical editions."""
    raw = (title or "").strip()
    if not raw:
        return ""
    # A resolution label is decoration only when attached to an explicit video wrapper.
    cleaned = _OFFICIAL_VIDEO_WRAPPER_RE.sub(
        "", re.sub(r"\s+(?:HD|UHD|4K)$", "", raw, flags=re.I) if _OFFICIAL_VIDEO_WRAPPER_RE.search(raw) else raw
    ).strip()
    cleaned = _OFFICIAL_VIDEO_SUFFIX_RE.sub("", cleaned).strip()
    cleaned = re.sub(r"\s{2,}", " ", cleaned).strip()
    return cleaned or raw


def duration_tolerance_ms(expected_ms: int) -> int:
    """Return allowed duration delta in ms: max(5000, int(expected_ms * 0.03))."""
    return max(5000, int(expected_ms * 0.03))


def _similarity(a: str, b: str) -> float:
    if not a or not b:
        return 0.0
    if a == b:
        return 1.0
    return SequenceMatcher(None, a, b).ratio()


def _best_artist_similarity(expected_artists: Sequence[str], candidate_artists: Sequence[str]) -> float:
    exp_norm = [n for raw in expected_artists if (n := normalize_artist(raw))]
    cand_norm = [n for raw in candidate_artists if (n := normalize_artist(raw))]
    if not exp_norm:
        return 1.0
    if not cand_norm:
        return 0.0

    best = 0.0
    # Compare primary artists directly and pairwise across credited artists
    for ea in exp_norm:
        for ca in cand_norm:
            sim = _similarity(ea, ca)
            if sim > best:
                best = sim
    joined_sim = _similarity(" ".join(exp_norm), " ".join(cand_norm))
    return max(best, joined_sim)


@dataclass(frozen=True)
class ExpectedAlbumTrack:
    title: str
    artists: tuple[str, ...] = ()
    album_id: str | None = None
    album_title: str | None = None
    expected_duration_ms: int | None = None
    edition_label: str | None = None
    version_tag: str | None = None
    source_id: str | None = None
    source_type: str | None = None
    primary_artist_id: str | None = None
    isrc: str | None = None
    explicit: bool | None = None
    video_duration_ms: int | None = None


@dataclass(frozen=True)
class AlbumTrackCandidate:
    video_id: str
    title: str
    artists: tuple[str, ...] = ()
    video_type: str | None = None
    album_id: str | None = None
    album_title: str | None = None
    duration_ms: int | None = None
    version_tag: str | None = None
    from_counterpart: bool = False
    counterpart_of: str | None = None
    listed_in_edition: str | None = None
    primary_artist_id: str | None = None
    isrc: str | None = None
    explicit: bool | None = None


@dataclass(frozen=True)
class AudioDecision:
    status: str
    candidate: AlbumTrackCandidate | None
    reason: str | None
    rejected: tuple[tuple[str, str], ...]


def _identity_text(value: str) -> str:
    # Retain non-Latin scripts. Empty ASCII transliterations cannot prove equality.
    return " ".join(re.findall(r"[^\W_]+", _strip_accents_lower(value), flags=re.UNICODE))


def _recording_title(title: str) -> str:
    return _identity_text(_OFFICIAL_AUDIO_NOISE_RE.sub("", clean_expected_music_video_title(title)))


def official_track_title(title: str, artists: tuple[str, ...]) -> str:
    """Remove a redundant artist prefix only when it matches the credited artist."""
    clean = clean_expected_music_video_title(title)
    parts = re.split(r"\s+[-–—]\s+", clean, maxsplit=1)
    if len(parts) == 2 and artists and parts[1] and _identity_text(parts[0]) == _identity_text(artists[0]):
        return parts[1]
    return clean


def matches_catalog_title(expected: ExpectedAlbumTrack, candidate_title: str) -> bool:
    """Compare musical titles without discarding arbitrary parenthesized versions."""
    if expected.source_type != "MUSIC_VIDEO_TYPE_OMV":
        title = _recording_title(expected.title)
        return bool(title and title == _recording_title(candidate_title))
    clean = official_track_title(expected.title, expected.artists)
    title = _recording_title(clean)
    if not title:
        return False
    if title == _recording_title(candidate_title):
        return True
    # The provider sometimes annotates the audio title with the film it comes from.
    # Only this exact attribution is optional. Keep any mix, remaster or edit suffix.
    film = re.fullmatch(r'(.+?)\s+\(From\s+"[^"]+"\s+Soundtrack\)', candidate_title, re.I)
    if film and title == _recording_title(film[1]):
        return True
    # A joint video credit can be represented by an explicit featured credit on the audio.
    duet = re.fullmatch(r"(.+?)\s+(?:and|&)\s+(.+?)\s+[-–—]\s+(.+)", clean, re.I)
    feat = re.fullmatch(r"(.+?)\s+\((?:feat\.?|ft\.?|featuring)\s+([^)]+)\)", candidate_title, re.I)
    return bool(duet and feat and expected.artists and
                _identity_text(duet[1]) == _identity_text(expected.artists[0]) and
                _identity_text(duet[2]) == _identity_text(feat[2]) and
                _recording_title(duet[3]) == _recording_title(feat[1]))


def _reject_catalog_audio(expected: ExpectedAlbumTrack, item: AlbumTrackCandidate) -> str | None:
    if item.video_type != "MUSIC_VIDEO_TYPE_ATV" or not item.video_id:
        return "unconfirmed_audio_type"
    direct = expected.source_id == item.video_id
    if direct and expected.source_type not in (None, "MUSIC_VIDEO_TYPE_ATV"):
        return "video_source"
    paired = expected.source_id and item.counterpart_of == expected.source_id and item.from_counterpart
    listed = expected.album_id and item.listed_in_edition == expected.album_id
    if not (direct or paired or listed):
        return "missing_recording_link"
    if expected.album_id and expected.album_id != item.album_id:
        return "missing_edition_proof"
    if expected.isrc and item.isrc and expected.isrc.upper() != item.isrc.upper():
        return "wrong_isrc"
    if expected.explicit is not None and item.explicit is not None and item.explicit != expected.explicit:
        return "explicit_mismatch"
    if not expected.artists or not item.artists:
        return "missing_credit"
    if expected.primary_artist_id and item.primary_artist_id:
        if expected.primary_artist_id != item.primary_artist_id:
            return "wrong_artist"
    else:
        names = [_identity_text(_TOPIC_SUFFIX_RE.sub("", name)) for name in (expected.artists[0], item.artists[0])]
        if not names[0] or names[0] != names[1]:
            return "wrong_artist"
    if expected.artists[1:] and not {_identity_text(x) for x in expected.artists[1:]}.issubset(
            {_identity_text(x) for x in item.artists[1:]}):
        return "missing_guest_credit"
    if not matches_catalog_title(expected, item.title):
        return "wrong_title_or_version"
    if _identity_text(expected.version_tag or "") != _identity_text(item.version_tag or ""):
        return "wrong_version"
    duration = expected.expected_duration_ms
    if duration and item.duration_ms and abs(duration - item.duration_ms) > duration_tolerance_ms(duration):
        return "duration_mismatch"
    return None


def decide_catalog_audio(expected: ExpectedAlbumTrack, candidates: Sequence[AlbumTrackCandidate],
                         evidence_complete: bool = True) -> AudioDecision:
    rejected = []
    groups: dict[tuple[str, str | None, str | None], list[AlbumTrackCandidate]] = {}
    for item in candidates:
        reason = _reject_catalog_audio(expected, item)
        if reason:
            rejected.append((item.video_id, reason))
            continue
        identity = "isrc:" + item.isrc.upper() if item.isrc else "id:" + item.video_id
        groups.setdefault((identity, item.album_id, item.version_tag), []).append(item)
    if not evidence_complete:
        return AudioDecision("retryable_error", None, "incomplete_evidence", tuple(rejected))
    if len(groups) != 1:
        reason = "ambiguous_pair" if groups else (rejected[0][1] if rejected else "no_album_audio")
        return AudioDecision("unavailable", None, reason, tuple(rejected))
    best = min(next(iter(groups.values())), key=lambda c: (
        c.video_id != expected.source_id, not c.from_counterpart, c.video_id))
    return AudioDecision("verified", best, None, tuple(rejected))


@dataclass(frozen=True)
class CandidateScoreResult:
    accepted: bool
    score: int
    reject_reason: str | None = None
    title_similarity: float = 0.0
    artist_similarity: float = 0.0
    breakdown: tuple[str, ...] = ()


def score_album_track_candidate(
    expected: ExpectedAlbumTrack,
    candidate: AlbumTrackCandidate,
) -> CandidateScoreResult:
    """Validate hard rejects and compute deterministic 0-100 score (minimum 70 to accept)."""
    # 1. Hard reject: only official ATV audio tracks are eligible
    vtype = (candidate.video_type or "").strip()
    if vtype != "MUSIC_VIDEO_TYPE_ATV":
        reason = f"rejected_video_type:{vtype}" if vtype in _NEGATIVE_VIDEO_TYPES else "non_atv_video_type"
        return CandidateScoreResult(accepted=False, score=0, reject_reason=reason)

    # 2. Hard reject: negative video/edition terms in candidate title absent in expected context
    cand_title_full = normalize_text(candidate.title)
    expected_context = " ".join(
        part
        for part in (
            normalize_text(expected.title),
            normalize_text(expected.version_tag or ""),
            normalize_text(expected.edition_label or ""),
            normalize_text(expected.album_title or ""),
        )
        if part
    )
    for term, pattern in _NEGATIVE_TERM_PATTERNS:
        if pattern.search(cand_title_full) and not pattern.search(expected_context):
            return CandidateScoreResult(
                accepted=False,
                score=0,
                reject_reason=f"negative_term:{term}",
            )

    # 3. Hard reject: artist similarity < 0.85
    artist_sim = _best_artist_similarity(expected.artists, candidate.artists)
    if artist_sim < MIN_ARTIST_SIMILARITY:
        return CandidateScoreResult(
            accepted=False,
            score=0,
            reject_reason="artist_mismatch",
            artist_similarity=artist_sim,
        )

    # 4. Hard reject: base title similarity < 0.88
    exp_title_base = normalize_title_base(expected.title)
    cand_title_base = normalize_title_base(candidate.title)
    title_sim = _similarity(exp_title_base, cand_title_base)
    if title_sim < MIN_TITLE_SIMILARITY:
        return CandidateScoreResult(
            accepted=False,
            score=0,
            reject_reason="title_mismatch",
            title_similarity=title_sim,
            artist_similarity=artist_sim,
        )

    # 5. Hard reject: duration outside tolerance when expected_duration_ms is reliable
    dur_delta: int | None = None
    tol_ms: int | None = None
    if (
        expected.expected_duration_ms is not None
        and expected.expected_duration_ms > 0
        and candidate.duration_ms is not None
        and candidate.duration_ms > 0
    ):
        tol_ms = duration_tolerance_ms(expected.expected_duration_ms)
        dur_delta = abs(candidate.duration_ms - expected.expected_duration_ms)
        if dur_delta > tol_ms:
            return CandidateScoreResult(
                accepted=False,
                score=0,
                reject_reason="duration_mismatch",
                title_similarity=title_sim,
                artist_similarity=artist_sim,
            )

    # 6. Deterministic scoring (0-100, minimum 70)
    score = 0
    breakdown: list[str] = []

    exp_alb_id = (expected.album_id or "").strip()
    cand_alb_id = (candidate.album_id or "").strip()
    if exp_alb_id and cand_alb_id and exp_alb_id == cand_alb_id:
        score += 45
        breakdown.append("album_id:+45")

    exp_alb_title = normalize_text(expected.album_title or "")
    cand_alb_title = normalize_text(candidate.album_title or "")
    if exp_alb_title and cand_alb_title and exp_alb_title == cand_alb_title:
        score += 30
        breakdown.append("album_title:+30")

    if candidate.from_counterpart:
        score += 15
        breakdown.append("from_counterpart:+15")
        if (
            expected.expected_duration_ms is None
            and not (exp_alb_id and cand_alb_id and exp_alb_id == cand_alb_id)
            and exp_alb_title
            and cand_alb_title
            and exp_alb_title == cand_alb_title
            and title_sim >= 0.95
            and artist_sim >= 0.90
        ):
            score += 25
            breakdown.append("counterpart_exact_album_title:+25")

    if dur_delta is not None and tol_ms is not None:
        if dur_delta <= 3000:
            score += 25
            breakdown.append("duration_3s:+25")
        elif dur_delta <= tol_ms:
            score += 15
            breakdown.append("duration_tol:+15")

    # Edition / version tag match (+15)
    exp_tag = normalize_text(expected.version_tag or expected.edition_label or "")
    if exp_tag:
        cand_tag_haystack = " ".join(
            part
            for part in (
                normalize_text(candidate.version_tag or ""),
                cand_title_full,
                cand_alb_title,
            )
            if part
        )
        if exp_tag in cand_tag_haystack:
            score += 15
            breakdown.append("edition_or_version:+15")

    final_score = min(100, score)
    accepted = final_score >= MIN_ACCEPT_SCORE
    return CandidateScoreResult(
        accepted=accepted,
        score=final_score,
        reject_reason=None if accepted else "score_below_threshold",
        title_similarity=title_sim,
        artist_similarity=artist_sim,
        breakdown=tuple(breakdown),
    )


def select_best_album_track_candidate(
    expected: ExpectedAlbumTrack,
    candidates: Sequence[AlbumTrackCandidate],
) -> tuple[AlbumTrackCandidate, CandidateScoreResult] | None:
    """Return the highest-scoring accepted candidate, or None if none pass."""
    best: tuple[AlbumTrackCandidate, CandidateScoreResult] | None = None
    for cand in candidates:
        res = score_album_track_candidate(expected, cand)
        if not res.accepted:
            continue
        if best is None or (res.score, res.title_similarity, res.artist_similarity) > (
            best[1].score,
            best[1].title_similarity,
            best[1].artist_similarity,
        ):
            best = (cand, res)
    return best


def score_playlist_audio_candidate(
    expected: ExpectedAlbumTrack,
    candidate: AlbumTrackCandidate,
    *,
    source_is_omv: bool = False,
) -> CandidateScoreResult:
    """Validate hard rejects and compute deterministic 0-100 playlist audio score (min 75)."""
    # 1. Hard reject: only official ATV audio tracks are eligible
    vtype = (candidate.video_type or "").strip()
    if vtype != "MUSIC_VIDEO_TYPE_ATV":
        reason = f"rejected_video_type:{vtype}" if vtype in _NEGATIVE_VIDEO_TYPES else "non_atv_video_type"
        return CandidateScoreResult(accepted=False, score=0, reject_reason=reason)

    # 2. Hard reject: negative video/edition terms in candidate title absent in expected context
    cleaned_expected_title = clean_expected_music_video_title(expected.title)
    cand_title_full = normalize_text(candidate.title)
    expected_context = " ".join(
        part
        for part in (
            normalize_text(cleaned_expected_title),
            normalize_text(expected.version_tag or ""),
            normalize_text(expected.edition_label or ""),
            normalize_text(expected.album_title or ""),
        )
        if part
    )
    for term, pattern in _PLAYLIST_NEGATIVE_TERM_PATTERNS:
        if pattern.search(cand_title_full) and not pattern.search(expected_context):
            return CandidateScoreResult(
                accepted=False,
                score=0,
                reject_reason=f"negative_term:{term}",
            )

    expected_title_norm = normalize_text(cleaned_expected_title)
    cand_edition_context = " ".join(
        part
        for part in (
            cand_title_full,
            normalize_text(candidate.version_tag or ""),
        )
        if part
    )
    for term, pattern in _PLAYLIST_REQUIRED_EDITION_PATTERNS:
        if pattern.search(expected_title_norm) and not pattern.search(cand_edition_context):
            return CandidateScoreResult(
                accepted=False,
                score=0,
                reject_reason=f"missing_required_edition:{term}",
            )

    # 3. Hard reject: missing artist credits or artist similarity < 0.85
    exp_artists_norm = [n for raw in expected.artists if (n := normalize_artist(raw))]
    cand_artists_norm = [n for raw in candidate.artists if (n := normalize_artist(raw))]
    if not exp_artists_norm or not cand_artists_norm:
        return CandidateScoreResult(
            accepted=False,
            score=0,
            reject_reason="artist_mismatch",
            artist_similarity=0.0,
        )
    artist_sim = _best_artist_similarity(expected.artists, candidate.artists)
    if artist_sim < MIN_ARTIST_SIMILARITY:
        return CandidateScoreResult(
            accepted=False,
            score=0,
            reject_reason="artist_mismatch",
            artist_similarity=artist_sim,
        )

    # 4. Hard reject: base title similarity < 0.88
    exp_title_base = normalize_title_base(cleaned_expected_title)
    cand_title_base = normalize_title_base(candidate.title)
    title_sim = _similarity(exp_title_base, cand_title_base)
    if title_sim < MIN_TITLE_SIMILARITY:
        return CandidateScoreResult(
            accepted=False,
            score=0,
            reject_reason="title_mismatch",
            title_similarity=title_sim,
            artist_similarity=artist_sim,
        )

    # 5. Hard reject: duration guard
    dur_delta: int | None = None
    if (
        expected.expected_duration_ms is not None
        and expected.expected_duration_ms > 0
        and candidate.duration_ms is not None
        and candidate.duration_ms > 0
    ):
        dur_delta = abs(candidate.duration_ms - expected.expected_duration_ms)
        if not source_is_omv:
            tol_ms = duration_tolerance_ms(expected.expected_duration_ms)
            if dur_delta > tol_ms:
                return CandidateScoreResult(
                    accepted=False,
                    score=0,
                    reject_reason="duration_mismatch",
                    title_similarity=title_sim,
                    artist_similarity=artist_sim,
                )
        else:
            ratio = candidate.duration_ms / expected.expected_duration_ms
            if ratio < 0.55 or ratio > 1.65:
                return CandidateScoreResult(
                    accepted=False,
                    score=0,
                    reject_reason="duration_mismatch",
                    title_similarity=title_sim,
                    artist_similarity=artist_sim,
                )

    # 6. Deterministic scoring (0-100, minimum 75)
    score = 0
    breakdown: list[str] = []

    if title_sim >= 0.96:
        score += 35
        breakdown.append("title_sim_96:+35")
    elif title_sim >= 0.90:
        score += 25
        breakdown.append("title_sim_90:+25")
    else:
        score += 15
        breakdown.append("title_sim_88:+15")

    if artist_sim >= 0.95:
        score += 35
        breakdown.append("artist_sim_95:+35")
    elif artist_sim >= 0.90:
        score += 25
        breakdown.append("artist_sim_90:+25")
    else:
        score += 15
        breakdown.append("artist_sim_85:+15")

    exp_alb_id = (expected.album_id or "").strip()
    cand_alb_id = (candidate.album_id or "").strip()
    exp_alb_title = normalize_text(expected.album_title or "")
    cand_alb_title = normalize_text(candidate.album_title or "")
    if exp_alb_id and cand_alb_id and exp_alb_id == cand_alb_id:
        score += 25
        breakdown.append("album_id:+25")
    elif exp_alb_title and cand_alb_title and exp_alb_title == cand_alb_title:
        score += 15
        breakdown.append("album_title:+15")
    elif cand_alb_id:
        score += 10
        breakdown.append("has_album_id:+10")

    if dur_delta is not None:
        if dur_delta <= 5000:
            score += 15
            breakdown.append("duration_5s:+15")
        elif source_is_omv and dur_delta <= 25000:
            score += 10
            breakdown.append("duration_omv_25s:+10")
        elif source_is_omv and dur_delta <= 45000:
            score += 5
            breakdown.append("duration_omv_45s:+5")

    exp_tag = normalize_text(expected.version_tag or expected.edition_label or "")
    if exp_tag:
        cand_tag_haystack = " ".join(
            part
            for part in (
                normalize_text(candidate.version_tag or ""),
                cand_title_full,
                cand_alb_title,
            )
            if part
        )
        if exp_tag in cand_tag_haystack:
            score += 10
            breakdown.append("edition_or_version:+10")

    if candidate.from_counterpart:
        score += 15
        breakdown.append("from_counterpart:+15")

    final_score = min(100, score)
    accepted = final_score >= MIN_PLAYLIST_ACCEPT_SCORE
    return CandidateScoreResult(
        accepted=accepted,
        score=final_score,
        reject_reason=None if accepted else "score_below_threshold",
        title_similarity=title_sim,
        artist_similarity=artist_sim,
        breakdown=tuple(breakdown),
    )


def select_best_playlist_audio_candidate(
    expected: ExpectedAlbumTrack,
    candidates: Sequence[AlbumTrackCandidate],
    *,
    source_is_omv: bool = False,
) -> tuple[AlbumTrackCandidate, CandidateScoreResult] | None:
    """Return the highest-scoring accepted playlist audio candidate, or None if none pass."""
    exp_alb_id = (expected.album_id or "").strip()
    exp_alb_title = normalize_text(expected.album_title or "")
    best: tuple[AlbumTrackCandidate, CandidateScoreResult] | None = None
    best_key: tuple[int, int, int, int, float, float] | None = None

    for cand in candidates:
        res = score_playlist_audio_candidate(expected, cand, source_is_omv=source_is_omv)
        if not res.accepted:
            continue
        cand_alb_id = (cand.album_id or "").strip()
        cand_alb_title = normalize_text(cand.album_title or "")
        exact_album_match = int(
            (bool(exp_alb_id) and bool(cand_alb_id) and exp_alb_id == cand_alb_id)
            or (bool(exp_alb_title) and bool(cand_alb_title) and exp_alb_title == cand_alb_title)
        )
        has_album_id = int(bool(cand_alb_id))
        if (
            expected.expected_duration_ms is not None
            and expected.expected_duration_ms > 0
            and cand.duration_ms is not None
            and cand.duration_ms > 0
        ):
            dur_delta_or_large = abs(cand.duration_ms - expected.expected_duration_ms)
        else:
            dur_delta_or_large = 10**9

        key = (
            res.score,
            exact_album_match,
            has_album_id,
            -dur_delta_or_large,
            res.title_similarity,
            res.artist_similarity,
        )
        if best_key is None or key > best_key:
            best = (cand, res)
            best_key = key

    return best


__all__ = [
    "AlbumTrackCandidate",
    "AudioDecision",
    "CandidateScoreResult",
    "ExpectedAlbumTrack",
    "MIN_ACCEPT_SCORE",
    "MIN_ARTIST_SIMILARITY",
    "MIN_PLAYLIST_ACCEPT_SCORE",
    "MIN_TITLE_SIMILARITY",
    "clean_expected_music_video_title",
    "decide_catalog_audio",
    "duration_tolerance_ms",
    "matches_catalog_title",
    "normalize_artist",
    "normalize_text",
    "normalize_title_base",
    "official_track_title",
    "score_album_track_candidate",
    "score_playlist_audio_candidate",
    "select_best_album_track_candidate",
    "select_best_playlist_audio_candidate",
]
