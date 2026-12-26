"""Public Music Catalog v1 contract DTOs (Pydantic v2).

Single snake_case JSON serialization shared with
``frontend-mobile-preview/src/types/musicCatalog.ts``.
Strict isolation from video/Timeline models.
"""
from __future__ import annotations

from datetime import datetime, timezone
import re
from typing import Annotated, Any, Generic, Literal, TypeVar, Union

from pydantic import BaseModel, ConfigDict, Discriminator, Field, PositiveInt, PrivateAttr, SerializerFunctionWrapHandler, Tag, field_validator, model_serializer, model_validator

Filter = Literal["all", "songs", "albums", "artists", "playlists", "podcasts", "episodes"]
Kind = Literal["song", "album", "artist", "playlist", "mood", "podcast", "episode"]
ArtistSection = Literal["top_songs", "albums", "singles_eps", "related_artists"]
Op = Literal[
    "home",
    "explore",
    "mood",
    "collection",
    "search",
    "artist",
    "album",
    "song",
    "playlist",
    "radio",
    "podcast",
    "episode",
]
ArtRole = Literal["cover", "portrait", "banner"]
ReleaseType = Literal["album", "single", "ep"]
Freshness = Literal["fresh", "stale"]
ChartCadence = Literal["intraday", "daily", "weekly"]

_PROVIDER_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_OPAQUE_ID_RE = re.compile(r"^[A-Za-z0-9._~:@!$&'()*+,;=-]{1,256}$")
_SAFE_ART_PREFIX = "/api/music/"

T = TypeVar("T")


def utc_rfc3339_now() -> str:
    """Return current UTC timestamp formatted as RFC 3339 with Z suffix."""
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def validate_provider_id(value: str) -> str:
    val = (value or "").strip()
    if not _PROVIDER_RE.match(val):
        raise ValueError(f"invalid provider id: {value!r}")
    return val


def validate_opaque_id(value: str) -> str:
    val = (value or "").strip()
    if not val or ".." in val or "/" in val or "\\" in val or not _OPAQUE_ID_RE.match(val):
        raise ValueError(f"invalid opaque entity id: {value!r}")
    return val


class _CatalogBaseModel(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)


class Ref(_CatalogBaseModel):
    provider: str
    kind: Kind
    id: str

    @field_validator("provider")
    @classmethod
    def _check_provider(cls, value: str) -> str:
        return validate_provider_id(value)

    @field_validator("id")
    @classmethod
    def _check_id(cls, value: str) -> str:
        return validate_opaque_id(value)

    def key(self) -> tuple[str, str, str]:
        return (self.provider, self.kind, self.id)


class SongRef(Ref):
    kind: Literal["song"] = "song"


class AlbumRef(Ref):
    kind: Literal["album"] = "album"


class ArtistRef(Ref):
    kind: Literal["artist"] = "artist"


class PlaylistRef(Ref):
    kind: Literal["playlist"] = "playlist"


class MoodRef(Ref):
    kind: Literal["mood"] = "mood"


class PodcastRef(Ref):
    kind: Literal["podcast"] = "podcast"


class EpisodeRef(Ref):
    kind: Literal["episode"] = "episode"


class Art(_CatalogBaseModel):
    path: str
    role: ArtRole
    width: PositiveInt
    height: PositiveInt

    @field_validator("path")
    @classmethod
    def _check_path(cls, value: str) -> str:
        val = (value or "").strip()
        if not val.startswith(_SAFE_ART_PREFIX) or ".." in val or "://" in val:
            raise ValueError("Art.path must be a same-origin path under /api/music/")
        return val


class Credit(_CatalogBaseModel):
    name: str
    artist: ArtistRef | None = None

    @field_validator("name")
    @classmethod
    def _check_name(cls, value: str) -> str:
        val = (value or "").strip()
        if not val:
            raise ValueError("Credit.name cannot be empty")
        return val


