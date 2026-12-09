"""Contract tests for Music Catalog v1 models and engine (Phase 1 / C1)."""
from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError

from src.server.music_catalog_engine import (
    CatalogCapabilityError,
    CatalogCursorExpiredError,
    CatalogInvalidArgumentError,
    CatalogNotFoundError,
    CatalogProviderUnavailableError,
    CatalogRateLimitedError,
    CatalogSafeModeError,
    CollectionCandidateItem,
    Ctx,
    MusicCatalogEngine,
    MusicCatalogRegistry,
    PageSpec,
    TrackEvidence,
    ValidationBudget,
    classify_collection,
    classify_track_evidence,
)
from src.server.music_catalog_models import (
    Album,
    AlbumDetail,
    AlbumRef,
    AlbumRow,
    Art,
    Artist,
    ArtistDetail,
    ArtistRef,
    Credit,
    Descriptor,
    Entry,
    Episode,
    EpisodeRef,
    Feed,
    Filter,
    MediaAccess,
    Mood,
    MoodRef,
    Page,
    Playlist,
    PlaylistDetail,
    PlaylistRef,
    Podcast,
    PodcastDetail,
    PodcastRef,
    ProvidersData,
    Radio,
    Result,
    Search,
    Shelf,
    Song,
    SongRef,
)

FIXTURE_PATH = Path(__file__).resolve().parent / "fixtures" / "music_catalog_v1" / "all_variants.json"


# ── Fake Clock & Fake Providers ───────────────────────────────────────────────

class _FakeClock:
    def __init__(self, start: float = 1000.0) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


def _make_song(provider: str, song_id: str, title: str, *, available: bool = True) -> Song:
    return Song(
        ref=SongRef(provider=provider, id=song_id),
        title=title,
        art=None,
        artists=[Credit(name="Test Artist", artist=ArtistRef(provider=provider, id="art_1"))],
        featuring=[],
        version_tag=None,
        album=AlbumRef(provider=provider, id="alb_1"),
        duration_ms=200000,
        explicit=False,
        available=available,
        can_stream=available,
        can_save_offline=available,
        can_export=False,
    )


