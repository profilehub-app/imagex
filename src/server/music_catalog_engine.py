"""Music Catalog v1 Engine: registry, editorial classifier, LRU cache, cursors, and coalescing.

Implements Plano 2 §2, §3, §5, §6 with strict isolation from video/Timeline systems.
"""
from __future__ import annotations

import asyncio
from collections import OrderedDict
from dataclasses import dataclass, field
import hashlib
import inspect
import json
import random
import secrets
import time
from typing import Any, Awaitable, Callable, Generic, Literal, Protocol, TypeVar, runtime_checkable

from .music_catalog_models import (
    Album,
    AlbumDetail,
    Artist,
    ArtistDetail,
    ArtistSection,
    Descriptor,
    Entry,
    Episode,
    Feed,
    Filter,
    Issue,
    Item,
    Mood,
    Op,
    Page,
    Playlist,
    PlaylistDetail,
    PlaylistRef,
    MAX_VERIFICATION_BATCH,
    VerificationRequest,
    VerificationResponse,
    PodcastDetail,
    ProvidersData,
    Radio,
    Result,
    Search,
    Shelf,
    Song,
    utc_rfc3339_now,
    validate_opaque_id,
    validate_provider_id,
)

T = TypeVar("T")

# ── Constants (§5 & §6) ───────────────────────────────────────────────────────

MAX_CACHE_SNAPSHOTS = 128
MAX_CACHE_BYTES = 16 * 1024 * 1024  # 16 MiB
NEGATIVE_CACHE_TTL_S = 30.0
STALE_FALLBACK_MAX_AGE_S = 3600.0  # 1 hour
CHARTS_TTL_S = 900.0  # 15 minutes
CHARTS_STALE_FALLBACK_MAX_AGE_S = 86400.0  # 24 hours
CURSOR_TTL_S = 600.0  # 10 minutes

OP_TTL_SECONDS: dict[str, float] = {
    "home": 600.0,
    "explore": 600.0,
    "search": 300.0,
    "artist": 1800.0,
    "artist_section": 1800.0,
    "album": 1800.0,
    "song": 1800.0,
    "playlist": 1800.0,
    "collection": 1800.0,
    "mood": 1800.0,
    "podcast": 1800.0,
    "episode": 1800.0,
    "radio": 120.0,
}

MAX_CONCURRENT_PER_PROVIDER_SCOPE = 2
MAX_QUEUED_PER_PROVIDER_SCOPE = 8
MAX_VALIDATION_DETAILS_PER_CALL = MAX_VERIFICATION_BATCH
DEFAULT_RESPONSE_BUDGET_S = 12.0

WINDOW_CAP_COLLECTION = 100
WINDOW_CAP_PLAYLIST = 500
WINDOW_CAP_SEARCH = 100
WINDOW_CAP_RADIO = 50
MAX_SHELVES_PER_PAGE = 12
MAX_CARDS_PER_SHELF = 20

_VALID_LOCALES = frozenset({"pt-BR", "en-US"})
_NEGATIVE_VIDEO_TYPES = frozenset({
    "MUSIC_VIDEO_TYPE_UGC",
    "MUSIC_VIDEO_TYPE_SHORT",
    "MUSIC_VIDEO_TYPE_LIVE",
})


# ── Domain Errors (§5) ────────────────────────────────────────────────────────

class CatalogError(Exception):
    status_code: int = 500
    detail: str = "catalog_internal_error"
    retryable: bool = False

    def __init__(
        self,
        detail: str | None = None,
        *,
        status_code: int | None = None,
        retryable: bool | None = None,
        retry_after: float | None = None,
    ) -> None:
        if detail is not None:
            self.detail = detail
        if status_code is not None:
            self.status_code = status_code
        if retryable is not None:
            self.retryable = retryable
        self.retry_after = retry_after
        super().__init__(self.detail)


class CatalogSafeModeError(CatalogError):
    status_code = 403
    detail = "music_unclassified_in_safe_mode"
    retryable = False


class CatalogNotFoundError(CatalogError):
    status_code = 404
    detail = "catalog_not_found"
    retryable = False


class CatalogCapabilityError(CatalogError):
    status_code = 409
    detail = "catalog_capability_unavailable"
    retryable = False


class CatalogCursorExpiredError(CatalogError):
    status_code = 410
    detail = "catalog_cursor_expired"
    retryable = False


class CatalogInvalidArgumentError(CatalogError):
    status_code = 422
    detail = "catalog_invalid_argument"
    retryable = False


class CatalogRateLimitedError(CatalogError):
    status_code = 429
    detail = "catalog_rate_limited"
    retryable = True


class CatalogUpstreamInvalidError(CatalogError):
    status_code = 502
    detail = "catalog_upstream_invalid"
    retryable = True


class CatalogProviderUnavailableError(CatalogError):
    status_code = 503
    detail = "catalog_provider_unavailable"
    retryable = True


class CatalogTimeoutError(CatalogError):
    status_code = 504
    detail = "catalog_timeout"
    retryable = True


# ── Context & Pagination ──────────────────────────────────────────────────────

@dataclass(frozen=True)
class Ctx:
    locale: Literal["pt-BR", "en-US"] = "pt-BR"
    market: str = "ZZ"
    scope: str = "loopback:default"
    safety_generation: int = 0

    def __post_init__(self) -> None:
        if self.locale not in _VALID_LOCALES:
            raise CatalogInvalidArgumentError("catalog_invalid_argument")
        mkt = (self.market or "").strip().upper()
        if len(mkt) != 2 or not mkt.isalpha():
            raise CatalogInvalidArgumentError("catalog_invalid_argument")
        object.__setattr__(self, "market", mkt)


@dataclass(frozen=True)
class PageSpec:
    limit: int = 20
    cursor: str | None = None

    def __post_init__(self) -> None:
        if not isinstance(self.limit, int) or self.limit < 1 or self.limit > 50:
            raise CatalogInvalidArgumentError("catalog_invalid_argument")
        if self.cursor is not None:
            cur = self.cursor.strip()
            if not cur or len(cur) > 512:
                raise CatalogInvalidArgumentError("catalog_invalid_argument")
            object.__setattr__(self, "cursor", cur)


# ── Provider Protocols (§2) ───────────────────────────────────────────────────

@runtime_checkable
class MusicCatalogProvider(Protocol):
    descriptor: Descriptor

    async def home(self, ctx: Ctx, page: PageSpec) -> Result[Feed]: ...
    async def explore(self, ctx: Ctx, page: PageSpec) -> Result[Feed]: ...
    async def collection(self, ctx: Ctx, id: str, page: PageSpec) -> Result[Page[Item]]: ...
    async def mood(self, ctx: Ctx, id: str, page: PageSpec) -> Result[Page[Playlist]]: ...
    async def search(self, ctx: Ctx, q: str, filter: Filter, page: PageSpec) -> Result[Search]: ...
    async def artist(self, ctx: Ctx, id: str, page: PageSpec) -> Result[ArtistDetail]: ...
    async def artist_section(
        self,
        ctx: Ctx,
        id: str,
        section: ArtistSection,
        page: PageSpec,
    ) -> Result[Page[Item]]: ...
    async def album(self, ctx: Ctx, id: str, page: PageSpec) -> Result[AlbumDetail]: ...
    async def song(self, ctx: Ctx, id: str) -> Result[Song]: ...
    async def playlist(self, ctx: Ctx, id: str, page: PageSpec) -> Result[PlaylistDetail]: ...
    async def radio(self, ctx: Ctx, song_id: str, page: PageSpec) -> Result[Radio]: ...


@runtime_checkable
class PodcastCatalogProvider(Protocol):
    descriptor: Descriptor

    async def podcast(self, ctx: Ctx, id: str, page: PageSpec) -> Result[PodcastDetail]: ...
    async def episode(self, ctx: Ctx, id: str) -> Result[Episode]: ...


# ── Editorial Classifier & Validation Budget (§3, §5) ─────────────────────────

@dataclass(frozen=True)
class TrackEvidence:
    item_id: str
    has_artist_credit: bool
    video_type: str | None = None
    from_official_release: bool = False
    is_audio_live: bool = False
    is_music_video: bool = False
    is_user_video: bool = False
    is_short: bool = False
    is_video_live: bool = False
    is_topic_channel_only: bool = False
    is_data_api_snippet_only: bool = False
    is_title_match_only: bool = False
    counterpart_audio_id: str | None = None
    counterpart_verified: bool = False


@dataclass(frozen=True)
class TrackClassification:
    publish: bool
    resolved_id: str | None
    reason: str
    is_negative_video_evidence: bool = False