class Song(_CatalogBaseModel):
    # Internal, transient provider evidence; never accepted from or sent to clients.
    _source_audio_type: str | None = PrivateAttr(default=None)
    ref: SongRef
    title: str
    art: Art | None = None
    artists: list[Credit] = Field(default_factory=list)
    featuring: list[Credit] = Field(default_factory=list)
    version_tag: str | None = None
    album: AlbumRef | None = None
    duration_ms: int | None = None
    explicit: bool | None = None
    chart_rank: PositiveInt | None = None
    media_kind: Literal["audio", "music_video"] = "audio"
    video_id: str | None = None
    video_duration_ms: int | None = None
    available: bool = True
    unavailable_reason: str | None = None
    can_stream: bool = False
    can_save_offline: bool = False
    can_export: bool = False

    @field_validator("title")
    @classmethod
    def _check_title(cls, value: str) -> str:
        val = (value or "").strip()
        if not val:
            raise ValueError("Song.title cannot be empty")
        return val

    @field_validator("duration_ms")
    @classmethod
    def _check_duration(cls, value: int | None) -> int | None:
        if value is not None and value < 0:
            raise ValueError("duration_ms must be >= 0")
        return value

    @model_validator(mode="after")
    def _enforce_availability_invariant(self) -> "Song":
        if not self.available:
            self.can_stream = False
            self.can_save_offline = False
            self.can_export = False
        else:
            self.unavailable_reason = None
        return self

    @model_serializer(mode="wrap")
    def _serialize_song(self, handler: SerializerFunctionWrapHandler) -> Any:
        data = handler(self)
        if isinstance(data, dict):
            if data.get("chart_rank") is None:
                data.pop("chart_rank", None)
            if data.get("media_kind") == "audio":
                data.pop("media_kind", None)
            if data.get("video_id") is None:
                data.pop("video_id", None)
            if data.get("video_duration_ms") is None:
                data.pop("video_duration_ms", None)
        return data


class Album(_CatalogBaseModel):
    ref: AlbumRef
    title: str
    art: Art | None = None
    artists: list[Credit] = Field(default_factory=list)
    release_type: ReleaseType = "album"
    edition_label: str | None = None
    year: int | None = None
    track_count: int | None = None
    explicit: bool | None = None

    @field_validator("title")
    @classmethod
    def _check_title(cls, value: str) -> str:
        val = (value or "").strip()
        if not val:
            raise ValueError("Album.title cannot be empty")
        return val

    @field_validator("track_count")
    @classmethod
    def _check_track_count(cls, value: int | None) -> int | None:
        if value is not None and value < 0:
            raise ValueError("track_count must be >= 0")
        return value


class Artist(_CatalogBaseModel):
    ref: ArtistRef
    title: str
    art: Art | None = None

    @field_validator("title")
    @classmethod
    def _check_title(cls, value: str) -> str:
        val = (value or "").strip()
        if not val:
            raise ValueError("Artist.title cannot be empty")
        return val


class Playlist(_CatalogBaseModel):
    ref: PlaylistRef
    title: str
    art: Art | None = None
    owner_name: str | None = None
    track_count: int | None = None

    @field_validator("title")
    @classmethod
    def _check_title(cls, value: str) -> str:
        val = (value or "").strip()
        if not val:
            raise ValueError("Playlist.title cannot be empty")
        return val

    @field_validator("track_count")
    @classmethod
    def _check_track_count(cls, value: int | None) -> int | None:
        if value is not None and value < 0:
            raise ValueError("track_count must be >= 0")
        return value


class Mood(_CatalogBaseModel):
    ref: MoodRef
    title: str
    art: Art | None = None

    @field_validator("title")
    @classmethod
    def _check_title(cls, value: str) -> str:
        val = (value or "").strip()
        if not val:
            raise ValueError("Mood.title cannot be empty")
        return val


class Podcast(_CatalogBaseModel):
    ref: PodcastRef
    title: str
    art: Art | None = None
    publisher: str | None = None
    description: str | None = None
    category: str | None = None
    language: str | None = None

    @field_validator("title")
    @classmethod
    def _check_title(cls, value: str) -> str:
        val = (value or "").strip()
        if not val:
            raise ValueError("Podcast.title cannot be empty")
        return val


class EpisodeChapter(_CatalogBaseModel):
    start_ms: int
    title: str

    @field_validator("start_ms")
    @classmethod
    def _check_start_ms(cls, value: int) -> int:
        if value < 0:
            raise ValueError("start_ms must be >= 0")
        return value

    @field_validator("title")
    @classmethod
    def _check_title(cls, value: str) -> str:
        val = (value or "").strip()
        if not val:
            raise ValueError("EpisodeChapter.title cannot be empty")
        return val


class Episode(_CatalogBaseModel):
    ref: EpisodeRef
    title: str
    art: Art | None = None
    podcast: PodcastRef
    published_at: str | None = None
    duration_ms: int | None = None
    description: str | None = None
    explicit: bool | None = None
    chapters: list[EpisodeChapter] = Field(default_factory=list)
    can_stream: bool = False
    can_save_offline: bool = False

    @field_validator("title")
    @classmethod
    def _check_title(cls, value: str) -> str:
        val = (value or "").strip()
        if not val:
            raise ValueError("Episode.title cannot be empty")
        return val

    @field_validator("duration_ms")
    @classmethod
    def _check_duration(cls, value: int | None) -> int | None:
        if value is not None and value < 0:
            raise ValueError("duration_ms must be >= 0")
        return value