class _FakeMusicProvider:
    def __init__(
        self,
        provider_id: str,
        label: str,
        *,
        operations: list[Any] | None = None,
        filters: list[Filter] | None = None,
    ) -> None:
        self.descriptor = Descriptor(
            provider=provider_id,
            label=label,
            operations=operations
            if operations is not None
            else ["home", "explore", "mood", "collection", "search", "artist", "album", "playlist", "radio"],
            filters=filters
            if filters is not None
            else ["all", "songs", "albums", "artists", "playlists"],
        )
        self.calls: dict[str, int] = {}
        self.fail_next: Exception | None = None
        self.gate_event: asyncio.Event | None = None
        self.search_items_override: list[Any] | None = None
        self.radio_items_override: list[Song] | None = None

    def _bump(self, op: str) -> None:
        self.calls[op] = self.calls.get(op, 0) + 1

    async def _maybe_gate_or_fail(self) -> None:
        if self.gate_event is not None:
            await self.gate_event.wait()
        if self.fail_next is not None:
            exc = self.fail_next
            self.fail_next = None
            raise exc

    async def home(self, ctx: Ctx, page: PageSpec) -> Result[Feed]:
        self._bump("home")
        await self._maybe_gate_or_fail()
        pid = self.descriptor.provider
        shelves = [
            Shelf(
                id="shelf-1",
                title=f"Top from {pid}",
                eyebrow="HOME",
                items=[_make_song(pid, "shared_id_42", f"Song from {pid}")],
                has_more=False,
            )
        ]
        return Result[Feed](data=Feed(items=shelves, next_cursor=None))

    async def explore(self, ctx: Ctx, page: PageSpec) -> Result[Feed]:
        self._bump("explore")
        await self._maybe_gate_or_fail()
        pid = self.descriptor.provider
        # Emit 15 shelves (exceeds MAX_SHELVES_PER_PAGE=12) to test capping
        shelves = [
            Shelf(
                id=f"exp-{i}",
                title=f"Shelf {i}",
                items=[_make_song(pid, f"s_{i}_{j}", f"Track {j}") for j in range(25 if i == 0 else 1)],
                has_more=False,
            )
            for i in range(15)
        ]
        return Result[Feed](data=Feed(items=shelves, next_cursor=None))

    async def collection(self, ctx: Ctx, id: str, page: PageSpec) -> Result[Page[Any]]:
        self._bump("collection")
        await self._maybe_gate_or_fail()
        pid = self.descriptor.provider
        items = [_make_song(pid, f"col_{i}", f"Track {i}") for i in range(110)]
        return Result[Page[Any]](data=Page(items=items, next_cursor="upstream_more"))

    async def mood(self, ctx: Ctx, id: str, page: PageSpec) -> Result[Page[Playlist]]:
        self._bump("mood")
        await self._maybe_gate_or_fail()
        pid = self.descriptor.provider
        pl = Playlist(ref=PlaylistRef(provider=pid, id=f"pl_{id}"), title=f"Mood {id}")
        return Result[Page[Playlist]](data=Page[Playlist](items=[pl], next_cursor=None))

    async def search(self, ctx: Ctx, q: str, filter: Filter, page: PageSpec) -> Result[Search]:
        self._bump("search")
        await self._maybe_gate_or_fail()
        pid = self.descriptor.provider
        if self.search_items_override is not None:
            items = list(self.search_items_override)
        else:
            items = [
                _make_song(pid, "shared_id_42", f"{q} Song ({pid})"),
                Album(
                    ref=AlbumRef(provider=pid, id="shared_id_42"),
                    title=f"{q} Album ({pid})",
                    release_type="album",
                ),
            ]
        return Result[Search](data=Search(items=items, next_cursor=None))

    async def artist(self, ctx: Ctx, id: str, page: PageSpec) -> Result[ArtistDetail]:
        self._bump("artist")
        await self._maybe_gate_or_fail()
        pid = self.descriptor.provider
        return Result[ArtistDetail](
            data=ArtistDetail(
                artist=Artist(ref=ArtistRef(provider=pid, id=id), title=f"Artist {id}"),
            )
        )

    async def artist_section(self, ctx: Ctx, id: str, section: Any, page: PageSpec) -> Result[Page[Any]]:
        self._bump("artist_section")
        await self._maybe_gate_or_fail()
        pid = self.descriptor.provider
        return Result[Page[Any]](data=Page(items=[_make_song(pid, "top_1", "Top 1")], next_cursor=None))

    async def album(self, ctx: Ctx, id: str, page: PageSpec) -> Result[AlbumDetail]:
        self._bump("album")
        await self._maybe_gate_or_fail()
        pid = self.descriptor.provider
        return Result[AlbumDetail](
            data=AlbumDetail(
                album=Album(ref=AlbumRef(provider=pid, id=id), title=f"Album {id}", release_type="album"),
                tracks=Page[AlbumRow](
                    items=[AlbumRow(song=_make_song(pid, "t1", "Track 1"), disc_number=1, track_number=1)],
                    next_cursor=None,
                ),
            )
        )

    async def playlist(self, ctx: Ctx, id: str, page: PageSpec) -> Result[PlaylistDetail]:
        self._bump("playlist")
        await self._maybe_gate_or_fail()
        pid = self.descriptor.provider
        song = _make_song(pid, "dup_song", "Repeated Song")
        return Result[PlaylistDetail](
            data=PlaylistDetail(
                playlist=Playlist(ref=PlaylistRef(provider=pid, id=id), title=f"Playlist {id}"),
                entries=Page[Entry](
                    items=[
                        Entry(entry_id="e1", position=1, song=song),
                        Entry(entry_id="e2", position=2, song=song),
                    ],
                    next_cursor=None,
                ),
            )
        )

    async def radio(self, ctx: Ctx, song_id: str, page: PageSpec) -> Result[Radio]:
        self._bump("radio")
        await self._maybe_gate_or_fail()
        pid = self.descriptor.provider
        if self.radio_items_override is not None:
            items = list(self.radio_items_override)
        else:
            # Include seed song + duplicate to verify engine excludes seed and dedupes
            items = [
                _make_song(pid, song_id, "Seed Song"),
                _make_song(pid, "rel_1", "Related 1"),
                _make_song(pid, "rel_1", "Related 1 Dup"),
                _make_song(pid, "rel_2", "Related 2"),
            ]
        return Result[Radio](data=Radio(items=items, next_cursor=None))


