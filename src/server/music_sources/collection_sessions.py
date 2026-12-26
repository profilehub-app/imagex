"""Scoped browse snapshots. Playback evidence is resolved independently of page delivery."""
from __future__ import annotations

import asyncio
from collections import OrderedDict
from contextlib import AsyncExitStack
from weakref import WeakValueDictionary
from dataclasses import dataclass, field, replace
import hashlib
import logging
import secrets
import re
from tempfile import TemporaryFile
import time
from typing import Any

import httpx
from pydantic import BaseModel

from ..music_catalog_engine import (
    CatalogCursorExpiredError, CatalogError, CatalogInvalidArgumentError,
    CatalogProviderUnavailableError, CatalogRateLimitedError, CatalogUpstreamInvalidError,
    Ctx, PageSpec, CURSOR_TTL_S, MAX_CACHE_BYTES, MAX_CACHE_SNAPSHOTS,
    MAX_CONCURRENT_PER_PROVIDER_SCOPE, MAX_QUEUED_PER_PROVIDER_SCOPE, WINDOW_CAP_PLAYLIST,
    DEFAULT_RESPONSE_BUDGET_S,
)
from ..music_catalog_models import (
    Album, AlbumDetail, AlbumRef, AlbumRow, Art, ArtOwner, Credit, Entry, Issue, Manifest, Page,
    Playlist, PlaylistDetail, PlaylistRef, Resolution, Result, Song, SongRef, VerificationRequest,
    VerificationResponse, VerificationUpdate, VerifiedAudio,
)
from . import ytmusic_innertube as yt
from .album_audio_matcher import (
    AlbumTrackCandidate, ExpectedAlbumTrack, decide_catalog_audio, matches_catalog_title, official_track_title,
)

ATV = "MUSIC_VIDEO_TYPE_ATV"
OMV = "MUSIC_VIDEO_TYPE_OMV"
PROVIDER = yt.PROVIDER_ID
MAX_EMPTY_CONTINUATIONS = 2
MAX_EDITION_LOOKUPS = 4


class SourceRow(BaseModel):
    position: int
    entry_id: str
    source_occurrence_id: str | None
    source_id: str
    source_type: str | None
    watch_list: str | None
    title: str
    credits: list[Credit]
    album: AlbumRef | None
    duration_ms: int | None
    explicit: bool | None
    art: Art | None
    art_owner: ArtOwner | None
    disc: int | None
    track: int | None

    def expected(self) -> ExpectedAlbumTrack:
        return ExpectedAlbumTrack(
            title=self.title, artists=tuple(c.name for c in self.credits),
            primary_artist_id=artist_id(self.credits), album_id=self.album.id if self.album else None,
            expected_duration_ms=self.duration_ms if self.source_type == ATV else None,
            video_duration_ms=self.duration_ms if self.source_type == OMV else None,
            explicit=self.explicit, source_id=self.source_id, source_type=self.source_type,
        )

    def pending(self) -> VerificationUpdate:
        return VerificationUpdate(
            entry_id=self.entry_id, position=self.position, art_owner=self.art_owner,
            resolution=Resolution(status="pending", audio=None, seq=0, reason=None),
            song=Song(ref=SongRef(provider=PROVIDER, id="pending_" + self.entry_id), title=self.title,
                      artists=self.credits, explicit=self.explicit, album=self.album, art=self.art,
                      duration_ms=self.duration_ms if self.source_type == ATV or self.track else None,
                      available=False, unavailable_reason="audio_pending"),
        )


def artist_id(credits):
    if not credits or not credits[0].artist:
        return None
    value = credits[0].artist.id
    # Locally generated navigation slugs are not provider artist IDs.
    return None if value == yt._artist_slug(credits[0].name) else value