def classify_track_evidence(ev: TrackEvidence) -> TrackClassification:
    """Apply §3 editorial evidence rules deterministically.

    Explicit negative evidence always overrides weak positive signals.
    An official music video (OMV) may resolve to a song *only* when a distinct,
    verified audio counterpart ID is provided.
    """
    raw_id = (ev.item_id or "").strip()
    if not raw_id:
        return TrackClassification(False, None, "missing_id", False)

    # Hard negative video evidence (UGC, Short, Live video)
    if ev.is_short or ev.video_type == "MUSIC_VIDEO_TYPE_SHORT":
        return TrackClassification(False, None, "short_video_omitted", True)
    if ev.is_video_live or ev.video_type == "MUSIC_VIDEO_TYPE_LIVE":
        return TrackClassification(False, None, "video_live_omitted", True)
    if ev.is_user_video or ev.video_type == "MUSIC_VIDEO_TYPE_UGC":
        return TrackClassification(False, None, "ugc_video_omitted", True)

    # Official music video (OMV): only emit if distinct verified counterpart exists
    if ev.is_music_video or ev.video_type == "MUSIC_VIDEO_TYPE_OMV":
        cp = (ev.counterpart_audio_id or "").strip()
        if ev.counterpart_verified and cp and cp != raw_id and ev.has_artist_credit:
            return TrackClassification(True, cp, "omv_resolved_to_counterpart", False)
        return TrackClassification(False, None, "music_video_without_verified_counterpart", True)

    # Insufficient / heuristic-only signals
    if ev.is_topic_channel_only:
        return TrackClassification(False, None, "topic_channel_only", False)
    if ev.is_data_api_snippet_only:
        return TrackClassification(False, None, "data_api_snippet_only", False)
    if ev.is_title_match_only:
        return TrackClassification(False, None, "title_match_only", False)

    if not ev.has_artist_credit:
        return TrackClassification(False, None, "missing_artist_credit", False)

    # Positive editorial audio evidence
    if ev.video_type == "MUSIC_VIDEO_TYPE_ATV":
        return TrackClassification(True, raw_id, "atv_editorial_audio", False)
    if ev.from_official_release:
        return TrackClassification(True, raw_id, "official_release_track", False)
    if ev.is_audio_live:
        return TrackClassification(True, raw_id, "verified_audio_live", False)

    return TrackClassification(False, None, "insufficient_evidence", False)


@dataclass(frozen=True)
class CollectionCandidateItem:
    position: int
    evidence: TrackEvidence
    entry_id: str | None = None


@dataclass(frozen=True)
class CollectionClassification:
    publish_kind: Literal["album", "playlist", "omit"]
    accepted_items: list[tuple[int, str, str]]  # (position, resolved_id, entry_id)
    omitted_positions: list[int]
    track_count_known: int | None
    issues: list[Issue]


def derive_playlist_entry_id(playlist_ref: PlaylistRef | tuple[str, str, str], position: int, song_id: str) -> str:
    """Derive a deterministic entry_id when the upstream playlist has no stable item ref."""
    if isinstance(playlist_ref, PlaylistRef):
        p_key = f"{playlist_ref.provider}:{playlist_ref.id}"
    else:
        p_key = f"{playlist_ref[0]}:{playlist_ref[2]}"
    digest = hashlib.sha256(f"{p_key}|{position}|{song_id}".encode("utf-8")).hexdigest()[:16]
    return f"ent_{digest}"


def classify_collection(
    *,
    collection_id: str,
    provider: str,
    claimed_as_album: bool,
    has_editorial_identity: bool,
    has_release_credit: bool,
    verification_complete: bool,
    items: list[CollectionCandidateItem],
    section_name: str = "collection",
) -> CollectionClassification:
    """Classify an album/playlist candidate across its full item list before publishing (§3).

    - Mixed or partially readable collections NEVER become an ``album``.
    - Mixed collections with verified music tracks become a ``playlist`` preserving
      original positions and duplicate occurrences, with ``track_count_known=None``
      until complete verification.
    - Collections with zero verified music tracks are omitted.
    """
    accepted: list[tuple[int, str, str]] = []
    omitted: list[int] = []
    has_negative_video = False

    for cand in items:
        verdict = classify_track_evidence(cand.evidence)
        if verdict.publish and verdict.resolved_id:
            eid = (cand.entry_id or "").strip() or derive_playlist_entry_id(
                (provider, "playlist", collection_id),
                cand.position,
                verdict.resolved_id,
            )
            accepted.append((cand.position, verdict.resolved_id, eid))
        else:
            omitted.append(cand.position)
            if verdict.is_negative_video_evidence:
                has_negative_video = True

    if not accepted:
        return CollectionClassification(
            publish_kind="omit",
            accepted_items=[],
            omitted_positions=omitted,
            track_count_known=0 if verification_complete else None,
            issues=[Issue(section=section_name, code="catalog_no_verified_music", retryable=False)],
        )

    issues: list[Issue] = []
    is_mixed = bool(omitted) or has_negative_video

    if (
        claimed_as_album
        and has_editorial_identity
        and has_release_credit
        and verification_complete
        and not is_mixed
    ):
        return CollectionClassification(
            publish_kind="album",
            accepted_items=accepted,
            omitted_positions=[],
            track_count_known=len(accepted),
            issues=[],
        )

    if claimed_as_album and not verification_complete:
        return CollectionClassification(
            publish_kind="omit",
            accepted_items=[],
            omitted_positions=omitted,
            track_count_known=None,
            issues=[Issue(section=section_name, code="catalog_validation_limit", retryable=True)],
        )

    if is_mixed:
        issues.append(Issue(section=section_name, code="catalog_mixed_collection_filtered", retryable=False))
    if not verification_complete:
        issues.append(Issue(section=section_name, code="catalog_validation_limit", retryable=True))

    return CollectionClassification(
        publish_kind="playlist",
        accepted_items=accepted,
        omitted_positions=omitted,
        track_count_known=len(accepted) if (verification_complete and not is_mixed) else None,
        issues=issues,
    )


class ValidationBudget:
    """Shared per-HTTP-call budget for additional detail verifications (max 8 by §5)."""

    def __init__(self, max_details: int = MAX_VALIDATION_DETAILS_PER_CALL) -> None:
        self._max = max(0, int(max_details))
        self._used = 0
        self._decisions: dict[tuple[str, str, str], Any] = {}

    @property
    def remaining(self) -> int:
        return max(0, self._max - self._used)

    @property
    def exhausted(self) -> bool:
        return self._used >= self._max

    def get_cached_decision(self, key: tuple[str, str, str]) -> tuple[bool, Any]:
        if key in self._decisions:
            return True, self._decisions[key]
        return False, None

    def set_cached_decision(self, key: tuple[str, str, str], decision: Any) -> None:
        self._decisions[key] = decision

    def try_consume(self, count: int = 1) -> bool:
        if self._used + count > self._max:
            return False
        self._used += count
        return True


# ── LRU Snapshot Cache & Opaque Cursors (§6.1, §6.2) ─────────────────────────

@dataclass
class _CacheEntry:
    key: str
    payload: Any
    size_bytes: int
    created_at: float
    expires_at: float
    stale_until: float
    safety_generation: int


@dataclass
class _ResumablePlaylistSnapshot:
    session: Any
    base_cache_key: str

    def estimate_cache_bytes(self) -> int:
        if hasattr(self.session, "estimate_cache_bytes") and callable(self.session.estimate_cache_bytes):
            return max(1024, int(self.session.estimate_cache_bytes()))
        return 8192


@dataclass
class _CursorRecord:
    token: str
    snapshot_key: str
    offset: int
    op: str
    section: str
    scope: str
    params_hash: str
    safety_generation: int
    expires_at: float