class _FakePodcastProvider:
    def __init__(self, provider_id: str = "fake_podcast_b") -> None:
        self.descriptor = Descriptor(
            provider=provider_id,
            label="Fake Podcast B",
            operations=["podcast", "episode"],
            filters=["podcasts", "episodes"],
        )

    async def podcast(self, ctx: Ctx, id: str, page: PageSpec) -> Result[PodcastDetail]:
        pid = self.descriptor.provider
        show = Podcast(ref=PodcastRef(provider=pid, id=id), title="Audio Craft", category="Music", language="en-US")
        ep = Episode(
            ref=EpisodeRef(provider=pid, id="ep_1"),
            title="Ep 1",
            podcast=show.ref,
            can_stream=True,
            can_save_offline=True,
        )
        return Result[PodcastDetail](data=PodcastDetail(show=show, episodes=Page[Episode](items=[ep], next_cursor=None)))

    async def episode(self, ctx: Ctx, id: str) -> Result[Episode]:
        pid = self.descriptor.provider
        return Result[Episode](
            data=Episode(
                ref=EpisodeRef(provider=pid, id=id),
                title="Ep 1",
                podcast=PodcastRef(provider=pid, id="pod_1"),
                can_stream=True,
                can_save_offline=True,
            )
        )


# ── 1. Shared Fixture & Model Validation Tests ────────────────────────────────

def test_shared_fixture_roundtrip_preserves_nulls_and_provenance() -> None:
    raw = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))

    providers_res = Result[ProvidersData].model_validate(raw["providers"])
    assert providers_res.model_dump(mode="json") == raw["providers"]

    feed_res = Result[Feed].model_validate(raw["feed"])
    assert feed_res.model_dump(mode="json") == raw["feed"]
    kinds = [item.ref.kind for item in feed_res.data.items[0].items]
    assert kinds == ["song", "song", "album", "artist", "playlist", "mood", "podcast", "episode"]

    search_res = Result[Search].model_validate(raw["search"])
    assert search_res.model_dump(mode="json") == raw["search"]
    assert search_res.data.items[0].ref.id == search_res.data.items[1].ref.id
    assert search_res.data.items[0].ref.provider != search_res.data.items[1].ref.provider

    artist_res = Result[ArtistDetail].model_validate(raw["artist_detail"])
    assert artist_res.model_dump(mode="json") == raw["artist_detail"]

    album_res = Result[AlbumDetail].model_validate(raw["album_detail"])
    assert album_res.model_dump(mode="json") == raw["album_detail"]
    assert [r.track_number for r in album_res.data.tracks.items] == [2, 10, 17]
    assert album_res.data.tracks.items[1].song.version_tag == "Original Version"
    assert album_res.data.tracks.items[2].song.featuring[0].name == "Justin Timberlake"

    playlist_res = Result[PlaylistDetail].model_validate(raw["playlist_detail"])
    assert playlist_res.model_dump(mode="json") == raw["playlist_detail"]
    assert playlist_res.data.entries.items[0].entry_id != playlist_res.data.entries.items[1].entry_id
    assert [e.position for e in playlist_res.data.entries.items] == [1, 3]

    podcast_res = Result[PodcastDetail].model_validate(raw["podcast_detail"])
    assert podcast_res.model_dump(mode="json") == raw["podcast_detail"]

    radio_res = Result[Radio].model_validate(raw["radio"])
    assert radio_res.model_dump(mode="json") == raw["radio"]

    access_res = Result[MediaAccess].model_validate(raw["media_access"])
    assert access_res.model_dump(mode="json") == raw["media_access"]


def test_model_invariants_and_rejections() -> None:
    # Unavailable song automatically disables all media capabilities and preserves unavailable_reason
    unavailable = Song(
        ref=SongRef(provider="fake_a", id="s1"),
        title="Unavailable",
        available=False,
        unavailable_reason="album_audio_unavailable_only_music_video",
        can_stream=True,
        can_save_offline=True,
        can_export=True,
    )
    assert unavailable.can_stream is False
    assert unavailable.can_save_offline is False
    assert unavailable.can_export is False
    assert unavailable.unavailable_reason == "album_audio_unavailable_only_music_video"

    # Available song always forces unavailable_reason to None
    available_song = Song(
        ref=SongRef(provider="fake_a", id="s2"),
        title="Available",
        available=True,
        unavailable_reason="stale_reason",
        can_stream=True,
    )
    assert available_song.unavailable_reason is None
    assert available_song.can_stream is True

    # External art URL is forbidden
    with pytest.raises(ValidationError):
        Art(path="https://evil.example/img.jpg", role="cover", width=500, height=500)

    # Extra provider fields are forbidden
    with pytest.raises(ValidationError):
        Artist(ref=ArtistRef(provider="fake_a", id="a1"), title="MJ", extra_provider_blob={"raw": 1})  # type: ignore[call-arg]

    # Search rejects Mood items
    with pytest.raises(ValidationError):
        Search(items=[Mood(ref=MoodRef(provider="fake_a", id="focus"), title="Focus")])  # type: ignore[list-item]

    # ArtistDetail.albums only allows release_type='album'
    with pytest.raises(ValidationError):
        ArtistDetail(
            artist=Artist(ref=ArtistRef(provider="fake_a", id="a1"), title="MJ"),
            albums=Page[Album](
                items=[Album(ref=AlbumRef(provider="fake_a", id="s1"), title="Single", release_type="single")],
                next_cursor=None,
            ),
        )