def parse_header(data, kind, entity_id, register_art, remember_artist):
    layout = (data.get("contents") or {}).get("twoColumnBrowseResultsRenderer") or {}
    tab = (layout.get("tabs") or [{}])[0].get("tabRenderer") or {}
    sections = ((tab.get("content") or {}).get("sectionListRenderer") or {}).get("contents") or []
    header = next((s["musicResponsiveHeaderRenderer"] for s in sections if s.get("musicResponsiveHeaderRenderer")),
                  (data.get("header") or {}).get("musicDetailHeaderRenderer") or {})
    title = yt._runs_text(header.get("title"))
    if not title:
        raise CatalogUpstreamInvalidError()
    cover = yt._extract_best_thumb(header.get("thumbnail"), "cover", register_art)
    if kind == "playlist":
        return Playlist(ref=PlaylistRef(provider=PROVIDER, id=entity_id), title=title, art=cover,
                        owner_name=yt._runs_text(header.get("straplineTextOne")) or None)
    runs = [r for name in ("straplineTextOne", "subtitle") for r in (header.get(name) or {}).get("runs", [])]
    credits, _, _, year, release_type = yt._extract_credits_and_album_from_runs(runs, remember_artist)
    return Album(ref=AlbumRef(provider=PROVIDER, id=entity_id), title=title, art=cover, artists=credits,
                 year=year, release_type=release_type, explicit=yt._extract_explicit(header))


def parse_page(data, collection, revision, offset, disc_counts, register_art, remember_artist, continuation):
    is_album = isinstance(collection, Album)
    counts = dict(disc_counts)
    if is_album:
        groups, token = yt._extract_album_shelf_groups_and_token(
            data, is_continuation=continuation, current_disc=max(counts, default=1))
    else:
        items, token = yt._extract_playlist_browse_items_and_token(data, is_continuation=continuation, tracks_only=True)
        groups = [(None, items)]
    rows = []
    for disc, renderers in groups:
        for renderer in renderers:
            flex = [(col.get("musicResponsiveListItemFlexColumnRenderer") or {}).get("text") or {}
                    for col in renderer.get("flexColumns") or []]
            fixed = [(col.get("musicResponsiveListItemFixedColumnRenderer") or {}).get("text") or {}
                     for col in renderer.get("fixedColumns") or []]
            title = yt._runs_text(flex[0]) if flex else ""
            if not title:
                raise CatalogUpstreamInvalidError("catalog_manifest_gap")
            vid, vtype, watch = yt._extract_playlist_item_watch_fields(renderer, flex[0].get("runs") or [])
            item = renderer.get("playlistItemData") or {}
            if item.get("videoId") and vid != item["videoId"]:
                vid, vtype, watch = item["videoId"], None, None
            runs = [r for col in flex[1:] + fixed for r in col.get("runs") or [] if isinstance(r, dict)]
            credits, album, duration, _, _ = yt._extract_credits_and_album_from_runs(runs, remember_artist)
            art = owner = track = None
            if is_album:
                if album and album != collection.ref:
                    raise CatalogUpstreamInvalidError("catalog_edition_changed")
                album = collection.ref
                credits = credits or collection.artists
                counts[disc] = track = counts.get(disc, 0) + 1
                if collection.art:
                    art = collection.art
                    owner = ArtOwner(kind="edition", provider=PROVIDER, id=album.id, edition_id=album.id)
            if not art and vtype == ATV and vid:
                art = yt._extract_best_thumb(renderer.get("thumbnail"), "cover", register_art)
                if art:
                    owner = ArtOwner(kind="recording", provider=PROVIDER, id=vid, edition_id=album.id if album else None)
            position = offset + len(rows) + 1
            stable = str(item.get("playlistSetVideoId") or "").strip() or None
            identity = (collection.ref.kind, collection.ref.id, stable or (revision, position, vid))
            entry_id = hashlib.sha256(repr(identity).encode()).hexdigest()
            rows.append(SourceRow(position=position, entry_id=entry_id, source_occurrence_id=stable,
                                  source_id=vid or "", source_type=vtype, watch_list=watch,
                                  credits=credits, album=album, duration_ms=duration, title=title,
                                  explicit=yt._extract_explicit(renderer), disc=disc, track=track,
                                  art=art, art_owner=owner))
    return rows, token, counts


