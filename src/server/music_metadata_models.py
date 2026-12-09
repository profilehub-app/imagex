"""Canonical metadata models for Music Library Lab (Stage S1).

Separates audio recordings, album release editions, release track positions,
and validated front cover art so playlist order or track collaborations never
corrupt album-level metadata.
"""
from __future__ import annotations

import re
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

ISRC_PATTERN = re.compile(r"^[A-Z]{2}[A-Z0-9]{3}\d{7}$")
RELEASE_DATE_PATTERN = re.compile(r"^\d{4}(?:-\d{2}(?:-\d{2})?)?$")

RecordingType = Literal[
    "studio",
    "original_demo",
    "remix",
    "remaster",
    "live",
    "acoustic",
    "duet",
    "unknown",
]
VerificationStatus = Literal["verified", "ambiguous", "unmatched", "manual"]

_NOISE_SUFFIX_RE = re.compile(
    r"\s*[\(\[]\s*(?:official\s+(?:audio|video|music\s+video|lyric\s+video|visualizer)|"
    r"audio|lyrics?|visualizer|hd|4k|hq)\s*[\)\]]\s*$",
    re.IGNORECASE,
)

_VERSION_PATTERNS: tuple[tuple[re.Pattern[str], str, RecordingType], ...] = (
    (re.compile(r"\s*[\(\[]\s*(original\s+(?:version|demo))\s*[\)\]]\s*$", re.IGNORECASE), "Original Version", "original_demo"),
    (re.compile(r"\s*[\(\[]\s*((?:19|20)\d{2}\s+version)\s*[\)\]]\s*$", re.IGNORECASE), "", "studio"),
    (re.compile(r"\s*[\(\[]\s*([^)\]]*\bremix\b[^)\]]*)\s*[\)\]]\s*$", re.IGNORECASE), "", "remix"),
    (re.compile(r"\s*[\(\[]\s*([^)\]]*\bremaster(?:ed)?\b[^)\]]*)\s*[\)\]]\s*$", re.IGNORECASE), "", "remaster"),
    (re.compile(r"\s*[\(\[]\s*([^)\]]*\blive\b[^)\]]*)\s*[\)\]]\s*$", re.IGNORECASE), "", "live"),
    (re.compile(r"\s*[\(\[]\s*([^)\]]*\bacoustic\b[^)\]]*)\s*[\)\]]\s*$", re.IGNORECASE), "", "acoustic"),
    (re.compile(r"\s*[\(\[]\s*(duet(?:\s+version)?)\s*[\)\]]\s*$", re.IGNORECASE), "Duet", "duet"),
)

_FEAT_SPLIT_RE = re.compile(r"\s+(?:feat\.?|ft\.?|featuring)\s+", re.IGNORECASE)
_FEAT_PAREN_RE = re.compile(r"\s*[\(\[]\s*(?:feat\.?|ft\.?|featuring)\s+([^)\]]+)\s*[\)\]]", re.IGNORECASE)


def normalize_isrc(value: str | None) -> str | None:
    if value is None:
        return None
    cleaned = value.strip().upper().replace("-", "")
    if not cleaned:
        return None
    if not ISRC_PATTERN.fullmatch(cleaned):
        raise ValueError("ISRC must match ^[A-Z]{2}[A-Z0-9]{3}\\d{7}$")
    return cleaned


def parse_title_and_version(raw_title: str) -> tuple[str, str | None, RecordingType]:
    """Strip video noise suffixes and extract explicit version tag + recording type."""
    title = " ".join((raw_title or "").strip().split())
    if not title:
        return "Untitled", None, "unknown"

    # Strip trailing video noise like (Official Audio), [HD]
    prev = None
    while prev != title:
        prev = title
        title = _NOISE_SUFFIX_RE.sub("", title).strip()

    # Strip inline (feat. ...) from title if present; credits belong in featuring_artists
    title_no_feat = _FEAT_PAREN_RE.sub("", title).strip()
    if title_no_feat:
        title = title_no_feat

    for pattern, canonical_label, rec_type in _VERSION_PATTERNS:
        match = pattern.search(title)
        if match:
            base = title[: match.start()].strip(" -")
            extracted = canonical_label or " ".join(match.group(1).strip().split())
            return (base or title), extracted, rec_type

    return title, None, "studio"