# ── 2. Editorial Evidence Classifier & Validation Budget (§3, §5) ────────────

def test_editorial_track_evidence_rules() -> None:
    # ATV with artist credit -> publish
    atv = classify_track_evidence(
        TrackEvidence(item_id="abc12345678", has_artist_credit=True, video_type="MUSIC_VIDEO_TYPE_ATV")
    )
    assert atv.publish is True
    assert atv.resolved_id == "abc12345678"

    # Negative evidence prevails even if from_official_release is mistakenly True
    short_ev = classify_track_evidence(
        TrackEvidence(
            item_id="short123",
            has_artist_credit=True,
            from_official_release=True,
            is_short=True,
        )
    )
    assert short_ev.publish is False
    assert short_ev.is_negative_video_evidence is True

    # Topic channel only / Data API snippet / Title match only -> omitted
    for flag in ("is_topic_channel_only", "is_data_api_snippet_only", "is_title_match_only"):
        res = classify_track_evidence(
            TrackEvidence(item_id="id1", has_artist_credit=True, **{flag: True})
        )
        assert res.publish is False

    # OMV without verified distinct counterpart -> omitted
    omv_no_cp = classify_track_evidence(
        TrackEvidence(
            item_id="vid_omv_1",
            has_artist_credit=True,
            video_type="MUSIC_VIDEO_TYPE_OMV",
            counterpart_audio_id="vid_omv_1",  # same ID -> rejected
            counterpart_verified=True,
        )
    )
    assert omv_no_cp.publish is False

    # OMV with distinct verified counterpart -> resolves to counterpart ID
    omv_ok = classify_track_evidence(
        TrackEvidence(
            item_id="vid_omv_1",
            has_artist_credit=True,
            video_type="MUSIC_VIDEO_TYPE_OMV",
            counterpart_audio_id="atv_real_1",
            counterpart_verified=True,
        )
    )
    assert omv_ok.publish is True
    assert omv_ok.resolved_id == "atv_real_1"


def test_mixed_collection_and_duplicate_preservation() -> None:
    # Mixed collection claimed as album -> MUST downgrade to playlist, preserve positions & duplicates
    items = [
        CollectionCandidateItem(
            position=1,
            evidence=TrackEvidence(item_id="trk_a", has_artist_credit=True, video_type="MUSIC_VIDEO_TYPE_ATV"),
        ),
        CollectionCandidateItem(
            position=2,
            evidence=TrackEvidence(item_id="vid_ugc", has_artist_credit=True, is_user_video=True),
        ),
        CollectionCandidateItem(
            position=3,
            evidence=TrackEvidence(item_id="trk_a", has_artist_credit=True, video_type="MUSIC_VIDEO_TYPE_ATV"),
        ),
    ]
    res = classify_collection(
        collection_id="col_mixed",
        provider="fake_music_a",
        claimed_as_album=True,
        has_editorial_identity=True,
        has_release_credit=True,
        verification_complete=True,
        items=items,
    )
    assert res.publish_kind == "playlist"
    assert [pos for pos, _, _ in res.accepted_items] == [1, 3]
    # Duplicate track gets distinct deterministic entry_ids
    assert res.accepted_items[0][2] != res.accepted_items[1][2]
    assert res.omitted_positions == [2]
    assert res.track_count_known is None
    assert any(i.code == "catalog_mixed_collection_filtered" for i in res.issues)

    # Pure verified album -> publish_kind == 'album'
    pure = classify_collection(
        collection_id="alb_clean",
        provider="fake_music_a",
        claimed_as_album=True,
        has_editorial_identity=True,
        has_release_credit=True,
        verification_complete=True,
        items=[items[0], items[2]],
    )
    assert pure.publish_kind == "album"
    assert pure.track_count_known == 2

    # Album with incomplete verification (budget limit) -> omitted
    incomplete = classify_collection(
        collection_id="alb_unverified",
        provider="fake_music_a",
        claimed_as_album=True,
        has_editorial_identity=True,
        has_release_credit=True,
        verification_complete=False,
        items=[items[0]],
    )
    assert incomplete.publish_kind == "omit"
    assert any(i.code == "catalog_validation_limit" for i in incomplete.issues)