class CatalogSnapshotCache:
    """In-memory bounded LRU cache (128 snapshots / 16 MiB) + negative cache + opaque cursors."""

    def __init__(
        self,
        *,
        max_snapshots: int = MAX_CACHE_SNAPSHOTS,
        max_bytes: int = MAX_CACHE_BYTES,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._max_snapshots = max_snapshots
        self._max_bytes = max_bytes
        self._clock = clock
        self._entries: OrderedDict[str, _CacheEntry] = OrderedDict()
        self._total_bytes: int = 0
        self._negatives: dict[str, tuple[float, int, CatalogError]] = {}
        self._cursors: dict[str, _CursorRecord] = {}
        self._safety_generation: int = 0

    @property
    def safety_generation(self) -> int:
        return self._safety_generation

    @property
    def snapshot_count(self) -> int:
        return len(self._entries)

    @property
    def total_bytes(self) -> int:
        return self._total_bytes

    def invalidate_for_safe_mode(self) -> int:
        self._safety_generation += 1
        self._entries.clear()
        self._total_bytes = 0
        self._negatives.clear()
        self._cursors.clear()
        return self._safety_generation

    def _estimate_size(self, payload: Any) -> int:
        try:
            if hasattr(payload, "model_dump_json"):
                return len(payload.model_dump_json().encode("utf-8"))
            if hasattr(payload, "estimate_cache_bytes") and callable(payload.estimate_cache_bytes):
                return max(1024, int(payload.estimate_cache_bytes()))
            return len(json.dumps(payload, default=str).encode("utf-8"))
        except Exception:
            return 1024

    def _evict_if_needed(self) -> None:
        while self._entries and (
            len(self._entries) > self._max_snapshots or self._total_bytes > self._max_bytes
        ):
            evicted_key, evicted = self._entries.popitem(last=False)
            self._total_bytes = max(0, self._total_bytes - evicted.size_bytes)
            # Evict any cursors referencing the evicted snapshot
            stale_tokens = [tok for tok, rec in self._cursors.items() if rec.snapshot_key == evicted_key]
            for tok in stale_tokens:
                self._cursors.pop(tok, None)

    def put_snapshot(
        self,
        key: str,
        payload: Any,
        *,
        ttl_s: float,
        stale_max_age_s: float | None = None,
    ) -> None:
        now = self._clock()
        size = self._estimate_size(payload)
        if size > self._max_bytes:
            return
        old = self._entries.pop(key, None)
        if old is not None:
            self._total_bytes = max(0, self._total_bytes - old.size_bytes)
        effective_stale_max_age = (
            STALE_FALLBACK_MAX_AGE_S if stale_max_age_s is None else stale_max_age_s
        )
        self._entries[key] = _CacheEntry(
            key=key,
            payload=payload,
            size_bytes=size,
            created_at=now,
            expires_at=now + max(1.0, ttl_s),
            stale_until=now + max(ttl_s, effective_stale_max_age),
            safety_generation=self._safety_generation,
        )
        self._total_bytes += size
        self._entries.move_to_end(key)
        self._evict_if_needed()

    def get_fresh(self, key: str) -> Any | None:
        now = self._clock()
        entry = self._entries.get(key)
        if entry is None:
            return None
        if entry.safety_generation != self._safety_generation:
            return None
        if now <= entry.expires_at:
            self._entries.move_to_end(key)
            return entry.payload
        return None

    def get_stale(self, key: str) -> Any | None:
        now = self._clock()
        entry = self._entries.get(key)
        if entry is None:
            return None
        if entry.safety_generation != self._safety_generation:
            return None
        if now <= entry.stale_until:
            self._entries.move_to_end(key)
            return entry.payload
        return None

    def get_snapshot_for_cursor(self, key: str) -> Any | None:
        entry = self._entries.get(key)
        if entry is None or entry.safety_generation != self._safety_generation:
            return None
        self._entries.move_to_end(key)
        return entry.payload

    def put_negative(self, key: str, err: CatalogError, *, ttl_s: float = NEGATIVE_CACHE_TTL_S) -> None:
        self._negatives[key] = (self._clock() + ttl_s, self._safety_generation, err)

    def get_negative(self, key: str) -> CatalogError | None:
        rec = self._negatives.get(key)
        if rec is None:
            return None
        expires_at, gen, err = rec
        if gen != self._safety_generation or self._clock() > expires_at:
            self._negatives.pop(key, None)
            return None
        return err

    def issue_cursor(
        self,
        *,
        snapshot_key: str,
        offset: int,
        op: str,
        section: str,
        scope: str,
        params_hash: str,
        ttl_s: float = CURSOR_TTL_S,
    ) -> str:
        token = secrets.token_urlsafe(24)
        self._cursors[token] = _CursorRecord(
            token=token,
            snapshot_key=snapshot_key,
            offset=offset,
            op=op,
            section=section,
            scope=scope,
            params_hash=params_hash,
            safety_generation=self._safety_generation,
            expires_at=self._clock() + ttl_s,
        )
        return token

    def resolve_cursor(
        self,
        token: str,
        *,
        op: str,
        section: str,
        scope: str,
        params_hash: str,
    ) -> _CursorRecord:
        rec = self._cursors.get(token)
        if rec is None:
            raise CatalogCursorExpiredError("catalog_cursor_expired")
        if rec.safety_generation != self._safety_generation or self._clock() > rec.expires_at:
            self._cursors.pop(token, None)
            raise CatalogCursorExpiredError("catalog_cursor_expired")
        if rec.op != op or rec.section != section or rec.scope != scope or rec.params_hash != params_hash:
            raise CatalogInvalidArgumentError("catalog_invalid_argument")
        if rec.snapshot_key not in self._entries:
            self._cursors.pop(token, None)
            raise CatalogCursorExpiredError("catalog_cursor_expired")
        return rec


# ── Concurrency & Queue Limiter (§6.3) ────────────────────────────────────────

class _ScopeConcurrencySlot:
    def __init__(self, max_active: int, max_queued: int) -> None:
        self._max_active = max_active
        self._max_queued = max_queued
        self._active = 0
        self._queued = 0
        self._sem = asyncio.Semaphore(max_active)

    async def __aenter__(self) -> "_ScopeConcurrencySlot":
        if self._active >= self._max_active:
            if self._queued >= self._max_queued:
                raise CatalogRateLimitedError("catalog_rate_limited", retry_after=1.0)
            self._queued += 1
            try:
                await self._sem.acquire()
            finally:
                self._queued -= 1
        else:
            await self._sem.acquire()
        self._active += 1
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self._active = max(0, self._active - 1)
        self._sem.release()


# ── Provider Registry ─────────────────────────────────────────────────────────

class MusicCatalogRegistry:
    """Explicit provider registry isolated from Timeline/video connector registries."""

    def __init__(self) -> None:
        self._providers: OrderedDict[str, MusicCatalogProvider] = OrderedDict()
        self._podcast_providers: OrderedDict[str, PodcastCatalogProvider] = OrderedDict()

    def register(self, provider: MusicCatalogProvider) -> None:
        pid = validate_provider_id(provider.descriptor.provider)
        self._providers[pid] = provider
        if isinstance(provider, PodcastCatalogProvider) and (
            "podcast" in provider.descriptor.operations or "episode" in provider.descriptor.operations
        ):
            self._podcast_providers[pid] = provider

    def register_podcast_provider(self, provider: PodcastCatalogProvider) -> None:
        pid = validate_provider_id(provider.descriptor.provider)
        self._podcast_providers[pid] = provider

    def unregister(self, provider_id: str) -> None:
        self._providers.pop(provider_id, None)
        self._podcast_providers.pop(provider_id, None)

    def get(self, provider_id: str) -> MusicCatalogProvider:
        pid = (provider_id or "").strip()
        prov = self._providers.get(pid)
        if prov is None:
            raise CatalogNotFoundError("catalog_not_found")
        return prov

    def get_podcast(self, provider_id: str) -> PodcastCatalogProvider:
        pid = (provider_id or "").strip()
        prov = self._podcast_providers.get(pid)
        if prov is None:
            if pid in self._providers:
                raise CatalogCapabilityError("catalog_capability_unavailable")
            raise CatalogNotFoundError("catalog_not_found")
        return prov

    def list_descriptors(self) -> list[Descriptor]:
        seen: OrderedDict[str, Descriptor] = OrderedDict()
        for pid, prov in self._providers.items():
            seen[pid] = prov.descriptor
        for pid, prov in self._podcast_providers.items():
            if pid not in seen:
                seen[pid] = prov.descriptor
        return list(seen.values())

    def list_search_providers(self, flt: Filter) -> list[Any]:
        seen: OrderedDict[str, Any] = OrderedDict()
        for pid, prov in self._providers.items():
            if "search" in prov.descriptor.operations and flt in prov.descriptor.filters:
                seen[pid] = prov
        for pid, prov in self._podcast_providers.items():
            if pid not in seen and "search" in prov.descriptor.operations and flt in prov.descriptor.filters:
                seen[pid] = prov
        return list(seen.values())


# ── Main Catalog Engine ───────────────────────────────────────────────────────

def _params_hash(*parts: Any) -> str:
    raw = "|".join(str(p) for p in parts)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def _cache_key(
    *,
    provider: str,
    scope: str,
    locale: str,
    market: str,
    op: str,
    entity_or_query: str,
    filter_name: str,
    limit: int,
) -> str:
    return f"v1|{provider}|{scope}|{locale}|{market}|{op}|{entity_or_query}|{filter_name}|{limit}"


def _enforce_feed_caps(feed: Feed) -> tuple[Feed, list[Issue]]:
    """Enforce §5 caps: max 12 shelves per page, max 20 cards per shelf."""
    issues: list[Issue] = []
    shelves: list[Shelf] = []
    truncated_shelves = len(feed.items) > MAX_SHELVES_PER_PAGE
    for shelf in feed.items[:MAX_SHELVES_PER_PAGE]:
        if len(shelf.items) > MAX_CARDS_PER_SHELF:
            shelves.append(
                shelf.model_copy(
                    update={"items": shelf.items[:MAX_CARDS_PER_SHELF], "has_more": True}
                )
            )
        else:
            shelves.append(shelf)
    if truncated_shelves:
        issues.append(Issue(section="feed", code="catalog_window_limit", retryable=False))
    return Feed(items=shelves, next_cursor=feed.next_cursor), issues


def _matches_search_filter(item: Any, flt: Filter) -> bool:
    if flt == "all":
        return True
    kind = item.ref.kind
    mapping = {
        "songs": "song",
        "albums": "album",
        "artists": "artist",
        "playlists": "playlist",
        "podcasts": "podcast",
        "episodes": "episode",
    }
    return kind == mapping.get(flt)


class MusicCatalogEngine:
    """Orchestrates catalog operations with capability checks, caching, coalescing, and Safe Mode."""

    def __init__(
        self,
        registry: MusicCatalogRegistry,
        *,
        safe_mode_check: Callable[[], bool] | None = None,
        clock: Callable[[], float] = time.monotonic,
        retry_delay_range: tuple[float, float] = (0.5, 1.0),
        response_budget_s: float = DEFAULT_RESPONSE_BUDGET_S,
        max_concurrent_per_scope: int = MAX_CONCURRENT_PER_PROVIDER_SCOPE,
        max_queued_per_scope: int = MAX_QUEUED_PER_PROVIDER_SCOPE,
    ) -> None:
        self.registry = registry
        self._safe_mode_check = safe_mode_check or (lambda: False)
        self._clock = clock
        self._retry_delay_range = retry_delay_range
        self._response_budget_s = response_budget_s
        self._max_concurrent = max_concurrent_per_scope
        self._max_queued = max_queued_per_scope

        self.cache = CatalogSnapshotCache(clock=clock)
        self._inflight: dict[str, asyncio.Task[Any]] = {}
        self._slots: dict[tuple[str, str], _ScopeConcurrencySlot] = {}
        self._suspended_until: dict[str, float] = {}

    def invalidate_for_safe_mode(self) -> int:
        gen = self.cache.invalidate_for_safe_mode()
        for task in list(self._inflight.values()):
            if not task.done():
                task.cancel()
        self._inflight.clear()
        for prov in getattr(self.registry, "_providers", {}).values():
            clear_art = getattr(prov, "clear_art_bytes_cache", None)
            if callable(clear_art):
                clear_art()
        return gen

    def _assert_not_safe_mode(self) -> None:
        if self._safe_mode_check():
            raise CatalogSafeModeError("music_unclassified_in_safe_mode")

    def _assert_operation(self, desc: Descriptor, op: Op) -> None:
        if op not in desc.operations:
            raise CatalogCapabilityError("catalog_capability_unavailable")

    def _assert_filter(self, desc: Descriptor, flt: Filter) -> None:
        if flt not in desc.filters:
            raise CatalogCapabilityError("catalog_capability_unavailable")

    def _get_slot(self, provider_id: str, scope: str) -> _ScopeConcurrencySlot:
        key = (provider_id, scope)
        slot = self._slots.get(key)
        if slot is None:
            slot = _ScopeConcurrencySlot(self._max_concurrent, self._max_queued)
            self._slots[key] = slot
        return slot

    def _check_provider_suspension(self, provider_id: str) -> None:
        until = self._suspended_until.get(provider_id)
        if until is None:
            return
        remaining = until - self._clock()
        if remaining > 0:
            raise CatalogRateLimitedError("catalog_rate_limited", retry_after=round(remaining, 2))
        self._suspended_until.pop(provider_id, None)

    def _suspend_provider(self, provider_id: str, retry_after: float | None) -> None:
        if retry_after is not None and retry_after > 0:
            self._suspended_until[provider_id] = max(
                self._suspended_until.get(provider_id, 0.0),
                self._clock() + float(retry_after),
            )

    def providers(self) -> Result[ProvidersData]:
        self._assert_not_safe_mode()
        return Result[ProvidersData](
            schema_version=1,
            data=ProvidersData(providers=self.registry.list_descriptors()),
            partial=False,
            issues=[],
            fetched_at=utc_rfc3339_now(),
            freshness="fresh",
        )

    async def _execute_cached(
        self,
        *,
        provider_id: str,
        ctx: Ctx,
        op: str,
        entity_or_query: str,
        filter_name: str,
        limit: int,
        cursor: str | None,
        section: str,
        fetcher: Callable[[], Awaitable[Result[Any]]],
        bypass_cache: bool = False,
        ttl_s: float | None = None,
        stale_max_age_s: float | None = None,
        allow_stale_on_refresh: bool = False,
    ) -> Result[Any]:
        self._assert_not_safe_mode()
        start_gen = self.cache.safety_generation

        key = _cache_key(
            provider=provider_id,
            scope=ctx.scope,
            locale=ctx.locale,
            market=ctx.market,
            op=op,
            entity_or_query=entity_or_query,
            filter_name=filter_name,
            limit=limit,
        )
        if cursor:
            key = f"{key}|c:{cursor}"

        if not bypass_cache:
            # Check fresh cache first
            cached = self.cache.get_fresh(key)
            if cached is not None:
                self._assert_not_safe_mode()
                return cached

            # Check definitive negative cache
            neg_err = self.cache.get_negative(key)
            if neg_err is not None:
                raise neg_err

        # Check provider Retry-After suspension
        self._check_provider_suspension(provider_id)

        inflight_key = f"{key}|refresh" if bypass_cache else key

        # Coalesce identical in-flight requests
        existing_task = self._inflight.get(inflight_key)
        if existing_task is not None and not existing_task.done():
            result = await asyncio.shield(existing_task)
            self._assert_not_safe_mode()
            if self.cache.safety_generation != start_gen:
                raise CatalogSafeModeError("music_unclassified_in_safe_mode")
            return result

        async def _run() -> Result[Any]:
            slot = self._get_slot(provider_id, ctx.scope)
            async with slot:
                deadline = self._clock() + self._response_budget_s
                attempt = 0
                while True:
                    attempt += 1
                    self._assert_not_safe_mode()
                    remaining = deadline - self._clock()
                    if remaining <= 0:
                        raise CatalogTimeoutError("catalog_timeout")
                    try:
                        res = await asyncio.wait_for(fetcher(), timeout=remaining)
                        break
                    except asyncio.TimeoutError as exc:
                        err: CatalogError = CatalogTimeoutError("catalog_timeout")
                        if attempt >= 2:
                            raise err from exc
                    except CatalogRateLimitedError as exc:
                        self._suspend_provider(provider_id, exc.retry_after)
                        raise
                    except CatalogError as exc:
                        if not exc.retryable:
                            if exc.status_code in (404, 409):
                                self.cache.put_negative(key, exc)
                            raise
                        if attempt >= 2 or exc.status_code not in (502, 503, 504):
                            raise
                    # Transient 5xx retry with jittered delay (within budget)
                    lo, hi = self._retry_delay_range
                    delay = random.uniform(lo, hi) if hi > lo else lo
                    if self._clock() + delay >= deadline:
                        raise CatalogTimeoutError("catalog_timeout")
                    await asyncio.sleep(delay)

                self._assert_not_safe_mode()
                if self.cache.safety_generation != start_gen:
                    raise CatalogSafeModeError("music_unclassified_in_safe_mode")

                # A transient discovery failure or incomplete artist/album response should not replace a usable snapshot.
                skip_cache_for_discovery = any(
                    issue.retryable and (op in ("search", "playlist") or (op == "home" and issue.section in ("editorial_remote", "charts")))
                    for issue in res.issues
                )
                skip_cache_for_artist = op in ("artist", "artist_section") and (
                    res.partial or any(issue.retryable for issue in res.issues)
                )
                skip_cache_for_album = op == "album" and (
                    res.partial or any(issue.retryable for issue in res.issues)
                )
                if skip_cache_for_discovery or skip_cache_for_artist or skip_cache_for_album:
                    stale = self.cache.get_stale(key)
                    if isinstance(stale, Result):
                        return stale.model_copy(
                            update={"freshness": "stale", "partial": True, "issues": list(stale.issues) + list(res.issues)}
                        )
                    return res

                effective_ttl = OP_TTL_SECONDS.get(op, 300.0) if ttl_s is None else ttl_s
                self.cache.put_snapshot(
                    key,
                    res,
                    ttl_s=effective_ttl,
                    stale_max_age_s=stale_max_age_s,
                )
                return res

        task = asyncio.create_task(_run())
        self._inflight[inflight_key] = task
        try:
            return await task
        except CatalogError as exc:
            # Stale fallback on transient upstream failure if public snapshot exists
            if (
                (not bypass_cache or allow_stale_on_refresh)
                and exc.retryable
                and not self._safe_mode_check()
                and self.cache.safety_generation == start_gen
            ):
                stale = self.cache.get_stale(key)
                if stale is not None and isinstance(stale, Result):
                    issues = list(stale.issues) + [
                        Issue(section=section, code=exc.detail, retryable=True)
                    ]
                    return stale.model_copy(
                        update={"freshness": "stale", "partial": True, "issues": issues}
                    )
            raise
        finally:
            if self._inflight.get(inflight_key) is task:
                self._inflight.pop(inflight_key, None)

    def _paginate_window(
        self,
        *,
        full_items: list[Any],
        origin_has_more: bool,
        window_cap: int,
        offset: int,
        limit: int,
        snapshot_key: str,
        op: str,
        section: str,
        scope: str,
        params_h: str,
    ) -> tuple[list[Any], str | None, bool, list[Issue]]:
        capped = full_items[:window_cap]
        hit_window_cap = len(full_items) > window_cap or (origin_has_more and len(capped) >= window_cap)
        page_items = capped[offset : offset + limit]
        next_offset = offset + len(page_items)
        issues: list[Issue] = []
        partial = False

        if next_offset < len(capped):
            next_cursor = self.cache.issue_cursor(
                snapshot_key=snapshot_key,
                offset=next_offset,
                op=op,
                section=section,
                scope=scope,
                params_hash=params_h,
            )
        else:
            next_cursor = None
            if hit_window_cap:
                partial = True
                issues.append(Issue(section=section, code="catalog_window_limit", retryable=False))

        return page_items, next_cursor, partial, issues

    async def home(self, provider_id: str, ctx: Ctx, page: PageSpec) -> Result[Feed]:
        prov = self.registry.get(provider_id)
        self._assert_operation(prov.descriptor, "home")

        async def _fetch() -> Result[Feed]:
            res = await prov.home(ctx, page)
            capped_feed, cap_issues = _enforce_feed_caps(res.data)
            issues = list(res.issues) + cap_issues
            return Result[Feed](
                schema_version=1,
                data=capped_feed,
                partial=res.partial or bool(cap_issues),
                issues=issues,
                fetched_at=res.fetched_at,
                freshness=res.freshness,
            )

        return await self._execute_cached(
            provider_id=prov.descriptor.provider,
            ctx=ctx,
            op="home",
            entity_or_query="_home",
            filter_name="all",
            limit=page.limit,
            cursor=page.cursor,
            section="home",
            fetcher=_fetch,
        )

    async def explore(self, provider_id: str, ctx: Ctx, page: PageSpec) -> Result[Feed]:
        prov = self.registry.get(provider_id)
        self._assert_operation(prov.descriptor, "explore")

        async def _fetch() -> Result[Feed]:
            res = await prov.explore(ctx, page)
            capped_feed, cap_issues = _enforce_feed_caps(res.data)
            issues = list(res.issues) + cap_issues
            return Result[Feed](
                schema_version=1,
                data=capped_feed,
                partial=res.partial or bool(cap_issues),
                issues=issues,
                fetched_at=res.fetched_at,
                freshness=res.freshness,
            )

        return await self._execute_cached(
            provider_id=prov.descriptor.provider,
            ctx=ctx,
            op="explore",
            entity_or_query="_explore",
            filter_name="all",
            limit=page.limit,
            cursor=page.cursor,
            section="explore",
            fetcher=_fetch,
        )

    async def collection(
        self,
        provider_id: str,
        ctx: Ctx,
        id: str,
        page: PageSpec,
        *,
        refresh: bool = False,
    ) -> Result[Page[Item]]:
        prov = self.registry.get(provider_id)
        self._assert_operation(prov.descriptor, "collection")
        cid = validate_opaque_id(id)
        pid = prov.descriptor.provider
        p_hash = _params_hash(pid, ctx.locale, ctx.market, cid, page.limit)
        is_charts = cid == "charts"

        if page.cursor:
            self._assert_not_safe_mode()
            rec = self.cache.resolve_cursor(
                page.cursor,
                op="collection",
                section=cid,
                scope=ctx.scope,
                params_hash=p_hash,
            )
            snap = self.cache.get_snapshot_for_cursor(rec.snapshot_key)
            if snap is None:
                raise CatalogCursorExpiredError("catalog_cursor_expired")
            base_items, origin_more, base_res = snap
            items, next_cur, partial, issues = self._paginate_window(
                full_items=base_items,
                origin_has_more=origin_more,
                window_cap=WINDOW_CAP_COLLECTION,
                offset=rec.offset,
                limit=page.limit,
                snapshot_key=rec.snapshot_key,
                op="collection",
                section=cid,
                scope=ctx.scope,
                params_h=p_hash,
            )
            return Result[Page[Item]](
                schema_version=1,
                data=Page[Item](
                    items=items,
                    next_cursor=next_cur,
                    chart_meta=base_res.data.chart_meta,
                ),
                partial=base_res.partial or partial,
                issues=list(base_res.issues) + issues,
                fetched_at=base_res.fetched_at,
                freshness=base_res.freshness,
            )

        res = await self._execute_cached(
            provider_id=pid,
            ctx=ctx,
            op="collection",
            entity_or_query=cid,
            filter_name="all",
            limit=page.limit,
            cursor=None,
            section="charts" if is_charts else "collection",
            fetcher=lambda: prov.collection(ctx, cid, PageSpec(limit=min(50, page.limit), cursor=None)),
            bypass_cache=refresh,
            ttl_s=CHARTS_TTL_S if is_charts else None,
            stale_max_age_s=CHARTS_STALE_FALLBACK_MAX_AGE_S if is_charts else None,
            allow_stale_on_refresh=is_charts,
        )
        # If provider returned more than limit in a single window, store window snapshot for cursor pagination
        if len(res.data.items) > page.limit or len(res.data.items) > WINDOW_CAP_COLLECTION:
            snap_key = f"win|collection|{pid}|{ctx.scope}|{cid}|{p_hash}"
            origin_more = res.data.next_cursor is not None
            self.cache.put_snapshot(
                snap_key,
                (list(res.data.items), origin_more, res),
                ttl_s=CHARTS_TTL_S if is_charts else OP_TTL_SECONDS["collection"],
                stale_max_age_s=CHARTS_STALE_FALLBACK_MAX_AGE_S if is_charts else None,
            )
            items, next_cur, partial, issues = self._paginate_window(
                full_items=list(res.data.items),
                origin_has_more=origin_more,
                window_cap=WINDOW_CAP_COLLECTION,
                offset=0,
                limit=page.limit,
                snapshot_key=snap_key,
                op="collection",
                section=cid,
                scope=ctx.scope,
                params_h=p_hash,
            )
            return Result[Page[Item]](
                schema_version=1,
                data=Page[Item](
                    items=items,
                    next_cursor=next_cur,
                    chart_meta=res.data.chart_meta,
                ),
                partial=res.partial or partial,
                issues=list(res.issues) + issues,
                fetched_at=res.fetched_at,
                freshness=res.freshness,
            )
        return res

    async def mood(self, provider_id: str, ctx: Ctx, id: str, page: PageSpec) -> Result[Page[Playlist]]:
        prov = self.registry.get(provider_id)
        self._assert_operation(prov.descriptor, "mood")
        mid = validate_opaque_id(id)
        return await self._execute_cached(
            provider_id=prov.descriptor.provider,
            ctx=ctx,
            op="mood",
            entity_or_query=mid,
            filter_name="playlists",
            limit=page.limit,
            cursor=page.cursor,
            section="mood",
            fetcher=lambda: prov.mood(ctx, mid, page),
        )

    async def search(
        self,
        provider_id: str,
        ctx: Ctx,
        q: str,
        filter: Filter,
        page: PageSpec,
    ) -> Result[Search]:
        prov = self.registry.get(provider_id)
        self._assert_operation(prov.descriptor, "search")
        self._assert_filter(prov.descriptor, filter)

        q_clean = " ".join((q or "").strip().split())
        if not q_clean or len(q_clean) > 160:
            raise CatalogInvalidArgumentError("catalog_invalid_argument")

        pid = prov.descriptor.provider
        p_hash = _params_hash(pid, ctx.locale, ctx.market, q_clean.casefold(), filter, page.limit)

        if page.cursor:
            self._assert_not_safe_mode()
            rec = self.cache.resolve_cursor(
                page.cursor,
                op="search",
                section="search",
                scope=ctx.scope,
                params_hash=p_hash,
            )
            snap = self.cache.get_snapshot_for_cursor(rec.snapshot_key)
            if snap is None:
                raise CatalogCursorExpiredError("catalog_cursor_expired")
            base_items, origin_more, base_res = snap
            items, next_cur, partial, issues = self._paginate_window(
                full_items=base_items,
                origin_has_more=origin_more,
                window_cap=WINDOW_CAP_SEARCH,
                offset=rec.offset,
                limit=page.limit,
                snapshot_key=rec.snapshot_key,
                op="search",
                section="search",
                scope=ctx.scope,
                params_h=p_hash,
            )
            return Result[Search](
                schema_version=1,
                data=Search(items=items, next_cursor=next_cur),
                partial=base_res.partial or partial,
                issues=list(base_res.issues) + issues,
                fetched_at=base_res.fetched_at,
                freshness=base_res.freshness,
            )

        async def _fetch() -> Result[Search]:
            res = await prov.search(ctx, q_clean, filter, page)
            # Enforce filter integrity strictly on returned items
            filtered = [item for item in res.data.items if _matches_search_filter(item, filter)]
            return Result[Search](
                schema_version=1,
                data=Search(items=filtered, next_cursor=res.data.next_cursor),
                partial=res.partial,
                issues=list(res.issues),
                fetched_at=res.fetched_at,
                freshness=res.freshness,
            )

        res = await self._execute_cached(
            provider_id=pid,
            ctx=ctx,
            op="search",
            entity_or_query=q_clean.casefold(),
            filter_name=filter,
            limit=page.limit,
            cursor=None,
            section="search",
            fetcher=_fetch,
        )

        if len(res.data.items) > page.limit or len(res.data.items) > WINDOW_CAP_SEARCH:
            snap_key = f"win|search|{pid}|{ctx.scope}|{p_hash}"
            origin_more = res.data.next_cursor is not None
            self.cache.put_snapshot(
                snap_key,
                (list(res.data.items), origin_more, res),
                ttl_s=OP_TTL_SECONDS["search"],
            )
            items, next_cur, partial, issues = self._paginate_window(
                full_items=list(res.data.items),
                origin_has_more=origin_more,
                window_cap=WINDOW_CAP_SEARCH,
                offset=0,
                limit=page.limit,
                snapshot_key=snap_key,
                op="search",
                section="search",
                scope=ctx.scope,
                params_h=p_hash,
            )
            return Result[Search](
                schema_version=1,
                data=Search(items=items, next_cursor=next_cur),
                partial=res.partial or partial,
                issues=list(res.issues) + issues,
                fetched_at=res.fetched_at,
                freshness=res.freshness,
            )
        return res

    async def search_aggregated(self, ctx: Ctx, q: str, filter: Filter, page: PageSpec) -> Result[Search]:
        """Aggregated search across all registered providers supporting `search` + `filter` (Phase 7 / P1)."""
        self._assert_not_safe_mode()
        q_clean = (q or "").strip()
        if not q_clean or len(q_clean) > 160:
            raise CatalogInvalidArgumentError("catalog_invalid_argument")

        p_hash = _params_hash("aggregated", ctx.locale, ctx.market, q_clean.casefold(), filter, page.limit)

        if page.cursor:
            rec = self.cache.resolve_cursor(
                page.cursor,
                op="search_aggregated",
                section="search",
                scope=ctx.scope,
                params_hash=p_hash,
            )
            snap = self.cache.get_snapshot_for_cursor(rec.snapshot_key)
            if snap is None:
                raise CatalogCursorExpiredError("catalog_cursor_expired")
            base_items, origin_more, base_res = snap
            items, next_cur, partial, issues = self._paginate_window(
                full_items=base_items,
                origin_has_more=origin_more,
                window_cap=WINDOW_CAP_SEARCH,
                offset=rec.offset,
                limit=page.limit,
                snapshot_key=rec.snapshot_key,
                op="search_aggregated",
                section="search",
                scope=ctx.scope,
                params_h=p_hash,
            )
            return Result[Search](
                schema_version=1,
                data=Search(items=items, next_cursor=next_cur),
                partial=base_res.partial or partial,
                issues=list(base_res.issues) + issues,
                fetched_at=base_res.fetched_at,
                freshness=base_res.freshness,
            )

        targets = self.registry.list_search_providers(filter)
        if not targets:
            return Result[Search](
                schema_version=1,
                data=Search(items=[], next_cursor=None),
                partial=False,
                issues=[],
                fetched_at=utc_rfc3339_now(),
                freshness="fresh",
            )

        sub_page = PageSpec(limit=min(50, max(page.limit, 20)), cursor=None)
        raw_results = await asyncio.gather(
            *(self.search(prov.descriptor.provider, ctx, q_clean, filter, sub_page) for prov in targets),
            return_exceptions=True,
        )

        self._assert_not_safe_mode()

        buckets: list[list[Any]] = []
        issues: list[Issue] = []
        partial = False
        origin_more = False
        any_stale = False
        first_error: CatalogError | None = None
        succeeded = 0

        for prov, outcome in zip(targets, raw_results):
            pid = prov.descriptor.provider
            if isinstance(outcome, CatalogSafeModeError):
                raise outcome
            if isinstance(outcome, CatalogError):
                if first_error is None:
                    first_error = outcome
                partial = True
                issues.append(Issue(section=pid, code=outcome.detail, retryable=outcome.retryable))
                continue
            if isinstance(outcome, Exception):
                err = CatalogProviderUnavailableError("catalog_provider_unavailable")
                if first_error is None:
                    first_error = err
                partial = True
                issues.append(Issue(section=pid, code=err.detail, retryable=True))
                continue
            succeeded += 1
            if outcome.partial:
                partial = True
            if outcome.freshness == "stale":
                any_stale = True
            if outcome.data.next_cursor is not None:
                origin_more = True
            issues.extend(outcome.issues)
            filtered = [it for it in outcome.data.items if _matches_search_filter(it, filter)]
            if filtered:
                buckets.append(filtered)

        if succeeded == 0 and first_error is not None:
            raise first_error

        # Interleave round-robin across providers while deduplicating by full Ref key
        interleaved: list[Any] = []
        seen_keys: set[tuple[str, str, str]] = set()
        max_len = max((len(b) for b in buckets), default=0)
        for idx in range(max_len):
            for bucket in buckets:
                if idx >= len(bucket):
                    continue
                item = bucket[idx]
                key = item.ref.key()
                if key in seen_keys:
                    continue
                seen_keys.add(key)
                interleaved.append(item)

        base_res = Result[Search](
            schema_version=1,
            data=Search(items=interleaved, next_cursor=None),
            partial=partial,
            issues=issues,
            fetched_at=utc_rfc3339_now(),
            freshness="stale" if any_stale else "fresh",
        )

        if len(interleaved) > page.limit or len(interleaved) > WINDOW_CAP_SEARCH:
            snap_key = f"win|search_agg|{ctx.scope}|{p_hash}"
            self.cache.put_snapshot(
                snap_key,
                (interleaved, origin_more, base_res),
                ttl_s=OP_TTL_SECONDS["search"],
            )
            items, next_cur, win_partial, win_issues = self._paginate_window(
                full_items=interleaved,
                origin_has_more=origin_more,
                window_cap=WINDOW_CAP_SEARCH,
                offset=0,
                limit=page.limit,
                snapshot_key=snap_key,
                op="search_aggregated",
                section="search",
                scope=ctx.scope,
                params_h=p_hash,
            )
            return Result[Search](
                schema_version=1,
                data=Search(items=items, next_cursor=next_cur),
                partial=base_res.partial or win_partial,
                issues=list(base_res.issues) + win_issues,
                fetched_at=base_res.fetched_at,
                freshness=base_res.freshness,
            )
        return base_res

    async def artist(self, provider_id: str, ctx: Ctx, id: str, page: PageSpec) -> Result[ArtistDetail]:
        prov = self.registry.get(provider_id)
        self._assert_operation(prov.descriptor, "artist")
        aid = validate_opaque_id(id)
        return await self._execute_cached(
            provider_id=prov.descriptor.provider,
            ctx=ctx,
            op="artist",
            entity_or_query=aid,
            filter_name="all",
            limit=page.limit,
            cursor=page.cursor,
            section="artist",
            fetcher=lambda: prov.artist(ctx, aid, page),
        )

    async def artist_section(
        self,
        provider_id: str,
        ctx: Ctx,
        id: str,
        section: ArtistSection,
        page: PageSpec,
    ) -> Result[Page[Item]]:
        prov = self.registry.get(provider_id)
        self._assert_operation(prov.descriptor, "artist")
        aid = validate_opaque_id(id)
        return await self._execute_cached(
            provider_id=prov.descriptor.provider,
            ctx=ctx,
            op="artist_section",
            entity_or_query=f"{aid}:{section}",
            filter_name=section,
            limit=page.limit,
            cursor=page.cursor,
            section=section,
            fetcher=lambda: prov.artist_section(ctx, aid, section, page),
        )

    async def collection_manifest(
        self, provider_id: str, ctx: Ctx, kind: Literal["album", "playlist"], entity_id: str,
        page: PageSpec, *, refresh: bool = False,
    ) -> Result[AlbumDetail] | Result[PlaylistDetail]:
        self._assert_not_safe_mode()
        if refresh and page.cursor:
            raise CatalogInvalidArgumentError()
        provider = self.registry.get(provider_id)
        self._assert_operation(provider.descriptor, kind)
        self._check_provider_suspension(provider_id)
        fetch = getattr(provider, "collection_manifest", None)
        if fetch is None:
            raise CatalogCapabilityError()
        result = await fetch(ctx, kind, validate_opaque_id(entity_id), page)
        self._assert_not_safe_mode()
        if not result.data.manifest or ctx.safety_generation != self.cache.safety_generation:
            raise CatalogCursorExpiredError()
        return result

    async def verify_collection(
        self, provider_id: str, ctx: Ctx, kind: Literal["album", "playlist"], entity_id: str,
        request: VerificationRequest,
    ) -> VerificationResponse:
        self._assert_not_safe_mode()
        provider = self.registry.get(provider_id)
        self._assert_operation(provider.descriptor, kind)
        self._check_provider_suspension(provider_id)
        verify = getattr(provider, "verify_collection", None)
        if verify is None:
            raise CatalogCapabilityError()
        result = await verify(ctx, kind, validate_opaque_id(entity_id), request)
        self._assert_not_safe_mode()
        if ctx.safety_generation != self.cache.safety_generation:
            raise CatalogCursorExpiredError()
        if (result.session_id != request.session_id or result.revision != request.revision or
                [item.entry_id for item in result.updates] != request.entry_ids):
            raise CatalogUpstreamInvalidError()
        return result

    async def album(
        self,
        provider_id: str,
        ctx: Ctx,
        id: str,
        page: PageSpec,
        *,
        refresh: bool = False,
    ) -> Result[AlbumDetail]:
        prov = self.registry.get(provider_id)
        self._assert_operation(prov.descriptor, "album")
        aid = validate_opaque_id(id)

        def _call_album() -> Awaitable[Result[AlbumDetail]]:
            if refresh and "refresh" in inspect.signature(prov.album).parameters:
                return prov.album(ctx, aid, page, refresh=True)  # type: ignore[call-arg]
            return prov.album(ctx, aid, page)

        return await self._execute_cached(
            provider_id=prov.descriptor.provider,
            ctx=ctx,
            op="album",
            entity_or_query=aid,
            filter_name="albums",
            limit=page.limit,
            cursor=page.cursor,
            section="album",
            fetcher=_call_album,
            bypass_cache=refresh,
        )

    async def song(self, provider_id: str, ctx: Ctx, id: str) -> Result[Song]:
        prov = self.registry.get(provider_id)
        self._assert_operation(prov.descriptor, "song")
        song_id = validate_opaque_id(id)
        return await self._execute_cached(
            provider_id=prov.descriptor.provider,
            ctx=ctx,
            op="song",
            entity_or_query=song_id,
            filter_name="songs",
            limit=1,
            cursor=None,
            section="song",
            fetcher=lambda: prov.song(ctx, song_id),
        )

    @staticmethod
    def _build_playlist_page_result(
        *,
        base_res: Result[PlaylistDetail],
        items: list[Entry],
        next_cur: str | None,
        page_partial: bool,
        page_issues: list[Issue],
        origin_incomplete: bool,
    ) -> Result[PlaylistDetail]:
        merged_issues: list[Issue] = []
        seen_keys: set[tuple[str, str, bool]] = set()
        has_window_limit = False
        for iss in list(base_res.issues) + list(page_issues):
            if iss.code == "catalog_window_limit":
                if has_window_limit:
                    continue
                has_window_limit = True
                iss = Issue(section="playlist", code="catalog_window_limit", retryable=False)
            key = (iss.section, iss.code, iss.retryable)
            if key in seen_keys:
                continue
            seen_keys.add(key)
            merged_issues.append(iss)

        if origin_incomplete:
            has_incomplete_marker = any(
                i.code in ("catalog_window_limit", "catalog_validation_limit") or i.retryable
                for i in merged_issues
            )
            if not has_incomplete_marker:
                merged_issues.append(Issue(section="playlist", code="catalog_window_limit", retryable=False))

        playlist_obj = (
            base_res.data.playlist.model_copy(update={"track_count": None})
            if origin_incomplete
            else base_res.data.playlist
        )
        return Result[PlaylistDetail](
            schema_version=1,
            data=PlaylistDetail(
                playlist=playlist_obj,
                description=base_res.data.description,
                entries=Page[Entry](items=items, next_cursor=next_cur),
            ),
            partial=base_res.partial or page_partial or origin_incomplete,
            issues=merged_issues,
            fetched_at=base_res.fetched_at,
            freshness=base_res.freshness,
        )

    def _build_resumable_playlist_page_result(
        self,
        *,
        session: Any,
        offset: int,
        limit: int,
        snapshot_key: str,
        base_cache_key: str,
        plid: str,
        scope: str,
        params_h: str,
        step_had_retryable_error: bool,
        made_progress: bool,
    ) -> Result[PlaylistDetail]:
        has_pending = session.verified_up_to_index < len(session.raw_rows)
        capped_accepted: list[Entry] = list(session.accepted_entries[:WINDOW_CAP_PLAYLIST])
        hit_window_cap = len(session.accepted_entries) > WINDOW_CAP_PLAYLIST or (
            session.origin_has_more and len(capped_accepted) >= WINDOW_CAP_PLAYLIST
        )
        page_items = capped_accepted[offset : offset + limit]
        next_offset = offset + len(page_items)

        can_advance_more = (next_offset < len(capped_accepted)) or (
            has_pending and len(capped_accepted) < WINDOW_CAP_PLAYLIST
        )
        stalled_on_error = step_had_retryable_error and not made_progress and len(page_items) == 0

        if can_advance_more and not stalled_on_error:
            next_cursor: str | None = self.cache.issue_cursor(
                snapshot_key=snapshot_key,
                offset=next_offset,
                op="playlist",
                section=plid,
                scope=scope,
                params_hash=params_h,
            )
        else:
            next_cursor = None

        fetched_at = getattr(session, "fetched_at", None) or utc_rfc3339_now()

        if has_pending and next_cursor is not None:
            issues: list[Issue] = []
            if session.legitimately_filtered_positions:
                issues.append(Issue(section="playlist", code="catalog_mixed_collection_filtered", retryable=False))
            if session.origin_window_limited:
                issues.append(Issue(section="playlist", code="catalog_window_limit", retryable=False))
            if step_had_retryable_error or session.browse_incomplete:
                issues.append(Issue(section="playlist", code="catalog_validation_limit", retryable=True))
            playlist_obj = session.playlist.model_copy(update={"track_count": None})
            return Result[PlaylistDetail](
                schema_version=1,
                data=PlaylistDetail(
                    playlist=playlist_obj,
                    description=session.description,
                    entries=Page[Entry](items=page_items, next_cursor=next_cursor),
                ),
                partial=bool(issues),
                issues=issues,
                fetched_at=fetched_at,
                freshness="fresh",
            )

        # Finalized (all raw_rows verified, or window cap reached, or stalled on error)
        effective_window_limited = bool(session.origin_window_limited or hit_window_cap)
        effective_incomplete = bool(
            session.browse_incomplete
            or step_had_retryable_error
            or (has_pending and next_cursor is None and not effective_window_limited)
        )
        final_issues: list[Issue] = []
        if session.legitimately_filtered_positions:
            final_issues.append(Issue(section="playlist", code="catalog_mixed_collection_filtered", retryable=False))
        if effective_window_limited:
            final_issues.append(Issue(section="playlist", code="catalog_window_limit", retryable=False))
        if effective_incomplete:
            final_issues.append(Issue(section="playlist", code="catalog_validation_limit", retryable=True))
        if not capped_accepted and not effective_incomplete and not effective_window_limited and not has_pending:
            final_issues.append(Issue(section="playlist", code="catalog_no_verified_music", retryable=False))

        origin_has_more_effective = bool(session.origin_has_more or hit_window_cap)
        if (
            not origin_has_more_effective
            and not effective_incomplete
            and not effective_window_limited
            and not has_pending
            and len(session.legitimately_filtered_positions) == 0
        ):
            track_count: int | None = len(capped_accepted)
        else:
            track_count = None

        final_partial = bool(final_issues) or effective_window_limited or origin_has_more_effective or effective_incomplete
        playlist_obj = session.playlist.model_copy(update={"track_count": track_count})

        # Populate base cache once verification completes cleanly without retryable issues
        if not has_pending and not effective_incomplete and not any(i.retryable for i in final_issues):
            finalized_res = Result[PlaylistDetail](
                schema_version=1,
                data=PlaylistDetail(
                    playlist=playlist_obj,
                    description=session.description,
                    entries=Page[Entry](
                        items=capped_accepted,
                        next_cursor="__origin_has_more__" if origin_has_more_effective else None,
                    ),
                ),
                partial=final_partial,
                issues=list(final_issues),
                fetched_at=fetched_at,
                freshness="fresh",
            )
            self.cache.put_snapshot(base_cache_key, finalized_res, ttl_s=OP_TTL_SECONDS["playlist"])

        return Result[PlaylistDetail](
            schema_version=1,
            data=PlaylistDetail(
                playlist=playlist_obj,
                description=session.description,
                entries=Page[Entry](items=page_items, next_cursor=next_cursor),
            ),
            partial=final_partial,
            issues=final_issues,
            fetched_at=fetched_at,
            freshness="fresh",
        )

    async def playlist(self, provider_id: str, ctx: Ctx, id: str, page: PageSpec) -> Result[PlaylistDetail]:
        prov = self.registry.get(provider_id)
        self._assert_operation(prov.descriptor, "playlist")
        plid = validate_opaque_id(id)
        pid = prov.descriptor.provider
        p_hash = _params_hash(pid, ctx.locale, ctx.market, plid, page.limit)

        if page.cursor:
            self._assert_not_safe_mode()
            rec = self.cache.resolve_cursor(
                page.cursor,
                op="playlist",
                section=plid,
                scope=ctx.scope,
                params_hash=p_hash,
            )
            snap = self.cache.get_snapshot_for_cursor(rec.snapshot_key)
            if snap is None:
                raise CatalogCursorExpiredError("catalog_cursor_expired")
            if isinstance(snap, _ResumablePlaylistSnapshot):
                session = snap.session
                target_count = min(WINDOW_CAP_PLAYLIST, rec.offset + page.limit)
                step_err = False
                made_progress = True
                if len(session.accepted_entries) < target_count and session.verified_up_to_index < len(session.raw_rows):
                    start_gen = self.cache.safety_generation
                    self._check_provider_suspension(pid)
                    async with session.lock:
                        if len(session.accepted_entries) < target_count and session.verified_up_to_index < len(session.raw_rows):
                            before_idx = session.verified_up_to_index
                            slot = self._get_slot(pid, ctx.scope)
                            async with slot:
                                _, step_err = await prov.advance_playlist_session(  # type: ignore[attr-defined]
                                    session,
                                    ctx,
                                    target_accepted_count=target_count,
                                    max_validation_details=MAX_VALIDATION_DETAILS_PER_CALL,
                                )
                            made_progress = session.verified_up_to_index > before_idx
                    self._assert_not_safe_mode()
                    if self.cache.safety_generation != start_gen:
                        raise CatalogSafeModeError("music_unclassified_in_safe_mode")
                return self._build_resumable_playlist_page_result(
                    session=session,
                    offset=rec.offset,
                    limit=page.limit,
                    snapshot_key=rec.snapshot_key,
                    base_cache_key=snap.base_cache_key,
                    plid=plid,
                    scope=ctx.scope,
                    params_h=p_hash,
                    step_had_retryable_error=step_err,
                    made_progress=made_progress,
                )

            base_entries, origin_more, base_res = snap
            items, next_cur, partial, issues = self._paginate_window(
                full_items=base_entries,
                origin_has_more=origin_more,
                window_cap=WINDOW_CAP_PLAYLIST,
                offset=rec.offset,
                limit=page.limit,
                snapshot_key=rec.snapshot_key,
                op="playlist",
                section=plid,
                scope=ctx.scope,
                params_h=p_hash,
            )
            return self._build_playlist_page_result(
                base_res=base_res,
                items=items,
                next_cur=next_cur,
                page_partial=partial,
                page_issues=issues,
                origin_incomplete=origin_more or len(base_entries) > WINDOW_CAP_PLAYLIST,
            )

        base_cache_key = _cache_key(
            provider=pid,
            scope=ctx.scope,
            locale=ctx.locale,
            market=ctx.market,
            op="playlist",
            entity_or_query=plid,
            filter_name="playlists",
            limit=WINDOW_CAP_PLAYLIST,
        )
        supports_resumable = callable(getattr(prov, "open_playlist_session", None)) and callable(
            getattr(prov, "advance_playlist_session", None)
        )
        if supports_resumable:
            self._assert_not_safe_mode()
            cached = self.cache.get_fresh(base_cache_key)
            if cached is None:
                neg_err = self.cache.get_negative(base_cache_key)
                if neg_err is not None:
                    raise neg_err
                self._check_provider_suspension(pid)
                start_gen = self.cache.safety_generation
                slot = self._get_slot(pid, ctx.scope)
                async with slot:
                    session = await prov.open_playlist_session(ctx, plid, window_cap=WINDOW_CAP_PLAYLIST)  # type: ignore[attr-defined]
                    if session is not None:
                        before_idx = session.verified_up_to_index
                        _, step_err = await prov.advance_playlist_session(  # type: ignore[attr-defined]
                            session,
                            ctx,
                            target_accepted_count=min(WINDOW_CAP_PLAYLIST, page.limit),
                            max_validation_details=MAX_VALIDATION_DETAILS_PER_CALL,
                        )
                        made_progress = session.verified_up_to_index > before_idx
                self._assert_not_safe_mode()
                if self.cache.safety_generation != start_gen:
                    raise CatalogSafeModeError("music_unclassified_in_safe_mode")
                if session is not None:
                    has_pending = session.verified_up_to_index < len(session.raw_rows)
                    snap_key = f"win|playlist|{pid}|{ctx.scope}|{plid}|{p_hash}"
                    if has_pending or len(session.accepted_entries) > page.limit or session.origin_has_more:
                        self.cache.put_snapshot(
                            snap_key,
                            _ResumablePlaylistSnapshot(session=session, base_cache_key=base_cache_key),
                            ttl_s=OP_TTL_SECONDS["playlist"],
                        )
                    return self._build_resumable_playlist_page_result(
                        session=session,
                        offset=0,
                        limit=page.limit,
                        snapshot_key=snap_key,
                        base_cache_key=base_cache_key,
                        plid=plid,
                        scope=ctx.scope,
                        params_h=p_hash,
                        step_had_retryable_error=step_err,
                        made_progress=made_progress,
                    )

        def _fetch_playlist() -> Awaitable[Result[PlaylistDetail]]:
            pl_params = inspect.signature(prov.playlist).parameters
            kwargs: dict[str, Any] = {}
            if "window_cap" in pl_params:
                kwargs["window_cap"] = WINDOW_CAP_PLAYLIST
            if supports_resumable and "skip_innertube" in pl_params:
                kwargs["skip_innertube"] = True
            return prov.playlist(ctx, plid, PageSpec(limit=50, cursor=None), **kwargs)  # type: ignore[call-arg]

        res = await self._execute_cached(
            provider_id=pid,
            ctx=ctx,
            op="playlist",
            entity_or_query=plid,
            filter_name="playlists",
            limit=WINDOW_CAP_PLAYLIST,
            cursor=None,
            section="playlist",
            fetcher=_fetch_playlist,
        )

        all_entries = list(res.data.entries.items)
        origin_more = res.data.entries.next_cursor is not None
        if len(all_entries) > page.limit or len(all_entries) > WINDOW_CAP_PLAYLIST or origin_more:
            snap_key = f"win|playlist|{pid}|{ctx.scope}|{plid}|{p_hash}"
            self.cache.put_snapshot(
                snap_key,
                (all_entries, origin_more, res),
                ttl_s=OP_TTL_SECONDS["playlist"],
            )
            items, next_cur, partial, issues = self._paginate_window(
                full_items=all_entries,
                origin_has_more=origin_more,
                window_cap=WINDOW_CAP_PLAYLIST,
                offset=0,
                limit=page.limit,
                snapshot_key=snap_key,
                op="playlist",
                section=plid,
                scope=ctx.scope,
                params_h=p_hash,
            )
            return self._build_playlist_page_result(
                base_res=res,
                items=items,
                next_cur=next_cur,
                page_partial=partial,
                page_issues=issues,
                origin_incomplete=origin_more or len(all_entries) > WINDOW_CAP_PLAYLIST,
            )
        return res

    async def radio(self, provider_id: str, ctx: Ctx, song_id: str, page: PageSpec) -> Result[Radio]:
        prov = self.registry.get(provider_id)
        self._assert_operation(prov.descriptor, "radio")
        sid = validate_opaque_id(song_id)
        pid = prov.descriptor.provider
        p_hash = _params_hash(pid, ctx.locale, ctx.market, sid, page.limit)

        if page.cursor:
            self._assert_not_safe_mode()
            rec = self.cache.resolve_cursor(
                page.cursor,
                op="radio",
                section="radio",
                scope=ctx.scope,
                params_hash=p_hash,
            )
            snap = self.cache.get_snapshot_for_cursor(rec.snapshot_key)
            if snap is None:
                raise CatalogCursorExpiredError("catalog_cursor_expired")
            base_items, origin_more, base_res = snap
            items, next_cur, partial, issues = self._paginate_window(
                full_items=base_items,
                origin_has_more=origin_more,
                window_cap=WINDOW_CAP_RADIO,
                offset=rec.offset,
                limit=page.limit,
                snapshot_key=rec.snapshot_key,
                op="radio",
                section="radio",
                scope=ctx.scope,
                params_h=p_hash,
            )
            return Result[Radio](
                schema_version=1,
                data=Radio(items=items, next_cursor=next_cur),
                partial=base_res.partial or partial,
                issues=list(base_res.issues) + issues,
                fetched_at=base_res.fetched_at,
                freshness=base_res.freshness,
            )

        async def _fetch() -> Result[Radio]:
            res = await prov.radio(ctx, sid, page)
            # Exclude seed song and deduplicate by full ref tuple
            seen_keys: set[tuple[str, str, str]] = {(pid, "song", sid)}
            deduped: list[Song] = []
            for song in res.data.items:
                k = song.ref.key()
                if k in seen_keys:
                    continue
                seen_keys.add(k)
                deduped.append(song)
            return Result[Radio](
                schema_version=1,
                data=Radio(items=deduped, next_cursor=res.data.next_cursor),
                partial=res.partial,
                issues=list(res.issues),
                fetched_at=res.fetched_at,
                freshness=res.freshness,
            )

        res = await self._execute_cached(
            provider_id=pid,
            ctx=ctx,
            op="radio",
            entity_or_query=sid,
            filter_name="songs",
            limit=page.limit,
            cursor=None,
            section="radio",
            fetcher=_fetch,
        )

        if len(res.data.items) > page.limit or len(res.data.items) > WINDOW_CAP_RADIO:
            snap_key = f"win|radio|{pid}|{ctx.scope}|{p_hash}"
            origin_more = res.data.next_cursor is not None
            self.cache.put_snapshot(
                snap_key,
                (list(res.data.items), origin_more, res),
                ttl_s=OP_TTL_SECONDS["radio"],
            )
            items, next_cur, partial, issues = self._paginate_window(
                full_items=list(res.data.items),
                origin_has_more=origin_more,
                window_cap=WINDOW_CAP_RADIO,
                offset=0,
                limit=page.limit,
                snapshot_key=snap_key,
                op="radio",
                section="radio",
                scope=ctx.scope,
                params_h=p_hash,
            )
            return Result[Radio](
                schema_version=1,
                data=Radio(items=items, next_cursor=next_cur),
                partial=res.partial or partial,
                issues=list(res.issues) + issues,
                fetched_at=res.fetched_at,
                freshness=res.freshness,
            )
        return res

    async def podcast(self, provider_id: str, ctx: Ctx, id: str, page: PageSpec) -> Result[PodcastDetail]:
        prov = self.registry.get_podcast(provider_id)
        self._assert_operation(prov.descriptor, "podcast")
        pid = validate_opaque_id(id)
        return await self._execute_cached(
            provider_id=prov.descriptor.provider,
            ctx=ctx,
            op="podcast",
            entity_or_query=pid,
            filter_name="podcasts",
            limit=page.limit,
            cursor=page.cursor,
            section="podcast",
            fetcher=lambda: prov.podcast(ctx, pid, page),
        )

    async def episode(self, provider_id: str, ctx: Ctx, id: str) -> Result[Episode]:
        prov = self.registry.get_podcast(provider_id)
        self._assert_operation(prov.descriptor, "episode")
        eid = validate_opaque_id(id)
        return await self._execute_cached(
            provider_id=prov.descriptor.provider,
            ctx=ctx,
            op="episode",
            entity_or_query=eid,
            filter_name="episodes",
            limit=1,
            cursor=None,
            section="episode",
            fetcher=lambda: prov.episode(ctx, eid),
        )


__all__ = [
    "CHARTS_STALE_FALLBACK_MAX_AGE_S",
    "CHARTS_TTL_S",
    "CURSOR_TTL_S",
    "CatalogCapabilityError",
    "CatalogCursorExpiredError",
    "CatalogError",
    "CatalogInvalidArgumentError",
    "CatalogNotFoundError",
    "CatalogProviderUnavailableError",
    "CatalogRateLimitedError",
    "CatalogSafeModeError",
    "CatalogSnapshotCache",
    "CatalogTimeoutError",
    "CatalogUpstreamInvalidError",
    "CollectionCandidateItem",
    "CollectionClassification",
    "Ctx",
    "MAX_CACHE_BYTES",
    "MAX_CACHE_SNAPSHOTS",
    "MAX_CARDS_PER_SHELF",
    "MAX_CONCURRENT_PER_PROVIDER_SCOPE",
    "MAX_QUEUED_PER_PROVIDER_SCOPE",
    "MAX_SHELVES_PER_PAGE",
    "MAX_VALIDATION_DETAILS_PER_CALL",
    "MusicCatalogEngine",
    "MusicCatalogProvider",
    "MusicCatalogRegistry",
    "OP_TTL_SECONDS",
    "PageSpec",
    "PodcastCatalogProvider",
    "TrackClassification",
    "TrackEvidence",
    "ValidationBudget",
    "WINDOW_CAP_COLLECTION",
    "WINDOW_CAP_PLAYLIST",
    "WINDOW_CAP_RADIO",
    "WINDOW_CAP_SEARCH",
    "classify_collection",
    "classify_track_evidence",
    "derive_playlist_entry_id",
]