def split_track_artists(
    artist_credit: str,
    title_hint: str = "",
) -> tuple[list[str], list[str]]:
    """Separate main track artists from featuring artists without splitting band names blindly."""
    credit = " ".join((artist_credit or "").strip().split())
    featuring: list[str] = []

    if title_hint:
        for match in _FEAT_PAREN_RE.finditer(title_hint):
            raw_feat = match.group(1).strip()
            if raw_feat and raw_feat not in featuring:
                featuring.append(raw_feat)

    if not credit:
        return ([], featuring)

    parts = _FEAT_SPLIT_RE.split(credit, maxsplit=1)
    main_part = parts[0].strip()
    if len(parts) == 2:
        extra = parts[1].strip()
        if extra and extra not in featuring:
            featuring.append(extra)

    main_artists = [main_part] if main_part else []
    return main_artists, featuring


def format_artist_credit(track_artists: list[str], featuring_artists: list[str]) -> str:
    """Format track-level artist string with feat. strictly when featuring_artists is non-empty."""
    main = ", ".join(a.strip() for a in track_artists if a and a.strip())
    feat = ", ".join(a.strip() for a in featuring_artists if a and a.strip())
    if main and feat:
        return f"{main} feat. {feat}"
    return main or feat


class MusicSourceRef(BaseModel):
    model_config = ConfigDict(extra="forbid")

    provider: str = Field(min_length=1, max_length=64)
    external_id: str | None = Field(default=None, max_length=256)
    source_url: str | None = Field(default=None, max_length=2048)


class MusicCoverArt(BaseModel):
    model_config = ConfigDict(extra="forbid")

    cover_id: str = Field(min_length=1, max_length=128)
    source: Literal["embedded", "cover_art_archive", "itunes_fallback", "manual_upload", "manual_url"]
    mime_type: Literal["image/jpeg", "image/png"]
    width: int = Field(ge=300, le=4096)
    height: int = Field(ge=300, le=4096)
    byte_size: int = Field(ge=1, le=1_572_864)
    sha256: str = Field(pattern=r"^[a-f0-9]{64}$")
    source_url: str | None = Field(default=None, max_length=2048)
    approved_manual_crop: bool = False


class MusicRecording(BaseModel):
    model_config = ConfigDict(extra="forbid")

    recording_id: str = Field(min_length=1, max_length=128)
    track_id: str | None = Field(default=None, pattern=r"^[a-f0-9]{32}$")
    title: str = Field(min_length=1, max_length=300)
    version_tag: str | None = Field(default=None, max_length=120)
    recording_type: RecordingType = "unknown"
    track_artists: list[str] = Field(default_factory=list, max_length=32)
    featuring_artists: list[str] = Field(default_factory=list, max_length=32)
    duration_ms: int | None = Field(default=None, ge=1, le=86_400_000)
    recording_year: int | None = Field(default=None, ge=1850, le=2100)
    isrc: str | None = None
    source_ref: MusicSourceRef | None = None
    manual_override_fields: list[str] = Field(default_factory=list, max_length=32)

    @field_validator("isrc", mode="before")
    @classmethod
    def _validate_isrc(cls, value: object) -> str | None:
        if value is None:
            return None
        if not isinstance(value, str):
            raise ValueError("ISRC must be a string")
        return normalize_isrc(value)


class MusicReleaseTrack(BaseModel):
    model_config = ConfigDict(extra="forbid")

    release_id: str = Field(min_length=1, max_length=128)
    recording_id: str = Field(min_length=1, max_length=128)
    disc_number: int = Field(default=1, ge=1, le=999)
    track_number: int = Field(ge=1, le=9999)
    recording: MusicRecording | None = None