def test_validation_budget_cap_and_decision_cache() -> None:
    budget = ValidationBudget(max_details=8)
    for _ in range(8):
        assert budget.try_consume() is True
    assert budget.exhausted is True
    assert budget.try_consume() is False

    key = ("fake_music_a", "album", "alb_1")
    budget.set_cached_decision(key, "album")
    found, val = budget.get_cached_decision(key)
    assert found is True and val == "album"


# ── 3. Engine: Dual Providers, Homonyms, Caching, Cursors, Coalescing, 429, Safe Mode ──

def test_engine_homonymous_ids_capabilities_and_radio_dedupe() -> None:
    async def _run() -> None:
        reg = MusicCatalogRegistry()
        prov_a = _FakeMusicProvider("fake_music_a", "Fake A")
        prov_b = _FakeMusicProvider("fake_music_b", "Fake B", operations=["home", "search"], filters=["all", "songs"])
        pod_b = _FakePodcastProvider("fake_podcast_b")
        reg.register(prov_a)
        reg.register(prov_b)
        reg.register_podcast_provider(pod_b)

        engine = MusicCatalogEngine(reg, retry_delay_range=(0.0, 0.0))
        ctx = Ctx(locale="pt-BR", market="BR")

        # Providers list
        provs = engine.providers()
        assert [p.provider for p in provs.data.providers] == ["fake_music_a", "fake_music_b", "fake_podcast_b"]

        # Homonymous ID across two providers stays distinct
        res_a = await engine.search("fake_music_a", ctx, "Chicago", "songs", PageSpec(limit=10))
        res_b = await engine.search("fake_music_b", ctx, "Chicago", "songs", PageSpec(limit=10))
        assert len(res_a.data.items) == 1
        assert len(res_b.data.items) == 1
        assert res_a.data.items[0].ref.id == res_b.data.items[0].ref.id == "shared_id_42"
        assert res_a.data.items[0].ref.key() != res_b.data.items[0].ref.key()

        # Capability error when operation or filter is missing
        with pytest.raises(CatalogCapabilityError):
            await engine.album("fake_music_b", ctx, "alb_1", PageSpec())
        with pytest.raises(CatalogCapabilityError):
            await engine.search("fake_music_b", ctx, "XSCAPE", "albums", PageSpec())
        with pytest.raises(CatalogCapabilityError):
            await engine.podcast("fake_music_a", ctx, "pod_1", PageSpec())
        with pytest.raises(CatalogNotFoundError):
            await engine.home("unknown_provider", ctx, PageSpec())

        # Podcast provider works
        pod_res = await engine.podcast("fake_podcast_b", ctx, "pod_1", PageSpec())
        assert pod_res.data.show.title == "Audio Craft"

        # Radio excludes seed and deduplicates
        radio_res = await engine.radio("fake_music_a", ctx, "seed_1", PageSpec())
        assert [s.ref.id for s in radio_res.data.items] == ["rel_1", "rel_2"]

        # Explore enforces shelf cap (12) and card cap (20)
        exp = await engine.explore("fake_music_a", ctx, PageSpec())
        assert len(exp.data.items) == 12
        assert len(exp.data.items[0].items) == 20
        assert exp.data.items[0].has_more is True
        assert exp.partial is True
        assert any(i.code == "catalog_window_limit" for i in exp.issues)

    asyncio.run(_run())


