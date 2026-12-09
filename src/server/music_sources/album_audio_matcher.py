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


__all__ = [
    "AlbumTrackCandidate",
    "CandidateScoreResult",
    "ExpectedAlbumTrack",
    "MIN_ACCEPT_SCORE",
    "MIN_ARTIST_SIMILARITY",
    "MIN_TITLE_SIMILARITY",
    "duration_tolerance_ms",
    "normalize_artist",
    "normalize_text",
    "normalize_title_base",
    "score_album_track_candidate",
    "select_best_album_track_candidate",
]