class MusicReleaseEdition(BaseModel):
    model_config = ConfigDict(extra="forbid")

    release_id: str = Field(min_length=1, max_length=128)
    album_title: str = Field(min_length=1, max_length=300)
    edition_label: str | None = Field(default=None, max_length=120)
    album_artist: str = Field(min_length=1, max_length=300)
    release_year: int | None = Field(default=None, ge=1850, le=2100)
    release_date: str | None = None
    total_tracks: int | None = Field(default=None, ge=1, le=9999)
    total_discs: int = Field(default=1, ge=1, le=999)
    cover_art: MusicCoverArt | None = None
    match_confidence: float = Field(default=0.0, ge=0.0, le=1.0)
    verification_status: VerificationStatus = "unmatched"
    manual_override_fields: list[str] = Field(default_factory=list, max_length=32)
    tracks: list[MusicReleaseTrack] = Field(default_factory=list, max_length=2000)

    @field_validator("release_date", mode="before")
    @classmethod
    def _validate_release_date(cls, value: object) -> str | None:
        if value is None or value == "":
            return None
        if not isinstance(value, str) or not RELEASE_DATE_PATTERN.fullmatch(value.strip()):
            raise ValueError("release_date must be YYYY, YYYY-MM, or YYYY-MM-DD")
        return value.strip()


class SharedCatalogAlbumInput(MusicReleaseEdition):
    """Input payload for PUT /metadata/library-albums supporting validated catalog cover persistence."""

    cover_source_url: str | None = Field(default=None, max_length=2048)
    cover_data_url: str | None = Field(default=None, max_length=12_000_000)


class ObservedTrackInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    title: str = Field(min_length=1, max_length=300)
    version_tag: str | None = Field(default=None, max_length=120)
    duration_ms: int | None = Field(default=None, ge=1, le=86_400_000)
    track_number: int | None = Field(default=None, ge=1, le=9999)


class EditionSearchInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    album_title: str = Field(min_length=1, max_length=300)
    album_artist: str = Field(min_length=1, max_length=300)
    track_count: int | None = Field(default=None, ge=1, le=9999)
    observed_tracks: list[ObservedTrackInput] = Field(default_factory=list, max_length=200)
    limit: int = Field(default=5, ge=1, le=5)


class ReleasePatchInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    album_title: str | None = Field(default=None, min_length=1, max_length=300)
    edition_label: str | None = Field(default=None, max_length=120)
    album_artist: str | None = Field(default=None, min_length=1, max_length=300)
    release_year: int | None = Field(default=None, ge=1850, le=2100)
    release_date: str | None = None
    total_tracks: int | None = Field(default=None, ge=1, le=9999)
    total_discs: int | None = Field(default=None, ge=1, le=999)
    apply_candidate: MusicReleaseEdition | None = None

    @field_validator("release_date", mode="before")
    @classmethod
    def _validate_release_date(cls, value: object) -> str | None:
        if value is None or value == "":
            return None
        if not isinstance(value, str) or not RELEASE_DATE_PATTERN.fullmatch(value.strip()):
            raise ValueError("release_date must be YYYY, YYYY-MM, or YYYY-MM-DD")
        return value.strip()


class TrackMetadataPatchInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    title: str | None = Field(default=None, min_length=1, max_length=300)
    version_tag: str | None = Field(default=None, max_length=120)
    recording_type: RecordingType | None = None
    track_artists: list[str] | None = Field(default=None, max_length=32)
    featuring_artists: list[str] | None = Field(default=None, max_length=32)
    duration_ms: int | None = Field(default=None, ge=1, le=86_400_000)
    recording_year: int | None = Field(default=None, ge=1850, le=2100)
    isrc: str | None = None
    release_id: str | None = Field(default=None, min_length=1, max_length=128)
    disc_number: int | None = Field(default=None, ge=1, le=999)
    track_number: int | None = Field(default=None, ge=1, le=9999)

    @field_validator("isrc", mode="before")
    @classmethod
    def _validate_isrc(cls, value: object) -> str | None:
        if value is None:
            return None
        if not isinstance(value, str):
            raise ValueError("ISRC must be a string")
        return normalize_isrc(value)


class RecordingSourcePatchInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    source_ref: MusicSourceRef | None = None
    duration_ms: int | None = Field(default=None, ge=1, le=86_400_000)
    release_id: str | None = Field(default=None, min_length=1, max_length=128)


class CoverUrlInput(BaseModel):
    model_config = ConfigDict(extra="forbid")

    url: str = Field(min_length=8, max_length=2048)
    allow_manual_crop: bool = False