def test_engine_window_cursor_410_422_and_window_limit() -> None:
    async def _run() -> None:
        clock = _FakeClock(1000.0)
        reg = MusicCatalogRegistry()
        prov = _FakeMusicProvider("fake_music_a", "Fake A")
        reg.register(prov)
        engine = MusicCatalogEngine(reg, clock=clock, retry_delay_range=(0.0, 0.0))
        ctx = Ctx(locale="pt-BR", market="BR")

        # Collection returns 110 items; window cap is 100
        p1 = await engine.collection("fake_music_a", ctx, "big_col", PageSpec(limit=50))
        assert len(p1.data.items) == 50
        assert p1.data.next_cursor is not None

        # Using cursor with mismatched entity -> 422
        with pytest.raises(CatalogInvalidArgumentError):
            await engine.collection("fake_music_a", ctx, "other_col", PageSpec(limit=50, cursor=p1.data.next_cursor))

        # Page 2 reaches 100 (window cap) -> next_cursor=None, partial=True, catalog_window_limit
        p2 = await engine.collection("fake_music_a", ctx, "big_col", PageSpec(limit=50, cursor=p1.data.next_cursor))
        assert len(p2.data.items) == 50
        assert p2.data.next_cursor is None
        assert p2.partial is True
        assert any(i.code == "catalog_window_limit" for i in p2.issues)

        # Advance clock past cursor TTL (600s) -> 410
        clock.advance(601.0)
        with pytest.raises(CatalogCursorExpiredError):
            await engine.collection("fake_music_a", ctx, "big_col", PageSpec(limit=50, cursor=p1.data.next_cursor))

    asyncio.run(_run())


def test_engine_coalescing_rate_limit_stale_and_safe_mode() -> None:
    async def _run() -> None:
        clock = _FakeClock(2000.0)
        safe_mode = {"locked": False}
        reg = MusicCatalogRegistry()
        prov = _FakeMusicProvider("fake_music_a", "Fake A")
        reg.register(prov)
        engine = MusicCatalogEngine(
            reg,
            safe_mode_check=lambda: safe_mode["locked"],
            clock=clock,
            retry_delay_range=(0.0, 0.0),
            max_concurrent_per_scope=1,
            max_queued_per_scope=1,
        )
        ctx = Ctx(locale="pt-BR", market="BR")

        # 1. Coalescing: 3 identical concurrent home() calls invoke provider only once
        prov.gate_event = asyncio.Event()
        tasks = [asyncio.create_task(engine.home("fake_music_a", ctx, PageSpec())) for _ in range(3)]
        await asyncio.sleep(0.01)
        prov.gate_event.set()
        results = await asyncio.gather(*tasks)
        assert len(results) == 3
        assert prov.calls["home"] == 1
        prov.gate_event = None

        # 2. Stale fallback on transient 503 after TTL expires (within 1h)
        clock.advance(605.0)
        prov.fail_next = CatalogProviderUnavailableError("catalog_provider_unavailable")
        # Both initial attempt and retry fail -> serve stale snapshot
        # Inject failure twice via side effect: first fail triggers retry, second fails too
        orig_home = prov.home
        async def _always_503(c: Ctx, p: PageSpec) -> Result[Feed]:
            raise CatalogProviderUnavailableError("catalog_provider_unavailable")
        prov.home = _always_503  # type: ignore[method-assign]
        stale_res = await engine.home("fake_music_a", ctx, PageSpec())
        assert stale_res.freshness == "stale"
        assert stale_res.partial is True
        prov.home = orig_home  # type: ignore[method-assign]

        # 3. Provider Retry-After suspension -> immediate 429 without hitting provider again
        prov.fail_next = CatalogRateLimitedError("catalog_rate_limited", retry_after=30.0)
        with pytest.raises(CatalogRateLimitedError) as exc_info:
            await engine.mood("fake_music_a", ctx, "focus", PageSpec())
        assert exc_info.value.retry_after == 30.0
        calls_before = prov.calls.get("mood", 0)
        with pytest.raises(CatalogRateLimitedError):
            await engine.mood("fake_music_a", ctx, "workout", PageSpec())
        assert prov.calls.get("mood", 0) == calls_before
        clock.advance(31.0)

        # 4. Concurrency + queue cap -> excess raises 429
        prov.gate_event = asyncio.Event()
        t1 = asyncio.create_task(engine.mood("fake_music_a", ctx, "m1", PageSpec()))
        t2 = asyncio.create_task(engine.mood("fake_music_a", ctx, "m2", PageSpec()))
        await asyncio.sleep(0.01)
        with pytest.raises(CatalogRateLimitedError):
            await engine.mood("fake_music_a", ctx, "m3", PageSpec())
        prov.gate_event.set()
        await asyncio.gather(t1, t2)
        prov.gate_event = None

        # 5. Safe Mode invalidates cache and blocks requests
        assert engine.cache.snapshot_count > 0
        safe_mode["locked"] = True
        engine.invalidate_for_safe_mode()
        assert engine.cache.snapshot_count == 0
        with pytest.raises(CatalogSafeModeError):
            await engine.home("fake_music_a", ctx, PageSpec())

    asyncio.run(_run())