def _item_kind_discriminator(value: Any) -> str | None:
    if isinstance(value, dict):
        ref = value.get("ref")
        if isinstance(ref, dict):
            kind = ref.get("kind")
            return kind if isinstance(kind, str) else None
        if isinstance(ref, Ref):
            return ref.kind
        return None
    ref = getattr(value, "ref", None)
    kind = getattr(ref, "kind", None)
    return kind if isinstance(kind, str) else None


Item = Annotated[
    Union[
        Annotated[Song, Tag("song")],
        Annotated[Album, Tag("album")],
        Annotated[Artist, Tag("artist")],
        Annotated[Playlist, Tag("playlist")],
        Annotated[Mood, Tag("mood")],
        Annotated[Podcast, Tag("podcast")],
        Annotated[Episode, Tag("episode")],
    ],
    Discriminator(_item_kind_discriminator),
]

SearchItem = Annotated[
    Union[
        Annotated[Song, Tag("song")],
        Annotated[Album, Tag("album")],
        Annotated[Artist, Tag("artist")],
        Annotated[Playlist, Tag("playlist")],
        Annotated[Podcast, Tag("podcast")],
        Annotated[Episode, Tag("episode")],
    ],
    Discriminator(_item_kind_discriminator),
]


class ChartMeta(_CatalogBaseModel):
    source_id: str
    source_label: str
    chart_id: str
    chart_title: str
    market: str
    market_label: str
    cadence: ChartCadence

    @field_validator("source_id", "source_label", "chart_id", "chart_title", "market_label")
    @classmethod
    def _check_non_empty(cls, value: str) -> str:
        val = (value or "").strip()
        if not val:
            raise ValueError("ChartMeta field cannot be empty")
        return val

    @field_validator("market")
    @classmethod
    def _check_market(cls, value: str) -> str:
        val = (value or "").strip().upper()
        if len(val) != 2 or not val.isalpha():
            raise ValueError(f"invalid ChartMeta.market: {value!r}")
        return val


class Page(_CatalogBaseModel, Generic[T]):
    items: list[T] = Field(default_factory=list)
    next_cursor: str | None = None
    chart_meta: ChartMeta | None = None

    @model_serializer(mode="wrap")
    def _serialize_page(self, handler: SerializerFunctionWrapHandler) -> Any:
        data = handler(self)
        if isinstance(data, dict) and data.get("chart_meta") is None:
            data.pop("chart_meta", None)
        return data


class Shelf(_CatalogBaseModel):
    id: str
    title: str
    eyebrow: str | None = None
    items: list[Item] = Field(default_factory=list)
    has_more: bool = False

    @field_validator("id")
    @classmethod
    def _check_id(cls, value: str) -> str:
        return validate_opaque_id(value)

    @field_validator("title")
    @classmethod
    def _check_title(cls, value: str) -> str:
        val = (value or "").strip()
        if not val:
            raise ValueError("Shelf.title cannot be empty")
        return val


Feed = Page[Shelf]
Search = Page[SearchItem]
Radio = Page[Song]


class ArtistDetail(_CatalogBaseModel):
    artist: Artist
    banner: Art | None = None
    top_songs: Page[Song] = Field(default_factory=lambda: Page[Song](items=[], next_cursor=None))
    albums: Page[Album] = Field(default_factory=lambda: Page[Album](items=[], next_cursor=None))
    singles_eps: Page[Album] = Field(default_factory=lambda: Page[Album](items=[], next_cursor=None))
    related_artists: Page[Artist] = Field(default_factory=lambda: Page[Artist](items=[], next_cursor=None))

    @model_validator(mode="after")
    def _check_discography_partition(self) -> "ArtistDetail":
        for alb in self.albums.items:
            if alb.release_type != "album":
                raise ValueError(
                    f"ArtistDetail.albums only accepts release_type='album', got {alb.release_type!r}"
                )
        for rel in self.singles_eps.items:
            if rel.release_type not in ("single", "ep"):
                raise ValueError(
                    f"ArtistDetail.singles_eps only accepts 'single' or 'ep', got {rel.release_type!r}"
                )
        return self


OpaqueId = Annotated[str, Field(strict=True, min_length=1, max_length=256, pattern=r"^[A-Za-z0-9._~:@!$&'()*+,;=-]+$")]
Ordinal = Annotated[int, Field(strict=True, ge=1)]
Count = Annotated[int, Field(strict=True, ge=0)]
MAX_VERIFICATION_BATCH = 8