@dataclass
class Session:
    key: tuple
    session_id: str = field(default_factory=lambda: secrets.token_urlsafe(24))
    revision: str = field(default_factory=lambda: secrets.token_urlsafe(24))
    expires: float = field(default_factory=lambda: time.monotonic() + CURSOR_TTL_S)
    collection: Playlist | Album | None = None
    counts: dict = field(default_factory=dict)
    token: str | None = None
    seen_tokens: set = field(default_factory=set)
    cursor: str | None = None
    published: int = 0
    pages: OrderedDict = field(default_factory=OrderedDict)
    positions: list[str] = field(default_factory=list)
    index: dict = field(default_factory=dict)
    updates: dict = field(default_factory=dict)
    page_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    verification_locks: WeakValueDictionary = field(default_factory=WeakValueDictionary)
    spool: Any = field(default_factory=lambda: TemporaryFile(mode="w+b"))
    size: int = 0

    def read(self, key, index):
        pos, size = index[key]
        self.spool.seek(pos)
        return self.spool.read(size)

    def store(self, objects):
        chunks = [value.model_dump_json().encode() for value in objects]
        if self.size + sum(map(len, chunks)) > MAX_CACHE_BYTES:
            raise CatalogProviderUnavailableError("catalog_window_limit")
        self.spool.seek(self.size)
        locations = {}
        for obj, data in zip(objects, chunks):
            locations[obj.entry_id] = (self.spool.tell(), len(data))
            self.spool.write(data)
        self.size = self.spool.tell()
        return locations

    def row(self, entry_id):
        return SourceRow.model_validate_json(self.read(entry_id, self.index))

    def update(self, entry_id):
        if entry_id in self.updates:
            return VerificationUpdate.model_validate_json(self.read(entry_id, self.updates))
        return None


class CollectionSessions:
    def __init__(self, register_art, remember_artist):
        self.register_art = register_art
        self.remember_artist = remember_artist
        self.sessions: OrderedDict[str, Session] = OrderedDict()
        self.bindings: OrderedDict[str, tuple] = OrderedDict()
        self.browse_slots = asyncio.Semaphore(MAX_CONCURRENT_PER_PROVIDER_SCOPE)
        self.audio_slots = asyncio.Semaphore(MAX_CONCURRENT_PER_PROVIDER_SCOPE)
        self.waiting = 0
        self.editions = OrderedDict()
        self.proofs = OrderedDict()
        self.edition_locks = [asyncio.Lock() for _ in range(16)]

    @staticmethod
    def proof_key(ctx, row):
        return (ctx, row.source_id, row.source_type, row.title, row.album.id if row.album else None,
                row.watch_list, row.source_occurrence_id, row.duration_ms, row.explicit,
                tuple((credit.name, credit.artist.id if credit.artist else None) for credit in row.credits))

    def reuse_proof(self, ctx, row):
        key = self.proof_key(ctx, row)
        cached = self.proofs.get(key)
        if not cached or cached[0] <= time.monotonic():
            self.proofs.pop(key, None)
            return None
        self.proofs.move_to_end(key)
        updated = cached[1].model_copy(deep=True)
        updated.entry_id, updated.position = row.entry_id, row.position
        updated.resolution.seq = 1
        updated.resolution.audio.binding_id = secrets.token_urlsafe(24)
        self.bind_audio(ctx, updated)
        return updated

    def bind_audio(self, ctx, update):
        audio = update.resolution.audio
        if not audio:
            return
        self.bindings[audio.binding_id] = (time.monotonic() + CURSOR_TTL_S, ctx, update.entry_id, audio)
        while len(self.bindings) > MAX_CACHE_SNAPSHOTS * WINDOW_CAP_PLAYLIST:
            self.bindings.popitem(last=False)

    def prune(self):
        now = time.monotonic()
        for sid, session in list(self.sessions.items()):
            if session.expires <= now and not (session.page_lock.locked() or session.verification_locks):
                self.sessions.pop(sid).spool.close()
        while self.bindings and next(iter(self.bindings.values()))[0] <= now:
            self.bindings.popitem(last=False)

    def close(self) -> None:
        for session in list(self.sessions.values()):
            try:
                session.spool.close()
            except Exception:
                pass
        self.sessions.clear()
        self.bindings.clear()

    def lookup(self, key, sid):
        self.prune()
        session = self.sessions.get(sid)
        if not session or session.key != key:
            raise CatalogCursorExpiredError()
        session.expires = time.monotonic() + CURSOR_TTL_S
        self.sessions.move_to_end(sid)
        return session

    def authorized_audio(self, binding_id, scope, generation, song_id=None):
        record = self.bindings.get(binding_id)
        if not record or record[0] <= time.monotonic():
            raise CatalogCursorExpiredError()
        _, ctx, _, audio = record
        if (ctx.scope != scope or ctx.safety_generation != generation or
                song_id is not None and song_id != audio.id):
            raise CatalogCursorExpiredError()
        return audio

    async def request(self, endpoint, body, ctx, *, verification=False):
        if self.waiting >= MAX_QUEUED_PER_PROVIDER_SCOPE:
            raise CatalogRateLimitedError(retry_after=1)
        self.waiting += 1
        try:
            async with asyncio.timeout(DEFAULT_RESPONSE_BUDGET_S):
                async with self.audio_slots if verification else self.browse_slots:
                    return await yt._innertube_post(endpoint, body, ctx)
        except httpx.HTTPStatusError as exc:
            if exc.response.status_code == 429:
                delay = exc.response.headers.get("retry-after", "")
                raise CatalogRateLimitedError(retry_after=int(delay) if delay.isdigit() else 1) from exc
            raise CatalogProviderUnavailableError() from exc
        except (TimeoutError, httpx.HTTPError, ValueError) as exc:
            raise CatalogProviderUnavailableError() from exc
        finally:
            self.waiting -= 1

    async def browse(self, session):
        ctx, kind, entity_id, _ = session.key
        browse_id = entity_id
        if (kind == "playlist" and not entity_id.startswith("VL")) or entity_id.startswith("OLAK5uy_"):
            browse_id = "VL" + entity_id
        token = session.token
        visited = set()
        collection = session.collection
        for _ in range(MAX_EMPTY_CONTINUATIONS + 1):
            if token:
                visited.add(token)
            data = await self.request("browse", {"continuation": token} if token else {"browseId": browse_id}, ctx)
            collection = collection or parse_header(data, kind, entity_id, self.register_art, self.remember_artist)
            rows, following, counts = parse_page(data, collection, session.revision, len(session.positions),
                                                  session.counts, self.register_art, self.remember_artist, bool(token))
            if following and (following in session.seen_tokens or following in visited):
                raise CatalogUpstreamInvalidError("catalog_cursor_repeated")
            if not rows and following:
                token = following
                continue
            if not rows and (token or not _explicit_empty_shelf(data)):
                raise CatalogUpstreamInvalidError("catalog_manifest_gap")
            # Some album renderers omit the playlist on individual watch endpoints.
            # Only use a unique sibling shelf for discovery. The slot and edition
            # still have to match independently in cached_edition_track.
            if kind == "album":
                shelves = {r.watch_list for r in rows if self.edition_key(ctx, r)}
                if len(shelves) == 1:
                    shelf = next(iter(shelves))
                    for row in rows:
                        if not row.watch_list and row.source_occurrence_id:
                            row.watch_list = shelf
            ids = [row.entry_id for row in rows]
            if len(set(ids)) != len(ids) or any(i in session.index for i in ids):
                raise CatalogUpstreamInvalidError("catalog_manifest_changed")
            locations = session.store(rows)
            session.index.update(locations)
            session.positions.extend(ids)
            session.collection, session.counts, session.token = collection, counts, following
            session.seen_tokens.update(visited)
            return
        raise CatalogUpstreamInvalidError("catalog_manifest_gap")

    async def page(self, ctx: Ctx, kind: str, entity_id: str, page: PageSpec):
        key = (ctx, kind, entity_id, page.limit)
        if page.cursor:
            session = self.lookup(key, page.cursor.partition(".")[0])
        else:
            self.prune()
            if len(self.sessions) >= MAX_CACHE_SNAPSHOTS:
                idle = next((s for s in self.sessions.values()
                             if not s.page_lock.locked() and not s.verification_locks), None)
                if not idle:
                    raise CatalogRateLimitedError(retry_after=1)
                self.sessions.pop(idle.session_id).spool.close()
            session = Session(key)
            self.sessions[session.session_id] = session
        try:
            async with session.page_lock:
                if page.cursor in session.pages:
                    return session.pages[page.cursor]
                if page.cursor != session.cursor or page.cursor is None and session.published:
                    raise CatalogCursorExpiredError()
                if session.published == len(session.positions):
                    await self.browse(session)
                start = session.published
                end = min(len(session.positions), start + page.limit)
                finished = end == len(session.positions) and not session.token
                cursor = None if finished else session.session_id + "." + secrets.token_urlsafe(18)
                filtered = []
                items = []
                for eid in session.positions[start:end]:
                    row = session.row(eid)
                    if row.source_type in yt._PLAYLIST_EXCLUDED_VTYPES:
                        filtered.append(row.position)
                        continue
                    direct = row if row.source_type == ATV else self.cached_edition_track(ctx, row)
                    update = (await self.resolve(ctx, direct, 1) if direct else
                              self.reuse_proof(ctx, row) or row.pending())
                    if update.resolution.audio:
                        session.updates.update(session.store([update]))
                    fields = dict(entry_id=eid, position=row.position, song=update.song, resolution=update.resolution,
                                  art_owner=update.art_owner, catalog_source_id=row.source_id or None,
                                  source_occurrence_id=row.source_occurrence_id)
                    items.append(Entry(**fields) if kind == "playlist" else
                                 AlbumRow(**fields, disc_number=row.disc, track_number=row.track))
                total = None if session.token else len(session.positions)
                m = Manifest(session_id=session.session_id, revision=session.revision, first_position=start + 1,
                             through_position=end, filtered_positions=filtered, total_exact=total,
                             origin_exhausted=finished)
                collection = session.collection.model_copy(update={"track_count": total})
                if kind == "playlist":
                    detail = PlaylistDetail(playlist=collection, manifest=m,
                                            entries=Page[Entry](items=items, next_cursor=cursor))
                else:
                    detail = AlbumDetail(album=collection, manifest=m, total_discs=max(session.counts, default=1),
                                         release_date=str(collection.year) if collection.year else None,
                                         tracks=Page[AlbumRow](items=items, next_cursor=cursor))
                if filtered:
                    logging.getLogger(__name__).info("Collection %s positions %d-%d excluded by source type: %s",
                        kind, start + 1, end, [(i, session.row(session.positions[i - 1]).source_type) for i in filtered])
                issues = [Issue(section=kind, code="catalog_mixed_collection_filtered", retryable=False)] if filtered else []
                result = Result(data=detail, issues=issues)
                session.pages[page.cursor] = result
                session.published, session.cursor = end, cursor
                while len(session.pages) > max(1, WINDOW_CAP_PLAYLIST // page.limit):
                    session.pages.popitem(last=False)
                return result
        except BaseException:
            if not page.cursor:
                self.sessions.pop(session.session_id, None)
                session.spool.close()
            raise

    @staticmethod
    def edition_key(ctx, row):
        if (row.track and row.album and row.source_occurrence_id and
                re.fullmatch(r"OLAK5uy_[A-Za-z0-9_-]{10,100}", row.watch_list or "")):
            return ctx, row.album.id, row.watch_list
        return None

    def cached_edition_track(self, ctx, row):
        key = self.edition_key(ctx, row)
        cached = self.editions.get(key)
        if not cached or cached[0] <= time.monotonic():
            return None
        official = cached[1].get(row.source_occurrence_id)
        if (not official or official.album != row.album or official.watch_list != row.watch_list or
                official.source_type != ATV or not official.duration_ms or not row.duration_ms or
                not yt._VIDEO_ID_RE.fullmatch(official.source_id)):
            return None
        candidate = AlbumTrackCandidate(
            video_id=official.source_id, title=official.title, artists=tuple(c.name for c in official.credits),
            primary_artist_id=artist_id(official.credits), video_type=ATV, album_id=row.album.id,
            listed_in_edition=row.album.id, duration_ms=official.duration_ms, explicit=official.explicit)
        expected = replace(row.expected(), expected_duration_ms=row.duration_ms)
        if not decide_catalog_audio(expected, [candidate]).candidate:
            return None
        return row.model_copy(update={"source_id": official.source_id, "source_type": ATV,
                                     "duration_ms": official.duration_ms})

    async def edition_track(self, ctx, row):
        # An album and its audio shelf share playlistSetVideoId even when their videoIds differ.
        key = self.edition_key(ctx, row)
        if not key or row.source_type == ATV:
            return None
        async with self.edition_locks[hash(key) % len(self.edition_locks)]:
            cached = self.editions.get(key)
            if not cached or cached[0] <= time.monotonic():
                shelf = Playlist(ref=PlaylistRef(provider=PROVIDER, id="VL" + row.watch_list), title=row.album.id)
                slots = {}
                token = None
                seen = set()
                count = 0
                while True:
                    body = {"continuation": token} if token else {"browseId": shelf.ref.id}
                    data = await self.request("browse", body, ctx, verification=True)
                    tracks, token, _ = parse_page(data, shelf, row.album.id, count, {}, self.register_art,
                                                  self.remember_artist, bool(token))
                    for track in tracks:
                        sid = track.source_occurrence_id
                        if sid:
                            slots[sid] = track if sid not in slots else None
                    count += len(tracks)
                    if not token:
                        break
                    if not tracks or token in seen or len(seen) >= yt._ALBUM_MAX_BROWSE_PAGES:
                        raise CatalogUpstreamInvalidError("catalog_manifest_gap")
                    seen.add(token)
                if not count:
                    raise CatalogUpstreamInvalidError("catalog_manifest_gap")
                self.editions[key] = (time.monotonic() + CURSOR_TTL_S, slots)
                self.editions.move_to_end(key)
                while len(self.editions) > 1 and (len(self.editions) > MAX_CACHE_SNAPSHOTS or
                        sum(len(value[1]) for value in self.editions.values()) > WINDOW_CAP_PLAYLIST * 4):
                    self.editions.popitem(last=False)
            return self.cached_edition_track(ctx, row)

    async def verify(self, ctx, kind, entity_id, request: VerificationRequest):
        session = self.sessions.get(request.session_id)
        if not session:
            raise CatalogCursorExpiredError()
        session = self.lookup((ctx, kind, entity_id, session.key[3]), request.session_id)
        if request.revision != session.revision:
            raise CatalogError("catalog_manifest_changed", status_code=409)
        async with AsyncExitStack() as locks:
            if any(eid not in session.index for eid in request.entry_ids):
                raise CatalogInvalidArgumentError()
            # A click must not queue behind an unrelated batch. Acquire overlapping
            # occurrences in deterministic order and keep batch publication atomic.
            for eid in sorted(set(request.entry_ids)):
                await locks.enter_async_context(session.verification_locks.setdefault(eid, asyncio.Lock()))
            rows = [session.row(eid) for eid in request.entry_ids]
            if any(row.position > session.published or row.source_type in yt._PLAYLIST_EXCLUDED_VTYPES for row in rows):
                raise CatalogInvalidArgumentError()
            async def verify_one(row):
                previous = session.update(row.entry_id)
                if previous and previous.resolution.status == "unavailable":
                    return previous, False
                if previous and previous.resolution.audio:
                    binding = self.bindings.get(previous.resolution.audio.binding_id)
                    if binding and binding[0] > time.monotonic():
                        return previous, False
                seq = previous.resolution.seq + 1 if previous else 1
                try:
                    async with asyncio.timeout(DEFAULT_RESPONSE_BUDGET_S):
                        official = await self.edition_track(ctx, row)
                        update = await self.resolve(ctx, official or row, seq)
                except (TimeoutError, CatalogProviderUnavailableError, CatalogUpstreamInvalidError):
                    # A failed lookup must not discard successful siblings or poison the edition cache.
                    update = row.pending()
                    update.song.unavailable_reason = "playlist_audio_unconfirmed"
                    update.resolution = Resolution(status="retryable_error", seq=seq,
                                                   reason="incomplete_evidence", audio=None)
                if update.resolution.audio and row.source_occurrence_id:
                    key = self.proof_key(ctx, row)
                    self.proofs[key] = (time.monotonic() + CURSOR_TTL_S, update)
                    self.proofs.move_to_end(key)
                    while len(self.proofs) > WINDOW_CAP_PLAYLIST:
                        self.proofs.popitem(last=False)
                return update, True

            async with yt.verification_transport():
                tasks = [asyncio.create_task(verify_one(row)) for row in rows]
                try:
                    results = await asyncio.gather(*tasks)
                finally:
                    for task in tasks:
                        if not task.done():
                            task.cancel()
                    await asyncio.gather(*tasks, return_exceptions=True)
            updates = [item for item, _ in results]
            session.updates.update(session.store([item for item, changed in results if changed]))
            return VerificationResponse(session_id=session.session_id, revision=session.revision, updates=updates)

    async def resolve(self, ctx, row, seq):
        expected = row.expected()
        candidates = []
        sources = {}
        complete = True
        matched_art = {}
        if yt._VIDEO_ID_RE.fullmatch(row.source_id):
            if row.source_type == ATV:
                candidates.append(AlbumTrackCandidate(
                    video_id=row.source_id, title=row.title, artists=expected.artists, video_type=row.source_type,
                    primary_artist_id=expected.primary_artist_id, album_id=expected.album_id,
                    duration_ms=row.duration_ms, explicit=row.explicit))
            elif row.source_type in (None, OMV):
                body = {"videoId": row.source_id, "isAudioOnly": True}
                if row.watch_list:
                    body["playlistId"] = row.watch_list
                try:
                    data = await self.request("next", body, ctx, verification=True)
                    panels = yt._extract_next_queue_items(data)
                    if not panels:
                        complete = False
                    for panel in panels:
                        renderers = yt._extract_panel_video_renderers(panel)
                        identities = [yt._extract_panel_renderer_vid_and_vtype(r) for r, _ in renderers]
                        if not any(vid == row.source_id for vid, _ in identities):
                            continue
                        pairs, metadata = {}, {}
                        yt._index_playlist_next_rows([panel], self.register_art, self.remember_artist,
                                                     vtype_map={}, counterpart_map=pairs, atv_meta_map=metadata)
                        for vid, info in metadata.items():
                            if vid != row.source_id and pairs.get(row.source_id) != info:
                                continue
                            sources[vid] = info
                            candidates.append(AlbumTrackCandidate(
                                video_id=vid, title=info.title, artists=tuple(c.name for c in info.credits),
                                primary_artist_id=artist_id(info.credits), video_type=ATV,
                                album_id=info.album_ref.id if info.album_ref else None,
                                duration_ms=info.duration_ms, from_counterpart=vid != row.source_id,
                                counterpart_of=row.source_id if vid != row.source_id else None))
                    if not candidates and row.source_type == OMV and row.credits:
                        candidates, sources = await self.linked_recordings(ctx, row, matched_art)
                        if candidates:
                            complete = True
                    elif not candidates and row.album:
                        candidates, sources = await self.edition_candidates(ctx, row)
                        if candidates:
                            complete = True
                except CatalogRateLimitedError:
                    raise
                except CatalogError:
                    complete = False
        decision = decide_catalog_audio(expected, candidates, complete)
        update = row.pending()
        song = update.song
        owner = update.art_owner
        if not song.art and len(matched_art) == 1 and complete:
            slot = next(iter(matched_art.values()))
            song.art, song.album, owner = slot.art, slot.album, slot.art_owner
        audio = None
        candidate = decision.candidate
        if candidate:
            source = sources.get(candidate.video_id)
            edition = row.album or (source.album_ref if source else None)
            if song.album and song.album != edition:
                song.art = owner = None
            if not song.art and source and source.art:
                song.art = source.art
                owner = ArtOwner(kind="recording", provider=PROVIDER, id=candidate.video_id,
                                 edition_id=edition.id if edition else None)
            song = Song(ref=SongRef(provider=PROVIDER, id=candidate.video_id), title=candidate.title,
                        artists=source.credits if source else row.credits, album=edition, art=song.art,
                        explicit=row.explicit, duration_ms=candidate.duration_ms, version_tag=candidate.version_tag,
                        available=True, can_stream=True, can_save_offline=True)
            binding_id = secrets.token_urlsafe(24)
            audio = VerifiedAudio(provider=PROVIDER, id=candidate.video_id, binding_id=binding_id,
                                  edition_id=edition.id if edition else None, version=candidate.version_tag,
                                  duration_ms=candidate.duration_ms)
        elif decision.status == "unavailable":
            song.unavailable_reason = yt._ALBUM_AUDIO_UNAVAILABLE_REASON
        else:
            song.unavailable_reason = "playlist_audio_unconfirmed"
        result = VerificationUpdate(entry_id=row.entry_id, position=row.position, song=song, art_owner=owner,
                                    resolution=Resolution(seq=seq, status=decision.status, reason=decision.reason, audio=audio))
        self.bind_audio(ctx, result)
        return result

    async def linked_recordings(self, ctx, row, matched_art):
        """An edition can list the OMV id but print the audio track's duration.

        Cross-check the song's ATV id and edition against the exact OMV slot on
        that edition. Neither a free-text hit nor a similar duration suffices.
        """
        expected = row.expected()
        clean_title = official_track_title(row.title, expected.artists)
        query = yt._playlist_search_query(clean_title, row.credits)
        data = await self.request("search", {"query": query, "params": yt._SEARCH_PARAMS["songs"]},
                                  ctx, verification=True)
        hits = yt._parse_search_payload(data, self.register_art, self.remember_artist)
        candidates, sources = [], {}
        albums = {}
        for song in hits:
            if (not isinstance(song, Song) or song._source_audio_type != ATV or not song.album or
                    not song.duration_ms or not song.available or not song.can_stream or
                    not yt._VIDEO_ID_RE.fullmatch(song.ref.id) or song.ref.id == row.source_id or
                    (row.album and row.album != song.album)):
                continue
            aid = song.album.id
            candidate = AlbumTrackCandidate(
                video_id=song.ref.id, title=song.title, artists=tuple(c.name for c in song.artists),
                primary_artist_id=artist_id(song.artists), video_type=song._source_audio_type,
                album_id=aid, duration_ms=song.duration_ms, explicit=song.explicit, version_tag=song.version_tag)
            # Cheap prefilter before any edition lookup. No playback is authorized here.
            if (not matches_catalog_title(expected, song.title) or not candidate.artists or
                    yt.normalize_artist(candidate.artists[0]) != yt.normalize_artist(expected.artists[0])):
                continue
            if aid not in albums:
                if len(albums) >= MAX_EDITION_LOOKUPS:
                    matched_art.clear()
                    return [], {}  # Multiple unresolved editions are ambiguous.
                albums[aid] = await self.edition_rows(ctx, aid)
            slots = [track for track in albums[aid] if track.source_id == row.source_id]
            if len(slots) != 1:
                continue
            slot = slots[0]
            if not slot.duration_ms or not slot.credits or slot.source_type not in (OMV, None):
                continue
            linked = replace(candidate, listed_in_edition=aid)
            official = replace(slot.expected(), expected_duration_ms=slot.duration_ms, album_id=aid)
            if not decide_catalog_audio(official, [linked]).candidate:
                continue
            # A unique album slot containing this exact video establishes the artwork
            # independently of whether the soundtrack has complete guest credits.
            if slot.art and slot.art_owner and slot.album and slot.album.id == aid:
                matched_art[aid] = slot
            if not decide_catalog_audio(replace(expected, album_id=aid), [linked]).candidate:
                continue
            candidates.append(replace(linked, from_counterpart=True, counterpart_of=row.source_id))
            sources[song.ref.id] = yt._PlaylistCounterpartInfo(
                song.ref.id, song.duration_ms, song.album, slot.art or song.art, song.artists, song.title)
        return candidates, sources

    async def edition_rows(self, ctx, aid):
        browse_id = "VL" + aid if aid.startswith("OLAK5uy_") else aid
        data = await self.request("browse", {"browseId": browse_id}, ctx, verification=True)
        album = parse_header(data, "album", aid, self.register_art, self.remember_artist)
        counts, visited, offset, all_rows = {}, set(), 0, []
        while True:
            rows, token, counts = parse_page(data, album, aid, offset, counts,
                                            self.register_art, self.remember_artist, bool(visited))
            if not rows:
                raise CatalogUpstreamInvalidError()
            all_rows.extend(rows)
            if not token:
                return all_rows
            if token in visited or len(visited) >= yt._ALBUM_MAX_BROWSE_PAGES:
                raise CatalogUpstreamInvalidError()
            visited.add(token)
            offset += len(rows)
            data = await self.request("browse", {"continuation": token}, ctx, verification=True)

    async def edition_candidates(self, ctx, row):
        aid = row.album.id
        candidates, sources = [], {}
        rows = await self.edition_rows(ctx, aid)
        for track in rows:
            if track.source_type != ATV or not yt._VIDEO_ID_RE.fullmatch(track.source_id):
                continue
            candidates.append(AlbumTrackCandidate(
                video_id=track.source_id, title=track.title, artists=tuple(c.name for c in track.credits),
                primary_artist_id=artist_id(track.credits), video_type=track.source_type, album_id=aid,
                listed_in_edition=aid, duration_ms=track.duration_ms, explicit=track.explicit))
            sources[track.source_id] = yt._PlaylistCounterpartInfo(
                track.source_id, track.duration_ms, track.album, track.art, track.credits, track.title)
        return candidates, sources


def _explicit_empty_shelf(data):
    layout = (data.get("contents") or {}).get("twoColumnBrowseResultsRenderer") or {}
    sections = ((layout.get("secondaryContents") or {}).get("sectionListRenderer") or {}).get("contents") or []
    return any((section.get(key) or {}).get("contents") == [] for section in sections
               for key in ("musicPlaylistShelfRenderer", "musicShelfRenderer"))