class Manifest(_CatalogBaseModel):
    session_id: OpaqueId
    revision: OpaqueId
    first_position: Ordinal
    through_position: Count
    filtered_positions: list[Ordinal]
    total_exact: Count | None
    origin_exhausted: bool


class VerifiedAudio(_CatalogBaseModel):
    provider: OpaqueId
    id: OpaqueId
    edition_id: OpaqueId | None
    version: str | None
    duration_ms: Ordinal | None
    binding_id: OpaqueId


class Resolution(_CatalogBaseModel):
    status: Literal["pending", "verified", "unavailable", "retryable_error"]
    seq: Count
    reason: str | None
    audio: VerifiedAudio | None

    @model_validator(mode="after")
    def _check_audio(self) -> "Resolution":
        if (self.status == "verified") != (self.audio is not None):
            raise ValueError("inconsistent audio verification")
        return self


class ArtOwner(_CatalogBaseModel):
    provider: OpaqueId
    kind: Literal["recording", "edition"]
    id: OpaqueId
    edition_id: OpaqueId | None


class VerificationRequest(_CatalogBaseModel):
    session_id: OpaqueId
    revision: OpaqueId
    entry_ids: list[OpaqueId] = Field(min_length=1, max_length=MAX_VERIFICATION_BATCH)

    @field_validator("entry_ids")
    @classmethod
    def _unique(cls, ids: list[str]) -> list[str]:
        if len(set(ids)) != len(ids):
            raise ValueError("duplicate occurrence")
        return ids


class VerificationUpdate(_CatalogBaseModel):
    entry_id: OpaqueId
    position: Ordinal
    resolution: Resolution
    song: Song
    art_owner: ArtOwner | None

    @model_validator(mode="after")
    def _check_identity(self) -> "VerificationUpdate":
        song, audio = self.song, self.resolution.audio
        if audio:
            if not song.available or (song.ref.provider, song.ref.id) != (audio.provider, audio.id):
                raise ValueError("audio identity mismatch")
            if song.album and (song.album.provider, song.album.id) != (audio.provider, audio.edition_id):
                raise ValueError("audio edition mismatch")
        elif song.available or song.can_stream or song.can_save_offline or song.can_export:
            raise ValueError("unverified audio cannot be used")
        if song.art and not self.art_owner:
            raise ValueError("missing art provenance")
        return self


class VerificationResponse(_CatalogBaseModel):
    session_id: OpaqueId
    revision: OpaqueId
    updates: list[VerificationUpdate]


class _ManifestRow(_CatalogBaseModel):
    resolution: Resolution | None = None
    art_owner: ArtOwner | None = None
    source_occurrence_id: str | None = None

    @model_serializer(mode="wrap")
    def _serialize_row(self, handler: SerializerFunctionWrapHandler) -> Any:
        data = handler(self)
        if self.resolution is None:
            for key in ("resolution", "art_owner", "source_occurrence_id"):
                data.pop(key, None)
            if isinstance(self, AlbumRow):
                for key in ("entry_id", "position", "catalog_source_id"):
                    data.pop(key, None)
        return data


class AlbumRow(_ManifestRow):
    entry_id: OpaqueId | None = None
    position: Ordinal | None = None
    catalog_source_id: str | None = None
    song: Song
    disc_number: PositiveInt | None = None
    track_number: PositiveInt | None = None


class Entry(_ManifestRow):
    entry_id: str
    position: PositiveInt
    song: Song
    catalog_source_id: str | None = None

    @field_validator("entry_id")
    @classmethod
    def _check_entry_id(cls, value: str) -> str:
        val = (value or "").strip()
        if not val:
            raise ValueError("Entry.entry_id cannot be empty")
        return val


class _ManifestDetail(_CatalogBaseModel):
    manifest: Manifest | None = None

    @model_serializer(mode="wrap")
    def _serialize_detail(self, handler: SerializerFunctionWrapHandler) -> Any:
        data = handler(self)
        if self.manifest is None:
            data.pop("manifest", None)
        return data

    @model_validator(mode="after")
    def _validate_page(self) -> "_ManifestDetail":
        m = self.manifest
        if not m:
            return self
        page = self.tracks if isinstance(self, AlbumDetail) else self.entries
        positions = list(m.filtered_positions)
        ids = set()
        previous = 0
        for row in page.items:
            VerificationUpdate(entry_id=row.entry_id, position=row.position, resolution=row.resolution,
                               song=row.song, art_owner=row.art_owner)
            if row.entry_id in ids or row.position <= previous:
                raise ValueError("invalid occurrence order")
            previous = row.position
            ids.add(row.entry_id)
            positions.append(row.position)
        if (m.origin_exhausted == bool(page.next_cursor) or
                len(positions) != m.through_position - m.first_position + 1 or
                not positions and (m.first_position != 1 or not m.origin_exhausted) or
                sorted(positions) != list(range(m.first_position, m.first_position + len(positions))) or
                m.total_exact is not None and (m.through_position > m.total_exact or
                m.origin_exhausted and m.through_position != m.total_exact)):
            raise ValueError("inconsistent manifest coverage")
        return self


class AlbumDetail(_ManifestDetail):
    album: Album
    release_date: str | None = None
    total_discs: PositiveInt | None = None
    alternate_editions: list[Album] = Field(default_factory=list)
    tracks: Page[AlbumRow] = Field(default_factory=lambda: Page[AlbumRow](items=[], next_cursor=None))


class PlaylistDetail(_ManifestDetail):
    playlist: Playlist
    description: str | None = None
    entries: Page[Entry] = Field(default_factory=lambda: Page[Entry](items=[], next_cursor=None))


class PodcastDetail(_CatalogBaseModel):
    show: Podcast
    episodes: Page[Episode] = Field(default_factory=lambda: Page[Episode](items=[], next_cursor=None))


class Descriptor(_CatalogBaseModel):
    provider: str
    label: str
    operations: list[Op] = Field(default_factory=list)
    filters: list[Filter] = Field(default_factory=list)

    @field_validator("provider")
    @classmethod
    def _check_provider(cls, value: str) -> str:
        return validate_provider_id(value)

    @field_validator("label")
    @classmethod
    def _check_label(cls, value: str) -> str:
        val = (value or "").strip()
        if not val:
            raise ValueError("Descriptor.label cannot be empty")
        return val


class ProvidersData(_CatalogBaseModel):
    providers: list[Descriptor] = Field(default_factory=list)


class MediaAccess(_CatalogBaseModel):
    stream_path: str | None = None
    offline_path: str | None = None
    export_path: str | None = None
    telemetry_path: str | None = None
    open_at_source: str | None = None
    playback_provider: str | None = None
    reason: str | None = None

    @field_validator("stream_path", "offline_path", "export_path", "telemetry_path")
    @classmethod
    def _check_internal_path(cls, value: str | None) -> str | None:
        if value is None:
            return None
        val = value.strip()
        if not val.startswith("/api/music/") or ".." in val or "://" in val:
            raise ValueError("Internal MediaAccess paths must be same-origin under /api/music/")
        return val

    @field_validator("open_at_source")
    @classmethod
    def _check_external_url(cls, value: str | None) -> str | None:
        if value is None:
            return None
        val = value.strip()
        if not val.startswith("https://"):
            raise ValueError("open_at_source must be an https:// URL")
        return val


class Issue(_CatalogBaseModel):
    section: str
    code: str
    retryable: bool

    @field_validator("section", "code")
    @classmethod
    def _check_non_empty(cls, value: str) -> str:
        val = (value or "").strip()
        if not val:
            raise ValueError("Issue section/code cannot be empty")
        return val


class Result(_CatalogBaseModel, Generic[T]):
    schema_version: Literal[1] = 1
    data: T
    partial: bool = False
    issues: list[Issue] = Field(default_factory=list)
    fetched_at: str = Field(default_factory=utc_rfc3339_now)
    freshness: Freshness = "fresh"


__all__ = [
    "Album",
    "AlbumDetail",
    "AlbumRef",
    "AlbumRow",
    "Art",
    "ArtOwner",
    "ArtRole",
    "Artist",
    "ArtistDetail",
    "ArtistRef",
    "ArtistSection",
    "ChartCadence",
    "ChartMeta",
    "Credit",
    "Descriptor",
    "Entry",
    "Episode",
    "EpisodeChapter",
    "EpisodeRef",
    "Feed",
    "Filter",
    "Freshness",
    "Issue",
    "Item",
    "Kind",
    "MAX_VERIFICATION_BATCH",
    "Manifest",
    "MediaAccess",
    "Mood",
    "MoodRef",
    "Op",
    "Page",
    "Playlist",
    "PlaylistDetail",
    "PlaylistRef",
    "Podcast",
    "PodcastDetail",
    "PodcastRef",
    "ProvidersData",
    "Radio",
    "Ref",
    "ReleaseType",
    "Resolution",
    "Result",
    "Search",
    "SearchItem",
    "Shelf",
    "Song",
    "SongRef",
    "VerificationRequest",
    "VerificationResponse",
    "VerificationUpdate",
    "VerifiedAudio",
    "utc_rfc3339_now",
    "validate_opaque_id",
    "validate_provider_id",
]
